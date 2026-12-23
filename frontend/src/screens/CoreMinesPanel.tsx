import { useState } from 'react';
import { ApiError } from '../api/client';
import { useCoreMines, type CoreMine, type CorePermit } from '../api/core-mines';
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

/** `data-label` stands in for the column header on a phone, short enough for both dates to share a line. */
function PermitRow({ permit }: { permit: CorePermit }) {
  return (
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
  );
}

function Permits({ permits, mineName }: { permits: CorePermit[]; mineName: string }) {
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
            <PermitRow key={i} permit={permit} />
          ))}
        </tbody>
      </table>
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
        <Permits permits={mine.permits} mineName={name} />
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
