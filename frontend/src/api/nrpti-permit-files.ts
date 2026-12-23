import { useQuery } from '@tanstack/react-query';
import { trackException } from '../telemetry';
import {
  MINE_DATASET,
  publicDocuments,
  search,
  text,
  toDocument,
  uniqueById,
  type NrptiDocument,
  type Row,
} from './nrpti';
import { isAbortError } from './search';

/** One public NRPTI file. `issuedOn` is date-only (YYYY-MM-DD), or null. */
export interface PermitFile extends NrptiDocument {
  issuedOn: string | null;
}

/** Files by permit number, newest first. A permit with no files has no key. */
export type PermitFiles = ReadonlyMap<string, PermitFile[]>;

// Neither dataset is complete, so both are read and a document in both is kept once.
const PERMIT_DATASETS = 'Permit,PermitBCMI';

// Between these days NRPTI's automatic import stored CORE's web page in place of many files.
const SAVED_PAGES_FROM = '2024-07-16';
const SAVED_PAGES_TO = '2026-01-24';

// NRPTI sends midnight UTC, which as an instant is the day before in BC.
const datePart = (value: unknown): string | null => /^\d{4}-\d{2}-\d{2}/.exec(text(value))?.[0] ?? null;

/** The file host blocks browser reads, so this goes by who added the file and when. No date counts as a saved page. */
function maybeSavedPage(doc: Row): boolean {
  if (text(doc['addedBy'])) return false;
  const added = datePart(doc['dateAdded']);
  return !added || (added >= SAVED_PAGES_FROM && added <= SAVED_PAGES_TO);
}

const newestFirst = (a: PermitFile, b: PermitFile): number =>
  (b.issuedOn ?? '').localeCompare(a.issuedOn ?? '') || a.fileName.localeCompare(b.fileName);

function groupByPermit(rows: Row[]): PermitFiles {
  const byPermit = new Map<string, PermitFile[]>();
  for (const row of rows) {
    const permitNo = text(row['permitNumber']);
    if (!permitNo) continue;
    const issuedOn = datePart(row['dateIssued']);
    const files = publicDocuments(row)
      .filter((doc) => !maybeSavedPage(doc))
      .map((doc) => ({ ...toDocument(doc), issuedOn }));
    if (files.length) byPermit.set(permitNo, [...(byPermit.get(permitNo) ?? []), ...files]);
  }
  return new Map([...byPermit].map(([permitNo, files]) => [permitNo, uniqueById(files).sort(newestFirst)]));
}

async function fetchPermitFiles(mineNo: string, signal: AbortSignal): Promise<PermitFiles> {
  try {
    // Matched here because NRPTI reads a number like 0100270 as a date and returns every mine.
    const mines = await search({ dataset: MINE_DATASET }, signal);
    const mine = mineNo ? mines.rows.find((row) => text(row['mineNo']) === mineNo) : undefined;
    const guid = text(mine?.['_sourceRefId']);
    // An empty guid would read every mine's permits.
    if (!guid) return new Map();
    const permits = await search(
      { dataset: PERMIT_DATASETS, 'and[mineGuid]': guid, populate: 'true', sortBy: '-dateIssued' },
      signal,
    );
    return groupByPermit(permits.rows);
  } catch (err) {
    if (!isAbortError(err)) trackException(err, { read: 'nrpti-permit-files' });
    throw err;
  }
}

/** `mineNo` is CORE's mine number. A failed refetch keeps the earlier files and is not an error here. */
export function useNrptiPermitFiles(mineNo: string): { files: PermitFiles | undefined; isError: boolean } {
  const { data, isLoadingError } = useQuery({
    queryKey: ['nrpti-permit-files', mineNo],
    queryFn: ({ signal }) => fetchPermitFiles(mineNo, signal),
    staleTime: 5 * 60_000,
  });
  return { files: data, isError: isLoadingError };
}
