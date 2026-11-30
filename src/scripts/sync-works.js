'use strict';

/**
 * The nightly's half of the works dual write: each mirrored Track work as one `works` document.
 * Repair only: a document a push stamped after the pull started is the push's, and is left alone.
 */

const config = require('../config');
const works = require('../repositories/works');
const { writeGuarded } = require('../helpers/etag-write');
const { workDocOf } = require('../seed/track-mappers');
const { TRACK_OWNED } = require('../merge/track-record');
const { TRACK_STAFF_ID, TRACK_STAFF_KIND, staffPullOn, trackWorkStaff } = require('../domain/track-work-staff');
const { logger } = require('../utils/logger');

/** Any stamp after {pushedAt}: a push read Track after this pull did. */
const newerThan = (doc, pushedAt) => Number.isFinite(pushedAt) &&
  Object.values((doc && doc.pushStamps) || {}).some(stamp => stamp > pushedAt);

// Every key the mapper writes, bar the write time and the owner stamp (a legacy document lacks it until it changes).
const UNCOMPARED = new Set(['updatedAt', 'source', 'owner']);
const sameDoc = (doc, stored) => Boolean(stored) && stored.deleted !== true &&
  Object.keys(doc).every(key => UNCOMPARED.has(key) || JSON.stringify(doc[key]) === JSON.stringify(stored[key]));

/** `decide(current)` gives `{status}` to leave it, `{doc}` to save or `{tombstone: true}`. */
async function writeOne(projectId, id, stored, decide, live) {
  const guard = (current) => ({ owner: TRACK_OWNED.owner, etag: current && current._etag, existing: current });
  return writeGuarded({
    existing: stored,
    reread: () => works.get(projectId, id),
    attempt: async (current) => {
      const decided = decide(current);
      if (decided.status || !live) return { status: decided.status || 'written' };
      const { status } = decided.tombstone
        ? await works.tombstone(current, guard(current))
        : await works.save(decided.doc, guard(current));
      // Another owner took the document over (or holds the id); Track leaves it alone.
      return { status: status === 'foreign' ? 'adopted' : status };
    },
    onLost: (_current, attempt) =>
      logger.warn('[track-works] work write lost its etag race, rebuilding', { projectId, id, attempt })
  });
}

/** A Track work as its document, keeping the stored push stamps. */
const upsert = (doc, pushedAt) => (current) => {
  if (newerThan(current, pushedAt)) return { status: 'stale' };
  const next = { ...doc, ...TRACK_OWNED, pushStamps: (current && current.pushStamps) || {} };
  return sameDoc(next, current) ? { status: 'unchanged' } : { doc: next };
};

/** A stored work missing from Track's list. */
const vanish = (pushedAt) => (current) => {
  if (!current || current.deleted === true) return { status: 'unchanged' };
  return newerThan(current, pushedAt) ? { status: 'stale' } : { tombstone: true };
};

/** Each listed work's team and staff; a work whose staff read failed keeps its stored entry. */
function staffDocOf(projectId, listedWorks, stored) {
  const kept = (stored && stored.works) || {};
  const entries = {};
  for (const [id, work] of listedWorks) {
    entries[id] = !Array.isArray(work.staff_roles) && kept[id] ? kept[id] : trackWorkStaff(work, work.staff_roles);
  }
  return { id: TRACK_STAFF_ID, projectId, kind: TRACK_STAFF_KIND, ...TRACK_OWNED, works: entries };
}

const replaceStaff = (doc) => (current) =>
  (current && JSON.stringify(current.works) === JSON.stringify(doc.works) ? { status: 'unchanged' } : { doc });

/** The project's staff document replaced whole, outside the work counts bar a failure. */
async function syncStaffDoc(projectId, listedWorks, live, counts) {
  const stored = await works.get(projectId, TRACK_STAFF_ID);
  if (!stored && listedWorks.size === 0) return;
  const { status } = await writeOne(projectId, TRACK_STAFF_ID, stored, replaceStaff(staffDocOf(projectId, listedWorks, stored)), live);
  if (status !== 'conflict') return;
  counts.failed++;
  logger.error(`[track-works] staff ${projectId} not written`, { status });
}

/**
 * Saves each nested Track work ({trackWorks}), tombstones stored ones missing from it, and on dev and test the staff
 * document. No container call while WORKS_WRITE is off or the works were not read; {pushedAt} is the pull's start.
 */
async function syncWorkDocs(projectId, trackWorks, { pushedAt = null, live = false, now = null } = {}) {
  const counts = { written: 0, unchanged: 0, stale: 0, adopted: 0, failed: 0 };
  if (!config.worksWrite || !Array.isArray(trackWorks)) return counts;
  const tally = (id, { status }) => {
    if (status !== 'conflict') return counts[status]++;
    counts.failed++;
    logger.error(`[track-works] work ${projectId}/${id} not written`, { status });
  };
  try {
    const owned = await works.listByProject(projectId, { includeDeleted: true, owner: TRACK_OWNED.owner });
    const stored = new Map(owned.map(doc => [doc.id, doc]));
    const listed = new Map();
    for (const work of trackWorks) {
      const doc = workDocOf(work, { projectId, updatedAt: now });
      if (!doc) continue;
      listed.set(doc.id, work);
      // Read an id the owned list lacks: when another owner holds it, a blind create would lose and log a race.
      const current = stored.get(doc.id) || await works.get(projectId, doc.id);
      tally(doc.id, await writeOne(projectId, doc.id, current, upsert(doc, pushedAt), live));
    }
    for (const [id, doc] of stored) {
      if (!listed.has(id) && doc.deleted !== true) tally(id, await writeOne(projectId, id, doc, vanish(pushedAt), live));
    }
    if (staffPullOn(config.environmentName)) await syncStaffDoc(projectId, listed, live, counts);
  } catch (err) {
    counts.failed++;
    logger.error(`[track-works] project ${projectId} works not written`, { error: err.message, stack: err.stack });
  }
  return counts;
}

module.exports = { syncWorkDocs };
