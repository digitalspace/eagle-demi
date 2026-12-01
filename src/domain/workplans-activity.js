'use strict';

// Pure: the caller redacts the project row first, so a decision dialed away from the caller reads as missing.

const { isRunningWork } = require('./works-time-limit');

/** Stored `eacDecision` names, lowercased, that end a project's time with EAO. */
const ENDED_DECISIONS = new Set([
  'withdrawn', 'application withdrawn', 'terminated', 'assessment terminated', 'certificate refused', 'certificate expired',
  'project designated non-reviewable', 'not designated reviewable', 'regulatory transfer'
]);

/** A work that makes its project active: any type, running by the time-limit rule. */
const countsAsActive = (work) => isRunningWork(work);

/** True when the project's EA decision ends it; a string decision is read as the name. */
function isNoLongerWithEao(project) {
  const decision = project?.eacDecision;
  const name = typeof decision === 'string' ? decision : decision?.name;
  return typeof name === 'string' && ENDED_DECISIONS.has(name.trim().toLowerCase());
}

/** `active` when a work runs, else `completed` when the decision ended the project, else `steady-state`. */
function activityGroupOf(project, works) {
  if ((works || []).some(countsAsActive)) return 'active';
  if (isNoLongerWithEao(project)) return 'completed';
  return 'steady-state';
}

module.exports = { ENDED_DECISIONS, activityGroupOf, countsAsActive, isNoLongerWithEao };
