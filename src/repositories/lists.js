'use strict';

// `List` and `Organization` rows, partitioned by `/kind`, get role ACL and no project scope.
// `PhaseCatalog` and `WorksCatalog` items here carry no `read[]`, so no caller-facing read returns them.

const cosmos = require('../db/cosmos-nosql');
const { canRead } = require('../helpers/access-sql');
const {
  eq, inList, selectWhere, selectFor, countWhere, orderByFrom, orderDials, readPage, upsertItem, fetchAll,
  oneRowOf, EAGLE_SYNC_PENDING
} = require('./_sql');
const { firstByIdAcross } = require('./_first-by-id');
const { dialAllows } = require('../helpers/dial');
const { levelOf } = require('../vis/level');

const CONTAINER = 'lists';
const PARTITION_FIELD = 'kind';
/** Null is load-bearing, not a placeholder — see the header. */
const SCOPE_FIELD = null;

const KINDS = Object.freeze({
  LIST: 'List', ORGANIZATION: 'Organization', PHASE_CATALOG: 'PhaseCatalog', WORKS_CATALOG: 'WorksCatalog'
});

// Per kind: an ORDER BY on a field a kind's rows lack drops every row. Each key must be an
// included path in the `lists` indexing policy (azure/modules/cosmos-nosql.bicep).
const SORTABLE = Object.freeze({
  [KINDS.LIST]: ['name', 'type', 'listOrder'],
  [KINDS.ORGANIZATION]: ['name', 'companyType']
});
const DEFAULT_ORDER = 'c.name ASC';

/** Filter keys a caller may narrow a kind by, and the field each lands on. */
const FILTERS = Object.freeze({ type: 'type', companyType: 'companyType', legislation: 'legislation' });

async function getById(access, id, kind) {
  if (kind) {
    const item = await cosmos.readItem(CONTAINER, String(id), String(kind));
    if (!item) return null;
    return canRead(item, access, SCOPE_FIELD) ? item : null;
  }

  return firstByIdAcross(CONTAINER, access, SCOPE_FIELD, id);
}

/** The stored row, unfiltered: a mirror write asks whether it exists, not who may read it. */
async function readForWrite(id, kind) {
  return cosmos.readItem(CONTAINER, String(id), String(kind));
}

const catalogItemId = (year) => `phase-catalog-${year}`;

/** One Act's phase catalog item, or null; server-side only, so no access check. */
async function readCatalog(year) {
  return cosmos.readItem(CONTAINER, catalogItemId(year), KINDS.PHASE_CATALOG);
}

const WORKS_CATALOG_ID = 'works-catalog';

/** The works catalog item, or null; server-side only, so no access check. */
async function readWorksCatalog() {
  return cosmos.readItem(CONTAINER, WORKS_CATALOG_ID, KINDS.WORKS_CATALOG);
}

/**
 * Rows of one kind whose `eagleId` field names the id, including one stored under it;
 * callers read by id first.
 */
async function readForWriteByEagleId(eagleId, kind) {
  const criteria = [eq(PARTITION_FIELD, String(kind), '@kind'), eq('eagleId', String(eagleId), '@eagleId')];
  const { items } = await cosmos.query(CONTAINER, {
    query: `SELECT * FROM c WHERE ${criteria.map(c => c.clause).join(' AND ')}`,
    parameters: criteria.flatMap(c => c.params)
  }, { partitionKey: String(kind) });
  return oneRowOf(CONTAINER, eagleId, items);
}

/** DEMI-created rows of one kind holding a version not yet sent to Eagle: the sync-out pending hook's list. */
async function listSyncPending(kind) {
  const { clause, params } = eq(PARTITION_FIELD, String(kind), '@kind');
  return fetchAll(CONTAINER, {
    query: `SELECT * FROM c WHERE ${clause} AND c.sourceSystem = 'demi' AND ${EAGLE_SYNC_PENDING}`, parameters: params
  }, { partitionKey: String(kind) });
}

/**
 * Name and id for a bounded set of rows of one kind, in one query — the label a foreign row refers
 * to, like `notifications.proponent`, which stores an Organization id and renders as its name.
 */
async function listByIds(access, ids, kind) {
  return selectByIds(access, ids, kind, 'c.id, c.name, c.vis');
}

/** Id, name and province of each organization in `ids`: the label a project pin renders. */
async function listOrganizationLabels(access, ids) {
  return selectByIds(access, ids, KINDS.ORGANIZATION, 'c.id, c.name, c.province, c.vis');
}

async function selectByIds(access, ids, kind, select) {
  const unique = Array.from(new Set((ids || []).map(String)));
  if (unique.length === 0) return [];

  const spec = selectWhere({
    access,
    partitionField: SCOPE_FIELD,
    criteria: [eq(PARTITION_FIELD, String(kind), '@kind'), inList('id', unique, '@lid')],
    select
  });

  const { items } = await cosmos.query(CONTAINER, spec, { partitionKey: String(kind) });
  return items;
}

/** The kind and the caller's filters; a row whose own dial hides a filtered field never matches. */
function criteriaFor(kind, access, opts) {
  const criteria = [eq(PARTITION_FIELD, String(kind), '@kind')];
  for (const [key, field] of Object.entries(FILTERS)) {
    // Presence, not truthiness: '' is a real stored value on every Organization that has no
    // companyType, and a falsy test would widen "the unclassified ones" to "all of them".
    if (opts[key] !== undefined && opts[key] !== null) {
      criteria.push(eq(field, String(opts[key]), `@${key}`), { clause: dialAllows(field, levelOf(access)), params: [] });
    }
  }
  return criteria;
}

const orderFor = (kind, sortBy) => orderByFrom(sortBy, SORTABLE[kind] || [], DEFAULT_ORDER);

/**
 * Every row of one kind this caller may see.
 *
 * @param {string} kind  one of KINDS
 * @param {object} [opts]  filter keys from FILTERS, plus `pageNum` / `pageSize` / `sortBy`
 */
async function listByKind(kind, access, opts = {}) {
  const orderBy = orderFor(kind, opts.sortBy);
  const spec = byKindSpec(access, [...criteriaFor(kind, access, opts), ...orderDials(access, orderBy)], orderBy);

  return readPage(CONTAINER, spec,
    { pageNum: opts.pageNum, pageSize: opts.pageSize, partitionKey: String(kind) });
}

function byKindSpec(access, criteria, orderBy) {
  return selectWhere({
    access,
    partitionField: SCOPE_FIELD,
    criteria,
    select: selectFor(CONTAINER, access, PARTITION_FIELD),
    orderBy
  });
}

/** Every row of one kind, past `listByKind`'s MAX_PAGE_SIZE cap — for the reconcile only. */
async function listEveryOfKind(kind, access) {
  return fetchAll(CONTAINER, byKindSpec(access, criteriaFor(kind, access, {})), { partitionKey: String(kind) });
}

/** `opts` as `listByKind` takes them, `sortBy` too: the order decides which rows the list leaves out. */
async function countByKind(kind, access, opts = {}) {
  const criteria = [...criteriaFor(kind, access, opts), ...orderDials(access, orderFor(kind, opts.sortBy))];
  const spec = countWhere({ access, partitionField: SCOPE_FIELD, criteria });
  const { items } = await cosmos.query(CONTAINER, spec, { partitionKey: String(kind) });
  return items[0] || 0;
}

/**
 * The native list contract's repository for one kind (`cosmosKind` in helpers/native-query.js),
 * pinned to its partition, so `/lists/:id` cannot answer an Organization row or the reverse.
 */
function nativeKind(kind) {
  // `criteria` holds the dial of a sort the caller named; the default order needs its own.
  const pinned = (access, criteria, sorted) =>
    [eq(PARTITION_FIELD, String(kind), '@kind'), ...criteria, ...(sorted ? [] : orderDials(access, DEFAULT_ORDER))];
  const partition = { partitionKey: String(kind) };
  return {
    async list(access, { criteria, orderBy, pageNum, pageSize }) {
      return readPage(CONTAINER, byKindSpec(access, pinned(access, criteria, orderBy), orderBy || DEFAULT_ORDER),
        { pageNum, pageSize, ...partition });
    },
    async count(access, { criteria, parsed }) {
      const spec = countWhere({ access, partitionField: SCOPE_FIELD, criteria: pinned(access, criteria, parsed && parsed.sort) });
      const { items } = await cosmos.query(CONTAINER, spec, partition);
      return items[0] || 0;
    },
    getById: (access, id) => getById(access, id, kind)
  };
}

/**
 * Whole-item write. Takes `kind: 'List'` rows from the backfill as well as the `kind:
 * 'Organization'` rows the Eagle mirror pushes — `List` has no eagle-api write path.
 */
async function upsert(item, existing) {
  return upsertItem(CONTAINER, PARTITION_FIELD, item, existing);
}

/** Removes one row under the revision it was read at (`etag`); false when it was already gone. */
async function deleteById(id, kind, etag) {
  return cosmos.remove(CONTAINER, String(id), String(kind), { etag });
}

module.exports = {
  CONTAINER,
  PARTITION_FIELD,
  SCOPE_FIELD,
  KINDS,
  FILTERS,
  SORTABLE,
  getById,
  readForWrite,
  readForWriteByEagleId,
  catalogItemId,
  readCatalog,
  WORKS_CATALOG_ID,
  readWorksCatalog,
  listByIds,
  listOrganizationLabels,
  listByKind,
  listEveryOfKind,
  countByKind,
  nativeKind,
  listSyncPending,
  upsert,
  deleteById
};
