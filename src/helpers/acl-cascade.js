'use strict';

/**
 * Read cascade shared by `commentPeriods`, `comments`, `groups` and `inspections`. Documents keep their own
 * copy in `repositories/documents` because they need an `ownRead` snapshot; these do not.
 */

const cosmos = require('../db/cosmos-nosql');
const { constrainToProject, DELETED_CEILING } = require('../repositories/documents');
const { eagleBaseAcl, eagleReadUnder } = require('../seed/transform');
const { logger } = require('../utils/logger');

/** Passes a cascade makes over rows other writers keep moving; a row refused on the last one counts as failed. */
const ACL_CASCADE_PASSES = 3;

/**
 * @param {Array}  rows        `{id, read, eagleRead, isDeleted}` from the container's own acl
 *   projection. `isDeleted` is projected only by the containers that carry the flag.
 * @param {string} parentRead  the parent's new ACL
 * @returns {Array} `{id, read, isPublished}` per row, in `rows` order
 */
function deriveAcls(rows, parentRead) {
  return rows.map(row => {
    // Upstream ACL when the raw record has one, else the row's current ACL. `eagleBaseAcl` fails
    // closed: no upstream `read[]` lands at level 2, not at the parent's ACL.
    const capped = Array.isArray(row.eagleRead) && row.eagleRead.length > 0
      ? eagleReadUnder(row.eagleRead, parentRead)
      : constrainToProject(Array.isArray(row.read) && row.read.length > 0 ? row.read : eagleBaseAcl(null), parentRead);
    // A deleted row's raw Eagle record still says `public` — it was published right up to the
    // delete — so without this ceiling the next project publish would republish it.
    const next = row.isDeleted === true ? constrainToProject(capped, DELETED_CEILING) : capped;
    return { id: String(row.id), read: next, isPublished: next.includes('public') };
  });
}

/**
 * Patch each row on the etag it was read with, reading the rows another writer moved again. Failed rows stay in
 * `rows` with their last derived value, so a caller still narrows what hangs off them; a row gone since drops out.
 * @param {string} container
 * @param {object} options
 * @param {() => Promise<Array>} options.readRows  called once per pass; each row needs `id` and `_etag`
 * @param {(row: object) => {id: string}} options.derive  what to store for one row, under a string `id`
 * @param {(derived: object) => {partitionKey: string, operations: Array}} options.patchOf
 * @param {object} [options.scope]  ids that name the cascade in the logs
 * @returns {Promise<{succeeded: number, failed: number, failedIds: string[], rows: Array}>}
 */
async function patchInPasses(container, { readRows, derive, patchOf, scope }) {
  const total = { succeeded: 0, failed: 0, failedIds: [] };
  const derived = new Map();

  /** One guarded pass; returns the ids written since they were read. */
  const patch = async (rows) => {
    if (rows.length === 0) return [];
    const { succeeded, failed, failedIds = [], skippedIds = [] } = await cosmos.bulkVerified(container, rows.map(row => {
      const next = derive(row);
      derived.set(next.id, next);
      const { partitionKey, operations } = patchOf(next);
      return { operationType: 'Patch', partitionKey, id: next.id, ifMatch: row._etag, resourceBody: { operations } };
    }));
    total.succeeded += succeeded;
    total.failed += failed;
    total.failedIds.push(...failedIds);
    return skippedIds;
  };

  let lost = await patch(await readRows());
  for (let pass = 2; lost.length > 0 && pass <= ACL_CASCADE_PASSES; pass++) {
    logger.warn('[acl-cascade] rows moved during the cascade, reading them again', { container, ...scope, pass, rows: lost.length });
    try {
      const moved = new Set(lost);
      const rows = (await readRows()).filter(row => moved.has(String(row.id)));
      lost.forEach(id => derived.delete(id));
      // Kept in case the patch throws: a row that has gone is not a failure.
      lost = rows.map(row => String(row.id));
      lost = await patch(rows);
    } catch (err) {
      // Not thrown: the caller still has to carry `rows` to what hangs off them.
      logger.error('[acl-cascade] cascade pass failed', { container, ...scope, pass, error: err.message, stack: err.stack });
      break;
    }
  }

  return {
    succeeded: total.succeeded,
    failed: total.failed + lost.length,
    failedIds: [...total.failedIds, ...lost],
    rows: [...derived.values()]
  };
}

/** `patchInPasses` over one partition, each row derived from its own ACL and `parentRead` (`deriveAcls`). */
async function cascadeAcl(container, partitionKey, readRows, parentRead) {
  if (!Array.isArray(parentRead) || parentRead.length === 0) {
    throw new TypeError('[acl-cascade] requires a non-empty read[] ACL');
  }
  const partitionId = String(partitionKey);
  const updatedAt = new Date().toISOString();
  return patchInPasses(container, {
    readRows,
    derive: row => deriveAcls([row], parentRead)[0],
    patchOf: ({ read, isPublished }) => ({
      partitionKey: partitionId,
      operations: [
        { op: 'set', path: '/read', value: read },
        { op: 'set', path: '/isPublished', value: isPublished },
        { op: 'set', path: '/updatedAt', value: updatedAt }
      ]
    }),
    scope: { partitionId }
  });
}

module.exports = { deriveAcls, patchInPasses, cascadeAcl };
