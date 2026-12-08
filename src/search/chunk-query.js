'use strict';

/**
 * Parent-field facet columns and the parent-document gate, shared by compat DocumentChunk search
 * and native passages. See wiki Search-Query-Construction#chunk-filters-answer-on-the-chunks-own-copy.
 */

const aiSearch = require('./ai-search');
const chunksRepo = require('../repositories/chunks');
const documentsRepo = require('../repositories/documents');
const projectsRepo = require('../repositories/projects');
const { redactForAccess, redactAllForAccess } = require('../vis/redact');
const { inClause } = require('../helpers/access-odata');
const { isPrivileged } = require('../helpers/access-sql');
const { logger } = require('../utils/logger');

// What clears each: the backfill finishing, the service answering, the index definition applied.
const FACET_REASONS = Object.freeze([
  ['unstampedScope', 'chunk-parent-fields-unstamped'],
  ['unknownScope', 'chunk-parent-fields-unknown'],
  ['missingColumn', 'chunk-parent-fields-missing']
]);

/** The wire reasons for the flags `liveFacetColumns` set, in a fixed order. */
function facetReasons(live) {
  return FACET_REASONS.filter(([flag]) => live[flag]).map(([, reason]) => reason);
}

/**
 * Which asked chunk columns the live index cannot answer for this scope. A column must be carried
 * AND stamped on every visible row: an unstamped one answers 0 rows under a 200, not an error.
 *
 * @param {string[]} columns        chunk index columns the request filters on
 * @param {{filter: ?string}} acl   the caller's clause, as the chunk query itself receives it
 * @param {string[]} projectIds     DEMI project ids from the request, empty for a corpus-wide read
 * @returns {Promise<{unavailable: string[], unstampedScope: boolean, unknownScope: boolean, missingColumn: boolean}>}
 */
async function liveFacetColumns(columns, acl, projectIds) {
  if (!columns.length) {
    return { unavailable: [], unstampedScope: false, unknownScope: false, missingColumn: false };
  }

  // THE FOUR LIST REFS ONLY: `projectId` is stamped beside them but no facet filters on it, and a
  // fifth probe is a fifth request per cold cache over a column nobody asked about.
  const status = await aiSearch.chunkParentFieldStatus(
    chunksRepo.CHUNK_PARENT_LIST_REFS, chunksRepo.CHUNK_PARENT_FIELDS_VERSION);
  // The probe resolves to a partial answer rather than throwing, so the shape is checked as well.
  const shape = (status && typeof status === 'object') ? status : {};
  const answerable = new Set(Array.isArray(shape.available) ? shape.available : []);
  const absent = new Set(Array.isArray(shape.missing) ? shape.missing : []);
  const carried = columns.filter(column => answerable.has(column));
  // UNDECIDED IS NOT ABSENT: only an unanswered question clears by itself, so only it earns the reason.
  const undecided = columns.some(column => !answerable.has(column) && !absent.has(column));
  // Settled, but a different reason: it clears when the index definition is applied, not by waiting.
  const missingColumn = columns.some(column => absent.has(column));
  if (!carried.length) {
    return { unavailable: columns, unstampedScope: false, unknownScope: undecided, missingColumn };
  }

  // The index-wide count is the FREE SUPERSET: nothing behind anywhere means nothing behind here.
  // Anything else is decided under this request's own predicate.
  const stale = shape.unstamped === 0 ? 0 : await staleChunksInScope(acl, projectIds);
  if (stale !== 0) {
    // Withheld WHOLE, carried columns included: one unstamped column answering 0 poisons the whole
    // conjunction. A `null` count withholds too, but is reported as the unknown it is.
    return {
      unavailable: columns,
      unstampedScope: stale > 0,
      unknownScope: stale === null || undecided,
      missingColumn
    };
  }

  // ONLY WHAT THE PROBE PROVED FILTERABLE IS SENT: a clause the index cannot answer 502s the whole
  // request, while a withheld one costs one filter that the caller may still recover elsewhere.
  return {
    unavailable: columns.filter(column => !carried.includes(column)),
    unstampedScope: false,
    unknownScope: undecided,
    missingColumn
  };
}

// Bounded because the key carries project ids; oldest-first eviction, a hit is re-inserted.
const STALE_SCOPE_CACHE_MAX = 32;
const staleScopeCounts = new Map();

/**
 * Stale-stamp chunks under the caller's own scope, never their keywords; `null` when unanswered.
 * Cached per scope because Deep Search fires per keystroke. See wiki Search-Query-Construction.
 *
 * @param {{filter: ?string}} acl  the caller's clause, as the chunk query itself received it
 * @param {string[]} projectIds    DEMI project ids from the request, empty for a corpus-wide read
 */
async function staleChunksInScope(acl, projectIds) {
  const now = Date.now();
  // The ACL CLAUSE ITSELF is the access half of the key, not a role list: it is exactly what makes
  // two callers see the same rows, so two callers it renders identically may share one count.
  const key = `${acl.filter || '*'}\n${projectIds.join(',')}`;
  const hit = staleScopeCounts.get(key);
  if (hit && now - hit.at < hit.ttl) {
    // Re-inserted so a HIT moves the key to the end too: eviction reads insertion order.
    staleScopeCounts.delete(key);
    staleScopeCounts.set(key, hit);
    return hit.promise;
  }

  const entry = { at: now, ttl: aiSearch.LIVE_SCHEMA_TTL_MS, promise: null };
  // The PROMISE is cached rather than its value, so a burst hitting a cold cache issues one probe.
  entry.promise = aiSearch.staleChunkCount({
    version: chunksRepo.CHUNK_PARENT_FIELDS_VERSION,
    aclFilter: acl.filter || null,
    projectIds
  })
    .then((count) => {
      // `null` is "cannot say", not a fact about the backfill, so it is held for the short TTL.
      if (count === null) entry.ttl = aiSearch.UNKNOWN_STATUS_TTL_MS;
      return count;
    })
    .catch((err) => {
      // The page is unaffected: this is the count behind an advisory mark, and a question that was
      // not answered leaves the page unmarked exactly as `unstamped: null` does.
      logger.warn(`[search] could not count unstamped chunks for this scope: ${err.message}`);
      entry.ttl = aiSearch.UNKNOWN_STATUS_TTL_MS;
      return null;
    });

  staleScopeCounts.delete(key);
  staleScopeCounts.set(key, entry);
  if (staleScopeCounts.size > STALE_SCOPE_CACHE_MAX) {
    staleScopeCounts.delete(staleScopeCounts.keys().next().value);
  }
  return entry.promise;
}

// Test seam: the cache outlives a test file, so probe counts would depend on test order.
const resetStaleChunkScopeCache = () => staleScopeCounts.clear();

/**
 * The access gate: a chunk is visible only if its parent document is, read under the caller's
 * access, never systemAccess(). `listByIds` is unbounded, so a miss means denied, not truncated.
 *
 * @param {object} access    the caller's resolved access
 * @param {object[]} items   one page of chunk hits, each with `documentId` and `projectId`
 * @param {number} count     the index-wide passage total for the query
 * @returns {Promise<{visible: object[], docById: Map, projById: Map, count: number}>}
 */
async function gateChunksByParent(access, items, count) {
  const projectIds = items.map(c => c.projectId);
  const [parentDocs, parentProjects] = await Promise.all([
    documentsRepo.listByIds(access, items.map(c => c.documentId), projectIds),
    projectsRepo.listByIds(access, projectIds)
  ]);
  const docById = new Map(redactAllForAccess('documents', parentDocs, access)
    .map(d => [String(d.id), d]));
  // Keyed on the stored id, so a project that dials its `id` keeps its label.
  const projById = new Map(parentProjects.map(p => [String(p.id), redactForAccess('projects', p, access)]));

  const visible = items.filter(chunk => docById.has(String(chunk.documentId)));
  const withheld = items.length - visible.length;
  if (withheld > 0) {
    logger.warn('[search] withheld chunks whose parent document is not visible', {
      withheld, returned: visible.length
    });
  }
  return {
    visible,
    docById,
    projById,
    count: withheld > 0 ? Math.max(count - withheld, visible.length) : count
  };
}

/** The chunk clauses for facet columns `checkParents` answers; `checks` holds `[column, values]` pairs. */
function parentCheckClauses(live, checks) {
  // Only the backlog blocks these columns, and a never-stamped chunk carries null in all of them, so
  // the clause keeps every chunk the row check may admit. A column the index lacks fails the request.
  if (!live.unstampedScope || live.missingColumn || live.unknownScope) return [];
  return checks.map(([column, values]) => `${inClause(column, values)} or ${column} eq null`);
}

/** Keeps a gated chunk only if its parent, as this caller may read it, holds an asked value of each checked column. */
function checkParents(gated, checks) {
  if (!checks.length) return gated;
  const visible = gated.visible.filter((chunk) => {
    const parent = gated.docById.get(String(chunk.documentId));
    return checks.every(([column, values]) => parent[column] != null && values.includes(String(parent[column])));
  });
  // An upper bound, as the gate's own count is for withheld parents.
  const removed = gated.visible.length - visible.length;
  return { ...gated, visible, count: Math.max(gated.count - removed, visible.length) };
}

/** One window of chunk hits after both checks. `readable` counts the rows the access gate left, before the facet checks. */
async function readWindow(access, query, checks) {
  const { items, count, meta } = await aiSearch.searchChunks(query);
  if (!items.length) return { visible: [], docById: new Map(), projById: new Map(), count, meta, readable: 0 };
  const gated = await gateChunksByParent(access, items, count);
  return { ...checkParents(gated, checks), meta, readable: gated.visible.length };
}

/**
 * The chunk search both routes answer from. An unprivileged page with no readable row never answers
 * the raw index total, which counts hits the caller may not read: it answers the first page's total.
 *
 * @param {object} access    the caller's resolved access
 * @param {object} query     `searchChunks` options
 * @param {Array} checks     `[column, values]` pairs for `checkParents`
 * @returns {Promise<{visible: object[], docById: Map, projById: Map, count: number, meta: ?object}>}
 */
async function searchVisibleChunks(access, query, checks) {
  const page = await readWindow(access, query, checks);
  if (page.readable > 0 || isPrivileged(access.roles || [])) return page;
  const first = query.skip > 0 ? await readWindow(access, { ...query, skip: 0 }, checks) : page;
  return { ...page, count: first.readable > 0 ? first.count : 0 };
}

module.exports = {
  liveFacetColumns,
  facetReasons,
  resetStaleChunkScopeCache,
  gateChunksByParent,
  parentCheckClauses,
  searchVisibleChunks
};
