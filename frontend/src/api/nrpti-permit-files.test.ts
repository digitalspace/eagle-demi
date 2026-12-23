import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useNrptiPermitFiles } from './nrpti-permit-files';
import { trackException } from '../telemetry';
import { queryWrapper, testQueryClient } from '../test-query';
import { json } from '../test-http';

vi.mock('../telemetry', () => ({ trackException: vi.fn() }));

const MINE_NO = '0100270';
const MINE_GUID = 'guid-brucejack';

type Rows = Record<string, unknown>[];

const page = (rows: Rows) => json([{ searchResults: rows, meta: [{ searchResultsTotal: rows.length }] }]);

const MINES: Rows = [
  { _id: 'm0', _sourceRefId: 'guid-no-number' },
  { _id: 'm1', _sourceRefId: 'guid-other', mineNo: '1100000' },
  { _id: 'm2', _sourceRefId: MINE_GUID, mineNo: MINE_NO },
];

/** Permit rows go only to a read of both datasets for this mine's guid; any other permit read gets no rows. */
function stubNrpti(permitRows: Rows) {
  const fetchMock = vi.fn(async (input: unknown) => {
    const q = new URL(String(input)).searchParams;
    if (q.get('dataset') === 'MineBCMI') return page(MINES);
    const datasets = (q.get('dataset') ?? '').split(',').sort().join();
    const asked = datasets === 'Permit,PermitBCMI' && q.get('populate') === 'true' && q.get('and[mineGuid]') === MINE_GUID;
    return page(asked ? permitRows : []);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const file = (id: string, extra: Record<string, unknown> = {}) => ({
  _id: id,
  fileName: `${id}.pdf`,
  url: `https://files.example.org/${id}.pdf`,
  addedBy: '',
  dateAdded: '2020-11-03T23:55:00.000Z',
  read: ['public'],
  ...extra,
});

const permitRow = (permitNumber: string | undefined, dateIssued: string, ...documents: Rows) => ({
  permitNumber,
  dateIssued,
  documents,
});

const renderFiles = (mineNo = MINE_NO) =>
  renderHook(() => useNrptiPermitFiles(mineNo), { wrapper: queryWrapper() }).result;

beforeEach(() => vi.mocked(trackException).mockClear());
afterEach(() => vi.unstubAllGlobals());

describe('useNrptiPermitFiles', () => {
  it('groups the mine’s files by permit number, newest first, each file once', async () => {
    stubNrpti([
      permitRow('M-243', '2018-12-14T00:00:00.000Z', file('b-2018')),
      permitRow('M-243', '2018-12-14T00:00:00.000Z', file('a-2018')),
      permitRow('MX-1-842', '2016-02-01T08:00:00.000Z', file('explore')),
      permitRow('M-243', '2023-08-01T07:00:00.000Z', file('c-2023')),
      permitRow('M-243', '2018-12-14T00:00:00.000Z', file('b-2018')),
      permitRow(undefined, '2024-01-01T00:00:00.000Z', file('no-permit-number')),
    ]);

    const result = renderFiles();
    await waitFor(() => expect(result.current.files).toBeDefined());

    const listed = [...result.current.files!].map(([permitNo, files]) => [permitNo, files.map((f) => [f.id, f.issuedOn])]);
    expect(Object.fromEntries(listed)).toEqual({
      'M-243': [
        ['c-2023', '2023-08-01'],
        ['a-2018', '2018-12-14'],
        ['b-2018', '2018-12-14'],
      ],
      'MX-1-842': [['explore', '2016-02-01']],
    });
  });

  it('hides files that may be a saved web page', async () => {
    stubNrpti([
      permitRow(
        'M-243',
        '2024-06-13T00:00:00.000Z',
        file('auto-first-day', { dateAdded: '2024-07-16T00:00:00.000Z' }),
        file('auto-last-day', { dateAdded: '2026-01-24T23:59:59.000Z' }),
        file('unknown', { addedBy: undefined, dateAdded: undefined }),
        file('auto-day-before', { dateAdded: '2024-07-15T23:59:59.000Z' }),
        file('auto-day-after', { dateAdded: '2026-01-25T00:00:00.000Z' }),
        file('by-a-person', { addedBy: 'Staff', dateAdded: '2025-03-01T18:00:00.000Z' }),
      ),
    ]);

    const result = renderFiles();
    await waitFor(() => expect(result.current.files).toBeDefined());

    expect(result.current.files!.get('M-243')?.map((f) => f.id)).toEqual([
      'auto-day-after',
      'auto-day-before',
      'by-a-person',
    ]);
  });

  it('answers with no files and reads no permits for a mine NRPTI does not have', async () => {
    const fetchMock = stubNrpti([]);

    const result = renderFiles('9999999');
    await waitFor(() => expect(result.current.files).toBeDefined());

    expect(result.current.files!.size).toBe(0);
    // Without a mine guid the permit read would return every mine's permits.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports a failed read once', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'down' }, 502)));

    const result = renderFiles();
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(result.current.files).toBeUndefined();
    expect(trackException).toHaveBeenCalledTimes(1);
  });

  it('keeps the files it has when a later read fails', async () => {
    stubNrpti([permitRow('M-243', '2018-12-14T00:00:00.000Z', file('kept'))]);
    const client = testQueryClient();
    const { result, rerender } = renderHook(() => useNrptiPermitFiles(MINE_NO), { wrapper: queryWrapper(client) });
    await waitFor(() => expect(result.current.files).toBeDefined());

    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'down' }, 502)));
    await act(() => client.refetchQueries());
    rerender();

    expect(trackException).toHaveBeenCalledTimes(1);
    expect(result.current.files!.get('M-243')).toHaveLength(1);
    expect(result.current.isError).toBe(false);
  });
});
