import { useId } from 'react';
import { ME, myName, whoName } from './assigned';

export interface People {
  names: string[];
  teams: string[];
  /** Works with no one on them (sheet works): hidden while Assigned to or Team is set. */
  unassigned: number;
}

interface Picked {
  who: string;
  team: string;
  people: People;
}

const hidesSheetWorks = ({ who, team, people }: Picked) => Boolean(whoName(who) || team) && people.unassigned > 0;

/** Assigned to and Team, as two selects; `noteId` is the SheetNote that describes them while it shows. */
export function AssignedFields({ who, team, people, noteId, change }: Picked & { noteId: string; change: (c: { who?: string; team?: string }) => void }) {
  const whoId = useId();
  const teamId = useId();
  const me = myName();
  const whoLabel = who === ME ? `Me${me ? ` (${me})` : ''}` : who || 'Anyone';
  const describedBy = hidesSheetWorks({ who, team, people }) ? noteId : undefined;
  return (
    <>
      <div className="wp-ov-fld wp-ov-fld--pick">
        <label className="wp-ov-tlab" htmlFor={whoId}>
          Assigned to
        </label>
        <select id={whoId} className="wp-dsel" value={who} title={`Assigned to: ${whoLabel}`} aria-describedby={describedBy} onChange={(event) => change({ who: event.target.value })}>
          <option value="">Anyone</option>
          {me && <option value={ME}>Me ({me})</option>}
          {/* A name picked from the URL stays offered even when no work has it. */}
          {[...new Set([...people.names, ...(who && who !== ME ? [who] : [])])].map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>
      <div className="wp-ov-fld wp-ov-fld--pick">
        <label className="wp-ov-tlab" htmlFor={teamId}>
          Team
        </label>
        <select id={teamId} className="wp-dsel" value={team} title={`Team: ${team || 'Any'}`} aria-describedby={describedBy} onChange={(event) => change({ team: event.target.value })}>
          <option value="">Any</option>
          {[...new Set([...people.teams, ...(team ? [team] : [])])].map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>
    </>
  );
}

/** Says how many sheet works Assigned to or Team hides; always rendered, so it is announced when a filter brings it. */
export function SheetNote({ id, ...picked }: Picked & { id: string }) {
  const shown = hidesSheetWorks(picked);
  const n = picked.people.unassigned;
  return (
    <p className={shown ? 'wp-ov-fnote' : 'wp-ov-fnote visually-hidden'} id={id} aria-live="polite">
      {shown && <>{n === 1 ? '1 sheet work has' : `${n} sheet works have`} no one assigned in Track and {n === 1 ? 'is' : 'are'} hidden by these filters.</>}
    </p>
  );
}
