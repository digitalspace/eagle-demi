'use strict';

/**
 * Container `comments` (Eagle `Comment`), partitioned by `/periodId`. A scoped caller is confined on
 * `projectId`, never `periodId`, so that is what `canRead` and `visibilityFor` are given.
 */

const cosmos = require('../db/cosmos-nosql');
const commentPeriods = require('./comment-periods');
const { constrainToProject, DELETED_CEILING } = require('./documents');
const { canRead, sameAccess } = require('../helpers/access-sql');
const { DUPLICATE_ID } = require('../helpers/duplicate-id');
const { logger } = require('../utils/logger');
const {
  eq, inList, selectWhere, selectFor, countWhere, orderByFrom, readPage, upsertItem, readForWriteIn, fetchAll,
  readDemiRowByEagleId, listDemiSyncPending, RELEASABLE_PENDING
} = require('./_sql');
const { firstByIdAcross } = require('./_first-by-id');
const { cascadeAcl } = require('../helpers/acl-cascade');
const { cosmosKind } = require('../helpers/native-query');

const CONTAINER = 'comments';
const PARTITION_FIELD = 'periodId';
/** The project axis — see the header. Not the partition key. */
const SCOPE_FIELD = 'projectId';

const SORTABLE = ['dateAdded', 'commentId'];
/** Eagle's comment moderation states, as eagle-admin filters and counts them. */
const EAO_STATUSES = Object.freeze(['Pending', 'Published', 'Rejected', 'Deferred']);
const DEFAULT_ORDER = 'c.commentId ASC';

/** Point read. With the period it is single-partition; without, the predicate runs in the query. */
async function getById(access, id, periodId) {
  if (periodId) {
    const item = await cosmos.readItem(CONTAINER, String(id), String(periodId));
    if (!item) return null;
    return canRead(item, access, SCOPE_FIELD) ? item : null;
  }

  return firstByIdAcross(CONTAINER, access, SCOPE_FIELD, id);
}

/** The stored row, unfiltered: a mirror write asks whether it exists, not who may read it. */
async function readForWrite(id, periodId) {
  return readForWriteIn(CONTAINER, id, periodId, PARTITION_FIELD);
}

/** The DEMI row sync-out sent to Eagle under `eagleId`, unfiltered; mirror rows are stored under their Eagle id. */
const readForWriteByEagleId = (eagleId, periodId) => readDemiRowByEagleId(CONTAINER, eagleId, periodId);

/** The sync-out pending hook's list. */
const listSyncPending = () => listDemiSyncPending(CONTAINER);

/** DEMI comments naming document `id` that sync-out holds until the document is in Eagle. */
function listSyncPendingNaming(id) {
  return fetchAll(CONTAINER, {
    query: `SELECT c.id, c.projectId, c.sourceSystem, c.eagleId FROM c WHERE ${RELEASABLE_PENDING} ` +
      'AND ARRAY_CONTAINS(c.documents, @id)',
    parameters: [{ name: '@id', value: String(id) }]
  });
}

/** DEMI comments of one period that sync-out holds until the period is in Eagle. */
function listSyncPendingInPeriod(periodId) {
  const { clause, params } = eq(PARTITION_FIELD, String(periodId), '@periodId');
  return fetchAll(CONTAINER, {
    query: `SELECT c.id, c.projectId, c.sourceSystem, c.eagleId FROM c WHERE ${clause} AND ${RELEASABLE_PENDING}`,
    parameters: params
  }, { partitionKey: String(periodId) });
}

/** `eaoStatuses`: a list of EAO_STATUSES the caller validated; empty or absent narrows nothing. */
function criteriaFor(periodId, eaoStatuses) {
  const criteria = [eq(PARTITION_FIELD, String(periodId), '@periodId')];
  if (eaoStatuses && eaoStatuses.length) criteria.push(inList('eaoStatus', eaoStatuses, '@eaoStatus'));
  return criteria;
}

async function listByPeriod(periodId, access, { pageNum, pageSize, sortBy, eaoStatuses } = {}) {
  const spec = byPeriodSpec(periodId, access, orderByFrom(sortBy, SORTABLE, DEFAULT_ORDER), eaoStatuses);

  return readPage(CONTAINER, spec, { pageNum, pageSize, partitionKey: String(periodId) });
}

function byPeriodSpec(periodId, access, orderBy, eaoStatuses) {
  return selectWhere({
    access,
    partitionField: SCOPE_FIELD,
    criteria: criteriaFor(periodId, eaoStatuses),
    select: selectFor(CONTAINER, access, SCOPE_FIELD),
    orderBy
  });
}

/** Every comment of one period, past `listByPeriod`'s MAX_PAGE_SIZE cap — for the reconcile and the export. */
async function listEveryByPeriod(periodId, access) {
  return fetchAll(CONTAINER, byPeriodSpec(periodId, access), { partitionKey: String(periodId) });
}

/**
 * The same predicate as the read. eagle-public renders this number as "N comments", so a count
 * built from a different filter would advertise the size of a set the caller cannot open.
 */
async function countByPeriod(periodId, access, { eaoStatuses } = {}) {
  const spec = countWhere({ access, partitionField: SCOPE_FIELD, criteria: criteriaFor(periodId, eaoStatuses) });
  const { items } = await cosmos.query(CONTAINER, spec, { partitionKey: String(periodId) });
  return items[0] || 0;
}

const nativeBase = cosmosKind({
  container: CONTAINER, entity: CONTAINER, partitionField: SCOPE_FIELD, defaultOrder: DEFAULT_ORDER
});

/** The first row matching `field = value` this caller may read, across every period. */
async function firstWhere(access, field, value) {
  // queryFirst drains the cross-partition iterator: a single fetched page can be empty while the row exists.
  return cosmos.queryFirst(CONTAINER, selectWhere({
    access,
    partitionField: SCOPE_FIELD,
    criteria: [eq(field, String(value), '@byField')],
    select: selectFor(CONTAINER, access, SCOPE_FIELD)
  }), {});
}

/** The repository `GET /comments` reads through (`helpers/native-query.js`). */
const nativeRepository = Object.freeze({
  list: nativeBase.list,
  count: nativeBase.count,
  getById: nativeBase.getById,
  getByEagleId: (access, eagleId) => firstWhere(access, 'eagleId', eagleId)
});

/** Whole-item write. A comment that changed period moves partition — see `upsertItem`. */
async function upsert(item, existing) {
  return upsertItem(CONTAINER, PARTITION_FIELD, item, existing);
}

/** Removes a row left in a stale partition by a comment that changed period. */
async function deleteById(id, periodId) {
  return cosmos.remove(CONTAINER, String(id), String(periodId));
}

/**
 * The ACL inputs of every comment in one period — see `commentPeriods.aclRowsForProject`. A row DEMI
 * created takes its own ACL from `sources.demi.read`, since `read` is already narrowed to the period.
 */
async function aclRowsForPeriod(access, periodId) {
  // Callers pass systemAccess on purpose: a sealed child is skipped, and a `read`-less one heals on
  // its own next push, which reads it unfiltered (`readForWrite`).
  const spec = selectWhere({
    access,
    partitionField: SCOPE_FIELD,
    criteria: criteriaFor(periodId),
    select: 'c.id, c._etag, c.read, c.sourceSystem, c.sources.eagle.read AS eagleRead, c.sources.demi.read AS demiRead'
  });
  const { items } = await cosmos.query(CONTAINER, spec, { partitionKey: String(periodId) });
  return items.map(({ sourceSystem, demiRead, eagleRead, ...row }) =>
    ({ ...row, eagleRead: sourceSystem === 'demi' ? demiRead : eagleRead }));
}

/** The stored period, `[null]` when gone, or every copy of it when none is marked current. */
async function storedPeriods(periodId) {
  try {
    return [await commentPeriods.readForWrite(periodId)];
  } catch (err) {
    if (err.code !== DUPLICATE_ID) throw err;
    const { clause, params } = eq('id', String(periodId), '@id');
    const copies = await fetchAll(commentPeriods.CONTAINER,
      { query: `SELECT c.read, c.projectId FROM c WHERE ${clause}`, parameters: params });
    return copies.length ? copies : [null];
  }
}

/** `read` narrowed to what every stored copy of the period allows; one gone or sealed allows staff. */
async function underStoredPeriod(access, periodId, read) {
  return (await storedPeriods(periodId)).reduce((cap, row) =>
    constrainToProject(cap, canRead(row, access, SCOPE_FIELD) ? row.read : DELETED_CEILING), read);
}

/**
 * Re-derive every comment's ACL from its own and its period's, which is already narrowed to the project. No etag
 * shows a period that closed since `read` was worked out, so it is read after the patch; that only narrows.
 */
async function setAclForPeriod(access, periodId, read) {
  const cascadeUnder = parentRead => cascadeAcl(CONTAINER, periodId, () => aclRowsForPeriod(access, periodId), parentRead);
  const first = await cascadeUnder(read);
  if (first.rows.length === 0) return first;
  try {
    const narrowed = await underStoredPeriod(access, periodId, read);
    if (sameAccess(narrowed, read)) return first;
    logger.warn('[comments] period is narrower than the read its comments got, narrowing them', { periodId });
    // One more only: whoever closes the period after this read runs its own cascade.
    return await cascadeUnder(narrowed);
  } catch (err) {
    logger.error('[comments] period not checked after its comment cascade', { periodId, error: err.message, stack: err.stack });
    return { ...first, succeeded: 0, failed: first.rows.length, failedIds: first.rows.map(row => row.id) };
  }
}

module.exports = {
  CONTAINER,
  PARTITION_FIELD,
  SCOPE_FIELD,
  SORTABLE,
  EAO_STATUSES,
  getById,
  readForWrite,
  readForWriteByEagleId,
  listSyncPending,
  listSyncPendingNaming,
  listSyncPendingInPeriod,
  listByPeriod,
  listEveryByPeriod,
  countByPeriod,
  nativeRepository,
  aclRowsForPeriod,
  setAclForPeriod,
  upsert,
  deleteById
};
