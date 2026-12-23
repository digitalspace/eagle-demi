import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { CoreMinesPanel } from './CoreMinesPanel';
import type { CoreMine, CorePermit } from '../api/core-mines';
import { useNrptiPermitFiles } from '../api/nrpti-permit-files';
import { trackException } from '../telemetry';
import { json, respond } from '../test-http';
import { queryWrapper, testQueryClient, withQueryClient } from '../test-query';

vi.mock('../telemetry', () => ({ trackException: vi.fn() }));
vi.mock('../api/nrpti-permit-files', () => ({ useNrptiPermitFiles: vi.fn() }));

const permit = (permitNo: string, over: Partial<CorePermit> = {}): CorePermit => ({
  permitNo,
  status: 'open',
  firstIssuedAt: '2001-02-03',
  authorizationEndDate: '2030-04-05',
  permittee: 'Fernhollow Mining Ltd.',
  ...over,
});

const mine = (over: Partial<CoreMine> = {}): CoreMine => ({
  id: 'core-1',
  mineNo: '0000001',
  name: 'Larkspur Mine',
  permits: [permit('M-1')],
  source: { system: 'core' },
  ...over,
});

const permits = (count: number) => Array.from({ length: count }, (_, i) => permit(`M-${i + 1}`));

const renderPanel = () => render(withQueryClient(<CoreMinesPanel projectId="901" />));

/** Each permit row under the header, as its cells' text. */
const rowsOf = (table: HTMLElement) =>
  within(table)
    .getAllByRole('row')
    .slice(1)
    .map((row) => [...(row as HTMLTableRowElement).cells].map((cell) => cell.textContent));

beforeEach(() => {
  vi.mocked(trackException).mockClear();
  vi.mocked(useNrptiPermitFiles).mockReset().mockReturnValue({ files: new Map(), isError: false });
});
afterEach(() => vi.unstubAllGlobals());

describe('CoreMinesPanel', () => {
  it('shows each mine with its number and permits, status in words', async () => {
    respond(
      json([
        mine({ permits: [permit('M-1'), permit('M-2', { status: 'closed', permittee: 'Old Quarry Co.' })] }),
        mine({ id: 'core-2', mineNo: '0000002', name: 'Tamarack Pit' }),
      ]),
    );

    renderPanel();

    expect(rowsOf(await screen.findByRole('table', { name: 'Permits for Larkspur Mine' }))).toEqual([
      ['M-1', 'Open', '3 Feb 2001', '5 Apr 2030', 'Fernhollow Mining Ltd.'],
      ['M-2', 'Closed', '3 Feb 2001', '5 Apr 2030', 'Old Quarry Co.'],
    ]);
    expect(screen.getByText('2 permits, 1 open')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Tamarack Pit' })).toBeInTheDocument();
    expect(screen.getByText('Mine number 0000002')).toBeInTheDocument();
  });

  it('lists open permits first, then newest first, then by permit number', async () => {
    respond(
      json([
        mine({
          permits: [
            permit('C-1', { status: 'closed', firstIssuedAt: '2020-01-01' }),
            permit('M-10', { firstIssuedAt: '1999-01-01' }),
            permit('M-9', { firstIssuedAt: '1999-01-01' }),
            permit('M-50', { firstIssuedAt: '2010-01-01' }),
          ],
        }),
      ]),
    );

    renderPanel();

    const rows = rowsOf(await screen.findByRole('table'));
    expect(rows.map(([permitNo]) => permitNo)).toEqual(['M-50', 'M-9', 'M-10', 'C-1']);
  });

  it('shows a dash, read out as "Not recorded", for each value CORE does not have', async () => {
    const empty = { permitNo: null, status: null, firstIssuedAt: null, authorizationEndDate: null, permittee: null };
    respond(json([mine({ permits: [empty] })]));

    renderPanel();

    expect(await screen.findByRole('rowheader', { name: 'Not recorded' })).toHaveTextContent('—');
    const cells = screen.getAllByRole('cell', { name: 'Not recorded' });
    expect(cells.map((cell) => cell.textContent)).toEqual(Array(4).fill('—Not recorded'));
  });

  it('still shows a mine that has no name and no permits', async () => {
    respond(json([mine({ name: null, permits: [] })]));

    renderPanel();

    expect(await screen.findByRole('heading', { name: 'Unnamed mine' })).toBeInTheDocument();
    expect(screen.getByText('CORE lists no permits for this mine.')).toBeInTheDocument();
  });

  it('lists NRPTI files under the permit they belong to, as new-tab links in the order given', async () => {
    const files = new Map([
      [
        'M-1',
        [
          { id: 'd1', fileName: 'Amendment 2.pdf', url: 'https://files.test/d1', issuedOn: '2023-08-01' },
          { id: 'd2', fileName: 'Amendment 1.pdf', url: 'https://files.test/d2', issuedOn: null },
        ],
      ],
      ['M-3', [{ id: 'd3', fileName: 'Permit.pdf', url: 'https://files.test/d3', issuedOn: '2020-02-02' }]],
    ]);
    vi.mocked(useNrptiPermitFiles).mockReturnValue({ files, isError: false });
    respond(json([mine({ permits: [permit('M-1'), permit('M-2'), permit('M-3')] })]));

    renderPanel();

    const fold = (await screen.findByText('2 files for M-1')).closest('details')!;
    expect(fold).not.toHaveAttribute('open');
    expect(fold.closest('tr')!.previousElementSibling).toHaveTextContent(/^M-1Open/);
    expect(screen.queryByText(/files? for M-2/)).not.toBeInTheDocument();
    expect(screen.getByText('1 file for M-3')).toBeInTheDocument();
    const items = within(fold).getAllByRole('listitem', { hidden: true });
    expect(items.map((item) => item.textContent)).toEqual([
      '1 Aug 2023Amendment 2.pdf (opens in a new tab)',
      '—Not recordedAmendment 1.pdf (opens in a new tab)',
    ]);
    const link = within(items[0]).getByRole('link', { hidden: true });
    expect(link).toHaveAttribute('href', 'https://files.test/d1');
    expect(link).toHaveAttribute('target', '_blank');
    expect(screen.getByRole('status')).toHaveTextContent('The newest may be missing.');
    expect(useNrptiPermitFiles).toHaveBeenCalledWith('0000001');
  });

  it('says the permit files are loading until NRPTI answers', async () => {
    vi.mocked(useNrptiPermitFiles).mockReturnValue({ files: undefined, isError: false });
    respond(json([mine()]));

    renderPanel();

    expect(await screen.findByRole('status')).toHaveTextContent('Loading permit files from NRPTI…');
  });

  it('says there are no files when NRPTI has some only for a permit CORE does not list', async () => {
    const files = new Map([
      ['M-9', [{ id: 'd1', fileName: 'Permit.pdf', url: 'https://files.test/d1', issuedOn: '2020-02-02' }]],
    ]);
    vi.mocked(useNrptiPermitFiles).mockReturnValue({ files, isError: false });
    respond(json([mine()]));

    renderPanel();

    expect(await screen.findByRole('status')).toHaveTextContent('No permit files are available from NRPTI.');
  });

  it('still shows the permits when their files could not be loaded, and says so', async () => {
    vi.mocked(useNrptiPermitFiles).mockReturnValue({ files: undefined, isError: true });
    respond(json([mine()]));

    renderPanel();

    expect(await screen.findByRole('alert')).toHaveTextContent('Permit files could not be loaded from NRPTI.');
    expect(screen.getByRole('rowheader', { name: 'M-1' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { hidden: true })).not.toBeInTheDocument();
  });

  it('leaves out mines from any other source', async () => {
    respond(json([mine({ id: 'n1', name: 'Juniper Mine', source: { system: 'nrpti' } }), mine()]));

    renderPanel();

    expect(await screen.findByText('Larkspur Mine')).toBeInTheDocument();
    expect(screen.queryByText('Juniper Mine')).not.toBeInTheDocument();
  });

  it('starts a list of more than ten permits folded and a shorter one open', async () => {
    respond(json([mine({ permits: permits(11) }), mine({ id: 'core-2', permits: permits(10) })]));

    renderPanel();

    expect((await screen.findByText('11 permits, 11 open')).closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText('10 permits, 10 open').closest('details')).toHaveAttribute('open');
  });

  it('says so when no CORE mine is linked', async () => {
    respond(json([]));

    renderPanel();

    expect(await screen.findByText('No CORE mine is linked to this project.')).toBeInTheDocument();
  });

  it('shows nothing, loading or answered, where the source is off and the read answers 404', async () => {
    respond(json({ error: 'not found' }, 404));
    const client = testQueryClient();
    const Wrapper = queryWrapper(client);

    const { container } = render(<Wrapper><CoreMinesPanel projectId="901" /></Wrapper>);

    expect(container).toBeEmptyDOMElement();
    await waitFor(() => expect(client.getQueryState(['core-mines', '901'])?.status).toBe('error'));
    expect(container).toBeEmptyDOMElement();
    expect(trackException).not.toHaveBeenCalled();
  });

  it('says CORE could not be loaded, and reports the failure once', async () => {
    respond(json({ error: 'boom' }, 500));

    renderPanel();

    expect(await screen.findByRole('alert')).toHaveTextContent('CORE mines and permits could not be loaded.');
    expect(trackException).toHaveBeenCalledTimes(1);
    expect(trackException).toHaveBeenCalledWith(expect.objectContaining({ status: 500 }), { read: 'core-mines' });
  });

  it('does not report a read cancelled by leaving the page', async () => {
    const cancelled = vi.fn();
    vi.stubGlobal('fetch', (_url: unknown, { signal }: RequestInit) =>
      new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => {
          cancelled();
          reject(signal!.reason);
        });
      }),
    );
    renderPanel().unmount();
    await waitFor(() => expect(cancelled).toHaveBeenCalled());

    // A second read that fails for real settles after the cancelled one, so one report means it was skipped.
    respond(json({ error: 'boom' }, 500));
    renderPanel();
    await screen.findByRole('alert');

    expect(trackException).toHaveBeenCalledTimes(1);
  });
});
