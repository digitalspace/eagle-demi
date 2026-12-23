import { useState } from 'react';
import { ApiError } from '../api/client';
import { useCoreMines, type CoreMine, type CorePermit } from '../api/core-mines';
import { useNrptiPermitFiles, type PermitFile, type PermitFiles } from '../api/nrpti-permit-files';
import { dayMonthYear } from '../dates';

const UNFOLDED_UP_TO = 10;

/** Permits can share an issue date; the number keeps their order the same on every load. */
function inOrder(permits: CorePermit[]): CorePermit[] {
  const rank = (permit: CorePermit) => (permit.status === 'open' ? 0 : 1);
  return [...permits].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (b.firstIssuedAt ?? '').localeCompare(a.firstIssuedAt ?? '') ||
      (a.permitNo ?? '').localeCompare(b.permitNo ?? '', undefined, { numeric: true }),
  );
}

function Missing() {
  return (
    <span className="cell--muted">
      <span aria-hidden="true">—</span>
      <span className="visually-hidden">Not recorded</span>
    </span>
  );
}

function StatusPill({ status }: { status: CorePermit['status'] }) {
  if (status === 'open') return <span className="pill pill--success">Open</span>;
  if (status === 'closed') return <span className="pill pill--neutral">Closed</span>;
  return <Missing />;
}

function FileRow({ permitNo, files }: { permitNo: string; files: PermitFile[] }) {
  return (
    <tr>
      <td colSpan={5}>
        <details className="ps-sources">
          <summary className="ps-sources__summary">
            {files.length} {files.length === 1 ? 'file' : 'files'} for {permitNo}
          </summary>
          <ul className="ps-list ps-list--nested">
            {files.map((file) => (
              <li key={file.id} className="ps-list__row">
                <span className="ps-list__date">{dayMonthYear(file.issuedOn) || <Missing />}</span>
                {/* Some file names are one unbroken word, wider than a phone. */}
                <span className="cell__mono--wrap">
                  <a className="ps-card__link" href={file.url} target="_blank" rel="noopener noreferrer">
                    {file.fileName}
                    <span className="visually-hidden"> (opens in a new tab)</span>
                  </a>
                </span>
              </li>
            ))}
          </ul>
        </details>
      </td>
    </tr>
  );
}

/** `data-label` stands in for the column header on a phone, short enough for both dates to share a line. */
function PermitRow({ permit, files }: { permit: CorePermit; files: PermitFile[] }) {
  return (
    <>
      <tr>
        <th scope="row">{permit.permitNo || <Missing />}</th>
        <td>
          <StatusPill status={permit.status} />
        </td>
        <td className="cell--nowrap" data-label="Issued">
          {dayMonthYear(permit.firstIssuedAt) || <Missing />}
        </td>
        <td className="cell--nowrap" data-label="Ends">
          {dayMonthYear(permit.authorizationEndDate) || <Missing />}
        </td>
        <td data-label="Permittee">{permit.permittee || <Missing />}</td>
      </tr>
      {permit.permitNo && files.length > 0 && <FileRow permitNo={permit.permitNo} files={files} />}
    </>
  );
}

function filesStatus(files: PermitFiles | undefined, anyListed: boolean): string {
  if (!files) return 'Loading permit files from NRPTI…';
  if (!anyListed) return 'No permit files are available from NRPTI.';
  return 'Files come from NRPTI, which does not have them all. The newest may be missing.';
}

function Permits({ permits, mineNo, mineName }: { permits: CorePermit[]; mineNo: string; mineName: string }) {
  const { files, isError } = useNrptiPermitFiles(mineNo);
  const filesOf = (permit: CorePermit) => files?.get(permit.permitNo ?? '') ?? [];
  // Decided once when the mine mounts, so a refetch never snaps an open list shut.
  const [open, setOpen] = useState(permits.length <= UNFOLDED_UP_TO);
  const openCount = permits.filter((permit) => permit.status === 'open').length;
  return (
    <details className="ps-sources" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="ps-sources__summary">
        {permits.length} {permits.length === 1 ? 'permit' : 'permits'}, {openCount} open
      </summary>
      <table className="ps-permits">
        <caption className="visually-hidden">Permits for {mineName}</caption>
        <thead>
          <tr>
            <th scope="col">Permit</th>
            <th scope="col">Status</th>
            <th scope="col">First issued</th>
            <th scope="col">Authorization end</th>
            <th scope="col">Permittee</th>
          </tr>
        </thead>
        <tbody>
          {inOrder(permits).map((permit, i) => (
            <PermitRow key={i} permit={permit} files={filesOf(permit)} />
          ))}
        </tbody>
      </table>
      {isError && (
        <p className="ps-list__text" role="alert">
          Permit files could not be loaded from NRPTI.
        </p>
      )}
      {!isError && (
        <p className="ps-list__text" role="status">
          {filesStatus(files, permits.some((permit) => filesOf(permit).length > 0))}
        </p>
      )}
    </details>
  );
}

function MineCard({ mine }: { mine: CoreMine }) {
  const name = mine.name || 'Unnamed mine';
  return (
    <div className="ps-card ps-card--wide">
      <h3 className="ps-card__title">{name}</h3>
      <p className="ps-card__text">Mine number {mine.mineNo}</p>
      {mine.permits.length > 0 ? (
        <Permits permits={mine.permits} mineNo={mine.mineNo} mineName={name} />
      ) : (
        <p className="ps-card__text">CORE lists no permits for this mine.</p>
      )}
    </div>
  );
}

function CoreMinesBody({ mines }: { mines: CoreMine[] | undefined }) {
  if (!mines) {
    return (
      <p className="ps-note" role="alert">
        CORE mines and permits could not be loaded. Reload the page to try again. The rest of this page is unaffected.
      </p>
    );
  }
  if (!mines.length) return <p className="ps-note">No CORE mine is linked to this project.</p>;
  return (
    <div className="ps-cards">
      {mines.map((mine) => (
        <MineCard key={mine.id} mine={mine} />
      ))}
    </div>
  );
}

export function CoreMinesPanel({ projectId }: { projectId: string }) {
  const { data: mines, error } = useCoreMines(projectId);
  // Nothing while loading, so the section never flashes up where the source is off and the API answers 404.
  if (!mines && (!error || (error instanceof ApiError && error.status === 404))) return null;
  return (
    <section className="ps-section" aria-labelledby="ps-core-h">
      <h2 id="ps-core-h" className="ps-section__title">
        CORE
      </h2>
      <p className="ps-section__lede">Mines and permits from CORE, the mines system run by Mines Digital Services.</p>
      <CoreMinesBody mines={mines} />
    </section>
  );
}
