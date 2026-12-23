import { useQuery } from '@tanstack/react-query';
import { trackException } from '../telemetry';
import { ApiError, READ_TIMEOUT_MS, api } from './client';
import { isAbortError } from './search';

/** Dates are date-only strings. Any field may be missing in CORE. */
export interface CorePermit {
  permitNo: string | null;
  status: 'open' | 'closed' | null;
  firstIssuedAt: string | null;
  authorizationEndDate: string | null;
  permittee: string | null;
}

export interface CoreMine {
  id: string;
  mineNo: string;
  name: string | null;
  permits: CorePermit[];
  source: { system: string };
}

/** The route also lists NRPTI mines, which have their own section. */
async function fetchCoreMines(projectId: string, signal: AbortSignal): Promise<CoreMine[]> {
  try {
    const body = await api<CoreMine[] | null>(`/projects/${encodeURIComponent(projectId)}/mines`, {
      signal,
      timeoutMs: READ_TIMEOUT_MS,
    });
    return Array.isArray(body) ? body.filter((mine) => mine.source.system === 'core') : [];
  } catch (err) {
    // A 404 is the normal answer where the mines source is switched off.
    const expected = isAbortError(err) || (err instanceof ApiError && err.status === 404);
    if (!expected) trackException(err, { read: 'core-mines' });
    throw err;
  }
}

/** `projectId` is the DEMI id, not the Eagle id. */
export function useCoreMines(projectId: string) {
  return useQuery({
    queryKey: ['core-mines', projectId],
    queryFn: ({ signal }) => fetchCoreMines(projectId, signal),
    staleTime: 5 * 60_000,
  });
}
