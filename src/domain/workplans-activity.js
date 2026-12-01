'use strict';

// Pure: the caller redacts the project row first, so a decision dialed away from the caller reads as missing;
// the caller then sets `decisionHidden`, so such a row is not taken for one with no decision.

const { dayOf, daysBetween } = require('./work-model');
const { RESPONSIBLE_EPD, WORK_LEAD } = require('./track-work-staff');
const { isRunningWork } = require('./works-time-limit');

/** Group of a project whose stored `eacDecision` name, lowercased, ends its time with EAO. */
const ENDED_GROUP_OF = new Map([
  ...['withdrawn', 'application withdrawn', 'terminated', 'assessment terminated', 'certificate refused', 'certificate expired']
    .map(name => [name, 'did-not-proceed']),
  ...['regulatory transfer', 'project designated non-reviewable', 'not designated reviewable']
    .map(name => [name, 'no-longer-regulated'])
]);

/** Decision names, lowercased, of a project still under assessment; '' stands for none. */
const PRE_DECISION = new Set(['', 'in progress']);

/** A work whose decision date lies this many days or fewer before today counts as just finished. */
const JUST_FINISHED_DAYS = 90;

/** A work that makes its project active: any type, running by the time-limit rule. */
const countsAsActive = (work) => isRunningWork(work);

// Without `source` and `isActive`, the time-limit rule checks the state alone.
const hasRunningState = (work) => isRunningWork({ workState: work.workState });

/** A work on hold: a Track work marked inactive in a running state, or a sheet work in state `inactive`. */
const isPaused = (work) =>
  work.workState === 'inactive' || (work.source === 'track' && work.isActive === false && hasRunningState(work));

/** The project's decision name, trimmed and lowercased; '' when it has none. A string decision is read as the name. */
function decisionNameOf(project) {
  const decision = project?.eacDecision;
  const name = typeof decision === 'string' ? decision : decision?.name;
  return typeof name === 'string' ? name.trim().toLowerCase() : '';
}

/**
 * `active` when a work runs, else `did-not-proceed` or `no-longer-regulated` when the decision ended the project, else
 * `active` when a work is paused before any decision, else `steady-state`.
 */
function activityGroupOf(project, works) {
  const list = works || [];
  if (list.some(countsAsActive)) return 'active';
  const ended = ENDED_GROUP_OF.get(decisionNameOf(project));
  if (ended) return ended;
  if (!project?.decisionHidden && PRE_DECISION.has(decisionNameOf(project)) && list.some(isPaused)) return 'active';
  return 'steady-state';
}

/** Orders by the day `dayKey` gives, ascending (`direction` 1) or descending (-1), no day last, ties by `workId`. */
const byDay = (dayKey, direction) => (a, b) => {
  const [x, y] = [dayKey(a), dayKey(b)];
  if (x === y) return String(a.workId).localeCompare(String(b.workId));
  if (!x || !y) return x ? -1 : 1;
  return x < y ? -direction : direction;
};
const startOf = (work) => dayOf(work.startDate);
const decidedOf = (work) => dayOf(work.decisionDate);

/**
 * EPD of the latest-started work naming one; Lead of the first naming one among ongoing (latest start first), upcoming
 * (nearest first), then just finished works (latest decision first); paused ones only if `activityGroup` is 'active'.
 */
function projectPeopleOf(works, staffOf, today, activityGroup) {
  const list = works || [];
  const firstWith = (role, ordered) => {
    for (const work of ordered) {
      const entry = staffOf(work).find(person => person?.role === role);
      if (entry) return { name: entry.name ?? null, username: entry.username ?? null, email: entry.email ?? null };
    }
    return null;
  };
  const latestStart = [...list].sort(byDay(startOf, -1));
  const leadable = activityGroup === 'active' ? latestStart : latestStart.filter(work => !isPaused(work));
  const ongoing = leadable.filter(work => isRunningWork(work) || isPaused(work));
  const upcoming = leadable.filter(work => startOf(work) > today).sort(byDay(startOf, 1));
  const finished = leadable.filter((work) => {
    const decided = decidedOf(work);
    if (!decided) return false;
    const age = daysBetween(decided, today);
    return age >= 0 && age <= JUST_FINISHED_DAYS;
  }).sort(byDay(decidedOf, -1));
  return {
    projectEpd: firstWith(RESPONSIBLE_EPD, latestStart),
    projectLead: firstWith(WORK_LEAD, [...ongoing, ...upcoming, ...finished])
  };
}

module.exports = { activityGroupOf, countsAsActive, projectPeopleOf };
