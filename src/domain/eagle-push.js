'use strict';

const { logger } = require('../utils/logger');
const { writeGuarded } = require('../helpers/etag-write');
const { heldSealed, systemAccess } = require('../helpers/access-sql');
const { duplicateIdError } = require('../helpers/duplicate-id');
const { constrainToProject, DELETED_CEILING } = require('../repositories/documents');
const moved = require('../repositories/_moved');

const { markField } = moved;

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

/**
 * `item` marked with the partition it leaves, so a failed delete of the old copy reads as a move; a stored
 * mark carries over until a finish step clears it. A row that never moved gets no field.
 */
function withMoveMark(item, current, partitionField) {
  if (!current || !partitionField) return item;
  const field = markField(partitionField);
  if (String(item[partitionField]) !== String(current[partitionField])) {
    return { ...item, [field]: String(current[partitionField]) };
  }
  return current[field] == null ? item : { ...item, [field]: current[field] };
}

/** The row one try stores over `current` in `repo`, or null when a newer push has already landed there. */
async function pushedRow(repo, build, current, { pushedAt = null, pushedAtField = PUSHED_AT_FIELD } = {}) {
  if (isStalePush(pushedAt, current, pushedAtField)) return null;
  const item = keepSeal(stampPush(await build(current), pushedAt, current, pushedAtField), current);
  return withMoveMark(item, current, repo.PARTITION_FIELD);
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
      const item = await pushedRow(repo, build, current, options);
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
      const item = await pushedRow(repo, build, current, options);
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

/** Past this many lost deletes of an old copy, the finish step throws and the next push tries again. */
const FINISH_TRIES = 3;

const ownedOutsideEagle = (row) => row.sourceSystem !== 'eagle';
const statusOf = (err) => err.code || err.statusCode;
const partitionOf = (repo, row) => String(row[repo.PARTITION_FIELD]);

/**
 * The copy that stays: the one owned outside Eagle, else the newer push, the marked row on a tie.
 * Null when both are owned outside Eagle, as neither may be deleted.
 */
function keeperOf(marked, old) {
  const outside = [marked, old].filter(ownedOutsideEagle);
  if (outside.length === 2) return null;
  if (outside.length === 1) return outside[0];
  return isStalePush(marked[PUSHED_AT_FIELD], old) ? old : marked;
}

/** A clear that lost to another writer is left alone: the next finish step finds no copy and clears it. */
async function clearMarkOn(repo, marked) {
  try {
    return await moved.clearMark(repo.CONTAINER, repo.PARTITION_FIELD, marked);
  } catch (err) {
    if (![404, 412].includes(statusOf(err))) throw err;
    return marked;
  }
}

/** Delete `old`; false on a 412, so the caller reads it again. Logs and throws any other failure. */
async function removedOld(repo, old, fields) {
  try {
    await moved.removeCopy(repo.CONTAINER, repo.PARTITION_FIELD, old);
  } catch (err) {
    if (statusOf(err) === 412) return false;
    logger.error('[Domain] old copy of a moved row not removed', { ...fields, error: err.message, stack: err.stack });
    throw err;
  }
  logger.info('[Domain] old copy of a moved row removed', fields);
  return true;
}

/**
 * Settle the two copies a move leaves: one is deleted at the etag read, by owner and push stamp, and a kept
 * marked row loses its mark. Throws when the delete fails, or keeps losing its race, so the push answers 500.
 * @returns {Promise<{row: object, removed: boolean}>} the row left
 */
async function finishMove(repo, marked) {
  const from = marked[markField(repo.PARTITION_FIELD)];
  const fields = { container: repo.CONTAINER, id: marked.id, from, to: partitionOf(repo, marked) };
  for (let tryNumber = 1; tryNumber <= FINISH_TRIES; tryNumber++) {
    const old = await moved.readCopyIn(repo.CONTAINER, marked.id, from);
    if (!old) return { row: await clearMarkOn(repo, marked), removed: false };
    const keeper = keeperOf(marked, old);
    if (!keeper) {
      logger.error('[Domain] both copies of a moved row are owned outside Eagle, none removed',
        { ...fields, sourceSystems: [marked.sourceSystem, old.sourceSystem] });
      return { row: marked, removed: false };
    }
    if (keeper === old) {
      // A 412 throws: this copy changed since, so there is no row to decide over any more.
      await moved.removeCopy(repo.CONTAINER, repo.PARTITION_FIELD, marked);
      return { row: old, removed: true };
    }
    if (await removedOld(repo, old, fields)) return { row: await clearMarkOn(repo, marked), removed: true };
  }
  const err = new Error(`${repo.CONTAINER} ${marked.id}: the old copy of a move kept changing, not removed`);
  logger.error('[Domain] old copy of a moved row not removed', { ...fields, error: err.message, stack: err.stack });
  throw err;
}

/**
 * The stored row a push of `id` to `target` writes over. A pending move to another partition is finished first,
 * so a write never starts beside a second copy. `fallback` runs when no row holds `id`; `onRemoved` on a removal.
 * @throws `DUPLICATE_ID` when unmarked copies leave none in `target`
 */
async function readSettled(repo, id, target, { fallback, onRemoved } = {}) {
  const copies = await moved.copiesById(repo.CONTAINER, id);
  if (copies.length === 0) return fallback ? (await fallback()) || null : null;
  if (copies.length === 1) return copies[0];

  const marked = moved.markedCopy(copies, repo.PARTITION_FIELD);
  if (marked) {
    if (marked.sourceSystem === 'engage' || partitionOf(repo, marked) === String(target)) return marked;
    const { row, removed } = await finishMove(repo, marked);
    if (removed && onRemoved) onRemoved();
    return row;
  }
  const inTarget = copies.find(row => partitionOf(repo, row) === String(target));
  const partitionKeys = copies.map(row => row[repo.PARTITION_FIELD]);
  if (!inTarget) throw duplicateIdError(repo.CONTAINER, id, partitionKeys);
  logger.warn('[Domain] unmarked copies of one id, the one in the target partition is written',
    { container: repo.CONTAINER, id: String(id), partitionKeys });
  return inTarget;
}

/**
 * Finish the move a push wrote, then return `after(row, { removed })`. An old copy that wins skips `after`: stale
 * for a newer push, `conflict` when staff took it over. A failed finish still runs `after`, then rethrows.
 */
async function finishWrite(repo, written, after) {
  const { saved } = written;
  if (!saved) return written;
  if (saved[markField(repo.PARTITION_FIELD)] == null || saved.sourceSystem === 'engage') {
    return after(saved, { removed: false });
  }
  let settled;
  try {
    settled = await finishMove(repo, saved);
  } catch (err) {
    await after(saved, { removed: false });
    throw err;
  }
  const { row, removed } = settled;
  if (partitionOf(repo, row) === partitionOf(repo, saved)) return after(row, { removed });

  const fields = { container: repo.CONTAINER, id: saved.id, from: partitionOf(repo, row), to: partitionOf(repo, saved) };
  if (ownedOutsideEagle(row)) {
    logger.warn('[Domain] old copy taken over during a move, this push removed, asking for a resend',
      { ...fields, sourceSystem: row.sourceSystem });
    return { status: 'conflict' };
  }
  logger.warn('[Domain] old copy holds a newer push, this push removed', fields);
  return { ignored: 'stale', existing: row };
}

module.exports = {
  PUSHED_AT_FIELD,
  isStalePush,
  stampPush,
  keepSeal,
  pushedRow,
  readSettled,
  finishMove,
  finishWrite,
  upsertWithRetry,
  closeUnderClosedParent,
  upsertKeepingDemiRows,
  underDeleteCeiling
};
