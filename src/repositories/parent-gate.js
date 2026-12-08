'use strict';

/**
 * A row under a parent this caller cannot read is hidden whatever its own `read[]`, as eagle-api's
 * `parentReadMatch` does. Documents gate on notifications only, and a credential grant still opens them.
 */

const cosmos = require('../db/cosmos-nosql');
const { canRead, credentialArmClause, isPrivileged } = require('../helpers/access-sql');
const { credentialGrants, inClause } = require('../helpers/access-odata');
const notifications = require('./notifications');
const { logger } = require('../utils/logger');

/**
 * Eagle ids of parents this caller cannot read. Per access object, so a page and its count share it.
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

/** Ids of notifications this caller cannot read: the document half of the gate. */
function hiddenNotificationIds(access) {
  if (!access) return Promise.resolve([]);
  // `canRead` lets a privileged caller read every unsealed notification, so no read is needed.
  if (isPrivileged(access.roles || [])) return Promise.resolve([]);
  return hiddenSets(access).then(sets => sets.notifications);
}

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
      query: 'SELECT c.id, c.eagleId, c.read FROM c WHERE IS_DEFINED(c.eagleId) AND NOT IS_NULL(c.eagleId)',
      parameters: []
    }, {}),
    cosmos.query(notifications.CONTAINER, { query: 'SELECT c.id, c.read FROM c', parameters: [] }, {})
  ]);
  logger.debug('[updates] parent rows read', {
    projects: projectResult.items.length,
    notifications: notificationResult.items.length,
    requestCharge: (projectResult.requestCharge || 0) + (notificationResult.requestCharge || 0)
  });
  return { projectRows: projectResult.items, notificationRows: notificationResult.items };
}

async function loadHiddenParents(access) {
  const projects = require('./projects');
  const { projectRows, notificationRows } = await cachedParentRows();

  // `canRead` is the JS twin of the SQL predicate, applied under the caller's own, untranslated, access.
  const notificationIds = new Set(notificationRows.map(n => String(n.id)));
  const hiddenNotifications = notificationRows
    .filter(n => !canRead(n, access, notifications.SCOPE_FIELD)).map(n => String(n.id));
  const hidden = new Set(hiddenNotifications);
  // Hidden only when no row carrying the id is readable, as the label lookup answers. A notification
  // wins an id a Track project also carries (`parent-admit:pickParent`).
  const readable = new Set(projectRows.filter(p => canRead(p, access, projects.PARTITION_FIELD))
    .map(p => String(p.eagleId)));
  for (const p of projectRows) {
    const id = String(p.eagleId);
    if (!readable.has(id) && !notificationIds.has(id)) hidden.add(id);
  }
  if (hidden.size) {
    logger.debug('[updates] parent gate', { hiddenParents: hidden.size, hiddenNotifications: hiddenNotifications.length });
  }
  return { parents: [...hidden], notifications: hiddenNotifications };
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

module.exports = {
  hiddenParentIds,
  hiddenNotificationIds,
  notificationCriteria,
  notificationFilter,
  forgetParents
};
