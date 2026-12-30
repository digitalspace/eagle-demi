'use strict';

/**
 * A row under a parent this caller cannot read is hidden whatever its own `read[]`, as eagle-api's
 * `parentReadMatch` does. Documents gate on notifications only, chunks on projects too, and a credential
 * grant still opens both.
 */

const cosmos = require('../db/cosmos-nosql');
const { canRead, credentialArmClause, isPrivileged, LEVEL_TOKENS } = require('../helpers/access-sql');
const { credentialGrants, inClause, quote } = require('../helpers/access-odata');
const notifications = require('./notifications');
const { logger } = require('../utils/logger');

/**
 * Ids of parents this caller cannot read. Per access object, so a page and its count share it.
 */
const hiddenParentsByAccess = new WeakMap();

function hiddenSets(access) {
  if (!hiddenParentsByAccess.has(access)) hiddenParentsByAccess.set(access, loadHiddenParents(access));
  return hiddenParentsByAccess.get(access);
}

function hiddenParentIds(access) {
  if (!access) return Promise.resolve([]);
  return hiddenSets(access).then(sets => sets.parents);
}

/** One of the hidden sets, empty for a privileged caller: `canRead` opens every unsealed parent to it, so no read is needed. */
function hiddenUnlessPrivileged(access, set) {
  if (!access || isPrivileged(access.roles || [])) return Promise.resolve([]);
  return hiddenSets(access).then(sets => sets[set]);
}

/** DEMI ids of projects this caller cannot read, empty for a privileged caller. */
const hiddenProjectIdsFor = access => hiddenUnlessPrivileged(access, 'projects');

/** Row and Eagle ids of notifications this caller cannot read: the document half of the gate. */
const hiddenNotificationIds = access => hiddenUnlessPrivileged(access, 'notifications');

/**
 * Parent rows cached per process, not each caller's hidden set, so no access field can be missed in
 * a cache key. A local write calls `forgetParents`; another instance's write shows within the TTL.
 */
const PARENT_ROWS_TTL_MS = 60 * 1000;
let parentRows = null;

function forgetParents() {
  parentRows = null;
}

function cachedParentRows(now = Date.now()) {
  if (parentRows && now - parentRows.at < PARENT_ROWS_TTL_MS) return parentRows.rows;
  const entry = { at: now, rows: fetchParentRows() };
  // A failed read is not cached: the next request tries again.
  entry.rows.catch(() => { if (parentRows === entry) parentRows = null; });
  parentRows = entry;
  return entry.rows;
}

async function fetchParentRows() {
  // Required here, not at the top: `./projects` loads a chain that leads back to `./documents`.
  const projects = require('./projects');
  // Unfiltered: every parent must be seen to know which a caller may not read.
  const [projectResult, notificationResult] = await Promise.all([
    cosmos.query(projects.CONTAINER, {
      query: 'SELECT c.id, c.eagleId, c.read FROM c',
      parameters: []
    }, {}),
    cosmos.query(notifications.CONTAINER, { query: 'SELECT c.id, c.eagleId, c.read FROM c', parameters: [] }, {})
  ]);
  logger.debug('[updates] parent rows read', {
    projects: projectResult.items.length,
    notifications: notificationResult.items.length,
    requestCharge: (projectResult.requestCharge || 0) + (notificationResult.requestCharge || 0)
  });
  return { projectRows: projectResult.items, notificationRows: notificationResult.items };
}

/** Every id a child may be filed under: an Eagle push names a DEMI-created notification by its Eagle id. */
const idsOf = notification => [notification.id, notification.eagleId].filter(id => id != null).map(String);

/** A row's own id always hides; its Eagle id does not when a notification the caller reads carries it too. */
function hiddenNotificationIdsOf(rows, access) {
  const readable = new Set(rows.filter(n => canRead(n, access, notifications.SCOPE_FIELD)));
  const shown = new Set([...readable].flatMap(idsOf));
  const hidden = rows.filter(n => !readable.has(n));
  return [...new Set(hidden.flatMap(n => idsOf(n).filter(id => id === String(n.id) || !shown.has(id))))];
}

async function loadHiddenParents(access) {
  const projects = require('./projects');
  const { projectRows, notificationRows } = await cachedParentRows();

  // `canRead` is the JS twin of the SQL predicate, applied under the caller's own, untranslated, access.
  const notificationIds = new Set(notificationRows.flatMap(idsOf));
  const hiddenNotifications = hiddenNotificationIdsOf(notificationRows, access);
  const hidden = new Set(hiddenNotifications);
  // Hidden only when no row carrying the id is readable, as the label lookup answers. A notification
  // wins an id a Track project also carries (`parent-admit:pickParent`).
  const readableRows = new Set(projectRows.filter(p => canRead(p, access, projects.PARTITION_FIELD)));
  const readable = new Set([...readableRows].map(p => String(p.eagleId)));
  for (const p of projectRows) {
    if (p.eagleId == null) continue;
    const id = String(p.eagleId);
    if (!readable.has(id) && !notificationIds.has(id)) hidden.add(id);
  }
  // DEMI ids, which documents and chunks hold as `projectId`. An Update holds one when its project had no Eagle id.
  const hiddenProjects = projectRows.filter(p => !readableRows.has(p)).map(p => String(p.id));
  for (const id of hiddenProjects) hidden.add(id);
  if (hidden.size || hiddenProjects.length) {
    logger.debug('[updates] parent gate', {
      hiddenParents: hidden.size, hiddenNotifications: hiddenNotifications.length, hiddenProjects: hiddenProjects.length
    });
  }
  return { parents: [...hidden], notifications: hiddenNotifications, projects: hiddenProjects };
}

/**
 * The notification gate as a SQL criterion on a `projectId` row. One parameter for the hidden set,
 * whatever its size; no clause when nothing is hidden.
 */
async function notificationCriteria(access) {
  const hidden = await hiddenNotificationIds(access);
  if (hidden.length === 0) return [];
  const cred = credentialArmClause(access.credentials, { alias: 'c', prefix: '@gateCred', field: 'projectId' });
  return [{
    clause: '(NOT IS_DEFINED(c.projectId) OR IS_NULL(c.projectId) OR ' +
      `NOT ARRAY_CONTAINS(@hiddenNotifications, c.projectId)${cred.clause ? ` OR ${cred.clause}` : ''})`,
    params: [{ name: '@hiddenNotifications', value: hidden }, ...cred.params]
  }];
}

/**
 * The notification gate as an OData term, or null when nothing is hidden. `documentField` is `id` on
 * documents and `documentId` on chunks.
 */
async function notificationFilter(access, documentField) {
  const hidden = await hiddenNotificationIds(access);
  if (hidden.length === 0) return null;
  const terms = [`not ${inClause('projectId', hidden)}`, ...credentialGrants(access, 'projectId', documentField)];
  return `(${terms.join(' or ')})`;
}

/**
 * The hidden-project term for the chunks index, or null when nothing is hidden. A team member reads
 * team-level documents under a project row it cannot read, so those chunks stay in.
 */
async function chunkProjectFilter(access) {
  const hidden = await hiddenProjectIdsFor(access);
  if (hidden.length === 0) return null;
  const terms = [`not ${inClause('projectId', hidden)}`, ...credentialGrants(access, 'projectId', 'documentId')];
  // Never the whole project: a closed project's chunk can still carry its old public `read`.
  if (access.teams?.length) {
    terms.push(`(read/any(r: r eq ${quote(LEVEL_TOKENS[1])}) and ${inClause('projectId', access.teams)})`);
  }
  return `(${terms.join(' or ')})`;
}

module.exports = {
  hiddenParentIds,
  hiddenProjectIdsFor,
  hiddenNotificationIds,
  notificationCriteria,
  notificationFilter,
  chunkProjectFilter,
  forgetParents
};
