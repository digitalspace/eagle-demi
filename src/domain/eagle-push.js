'use strict';

const { logger } = require('../utils/logger');
const { writeGuarded } = require('../helpers/etag-write');
const { heldSealed, systemAccess } = require('../helpers/access-sql');
const { constrainToProject, DELETED_CEILING } = require('../repositories/documents');

/**
 * The pusher's clock on the mirrored row. The etag guard makes a race safe but not ordered, so a later
 * push is compared against this stamp and an older body from another eagle-api pod is refused.
 */
const PUSHED_AT_FIELD = 'eaglePushedAt';

/**
 * True when this push is older than the stored row's; equal or missing stamps write. No skew tolerance: refusing
 * a skewed push ends in the same state as accepting a stale one, and any window admits the stale pushes.
 */
function isStalePush(pushedAt, current, field = PUSHED_AT_FIELD) {
  // Not mongoose's `__v`: publish, unpublish and extension write through doc.save() and Model.updateOne,
  // which skip the findOneAndUpdate hook that bumps it (eagle-api api/helpers/models.js:71).
  if (!Number.isFinite(pushedAt) || !current) return false;
  const stored = current[field];
  return Number.isFinite(stored) && pushedAt < stored;
}

/**
 * The row to write with its ordering stamp. A push with none keeps the stored one: a Cosmos write
 * replaces the item, so dropping it would clear the ordering for every later push.
 */
function stampPush(item, pushedAt, current, field = PUSHED_AT_FIELD) {
  const stamp = Number.isFinite(pushedAt) ? pushedAt : (current && current[field]);
  return Number.isFinite(stamp) ? { ...item, [field]: stamp } : item;
}

/**
 * A row DEMI sealed keeps its ACL through a push, and its `sealedAt`: a row written without the
 * stamp would read as Eagle's seal and the next push would reopen it. See `access-sql:heldSealed`.
 */
function keepSeal(item, current) {
  if (!heldSealed(current)) return item;
  return { ...item, read: current.read, isPublished: current.isPublished, sealedAt: current.sealedAt };
}

/** The row one try stores over `current`, or null when a newer push has already landed there. */
async function pushedRow(build, current, { pushedAt = null, pushedAtField = PUSHED_AT_FIELD } = {}) {
  if (isStalePush(pushedAt, current, pushedAtField)) return null;
  return keepSeal(stampPush(await build(current), pushedAt, current, pushedAtField), current);
}

/**
 * Write the row; `build(current)` and the `pushedAt` check run per try against the row that try read.
 * `pushedAtField` names the stamp, so ENGAGE and Eagle each order their own pushes. `conflict` once every try lost.
 */
async function upsertWithRetry(repo, build, readExisting, options) {
  const existing = await readExisting();

  return writeGuarded({
    existing,
    reread: readExisting,
    attempt: async (current) => {
      const item = await pushedRow(build, current, options);
      if (!item) return { ignored: 'stale', existing: current };
      return { saved: await repo.upsert(item, current), existing: current };
    }
  });
}

const isPublic = (row) => Boolean(row) && row.read.includes('public');

/**
 * Close a row just stored as public in a partition it was not in before, if its parent has closed: that parent's
 * cascade may have run too early to see it. `build` must read the parent. `options` as for `upsertWithRetry`.
 * @returns {Promise<object>} the row as stored now
 * @throws when every try to close it lost its race, so the sender sends it again
 */
async function closeUnderClosedParent(repo, build, saved, options) {
  if (!isPublic(saved)) return saved;
  const parentId = saved[repo.PARTITION_FIELD];
  const checked = await writeGuarded({
    existing: saved,
    reread: () => repo.getById(systemAccess(), saved.id, parentId),
    attempt: async (current) => {
      // Gone or already closed: whoever did that settled it.
      if (!isPublic(current)) return { row: current || saved };
      const item = await pushedRow(build, current, options);
      if (!item || isPublic(item)) return { row: current };
      // A row another writer took over since keeps its fields and only loses `public`.
      const next = current.sourceSystem === saved.sourceSystem
        ? item
        : { ...current, read: constrainToProject(current.read, item.read), isPublished: false };
      const row = await repo.upsert(next, current);
      logger.warn('[Domain] new public row closed, its parent closed while it was written',
        { container: repo.CONTAINER, id: row.id, parentId });
      return { row };
    }
  });
  if (checked.status === 'conflict') {
    throw new Error(`${repo.CONTAINER} ${saved.id} is public under a closed parent, and every write to close it lost its race`);
  }
  return checked.row;
}

const demiOwned = (row) => Boolean(row) && row.sourceSystem === 'demi';

/** The Eagle echo applied to a row DEMI owns: no Eagle field is copied, only the raw `sources.eagle`. */
function eagleOwnedOnto(current, eagleId, doc) {
  return { ...current, eagleId, sources: { ...current.sources, eagle: doc } };
}

/**
 * `upsertWithRetry` for a mirror whose rows DEMI may own: a DEMI row keeps every field but `eagleId`, `sources.eagle`
 * and `fromEagle`; any other row is `build(current)`. `label` names the controller in the log line.
 */
async function upsertKeepingDemiRows(repo, eagleId, doc, build, readExisting, { pushedAt = null, label, fromEagle = {} }) {
  const written = await upsertWithRetry(repo,
    (current) => (demiOwned(current) ? { ...eagleOwnedOnto(current, eagleId, doc), ...fromEagle } : build(current)),
    readExisting, { pushedAt });
  if (written.saved && demiOwned(written.existing)) {
    logger.info(`[${label}] eagle push kept to the raw copy on a row it does not own`,
      { eagleId, id: written.saved.id, sourceSystem: written.existing.sourceSystem });
  }
  return written;
}

/**
 * `read` under the deleted ceiling (level 2) when Eagle pushed the record with `isDeleted: true`,
 * as the comment-period mirror does: DEMI flags and narrows a delete, it never removes the row.
 */
function underDeleteCeiling(read, doc) {
  return doc.isDeleted === true ? constrainToProject(read, DELETED_CEILING) : read;
}

module.exports = {
  PUSHED_AT_FIELD,
  isStalePush,
  stampPush,
  keepSeal,
  upsertWithRetry,
  closeUnderClosedParent,
  upsertKeepingDemiRows,
  underDeleteCeiling
};
