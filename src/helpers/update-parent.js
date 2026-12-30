'use strict';

/**
 * The parent an Update hangs off, a project or a `ProjectNotification`, and the ceiling it puts on
 * the Update's `read[]`. One rule for the push, the announce and the project cascade.
 */

const projects = require('../repositories/projects');
const notifications = require('../repositories/notifications');
const { groupByEagleId } = require('../repositories/project-links');
const { redactForAccess } = require('../vis/redact');
const { pickParent } = require('./parent-admit');
const { levelOfRead, capRead, isDemiSeal, noLadderToken } = require('./access-sql');
const { eagleBaseAcl } = require('../seed/transform');

/** True for an id of Eagle's shape, which no DEMI project id has. */
const isEagleShaped = id => projects.EAGLE_OBJECT_ID.test(String(id));

// The parent `updates.projectId` names, `{id, read, kind, name, doc}` or null: a notification, else a project by Eagle
// id, else by DEMI id. Read unfiltered: a private or sealed parent must still cap its Update.
async function readParent(parentId, { sentNotifications = false } = {}) {
  if (!parentId) return null;
  const [byEagleId, notificationRow] = await Promise.all([
    projects.readByEagleId(parentId),
    notifications.readForWrite(String(parentId))
  ]);
  // For a read gate only: a push would store a cap that nothing widens again, and announce would email subscribers.
  const bySentId = sentNotifications && !notificationRow;
  const notification = bySentId ? await notifications.readForWriteByEagleId(parentId) : notificationRow;
  const byDemiId = !byEagleId && !notification && !isEagleShaped(parentId);
  const project = byDemiId ? await projects.readForWrite(parentId) : byEagleId;
  const parent = pickParent(project, notification);
  if (!parent) return null;
  const doc = parent.kind === 'notification' ? notification : project;
  return { ...parent, name: doc.name || null, doc };
}

/**
 * The projects `parentIds` name, by Eagle id or DEMI id, as this caller may see them, redacted and keyed by the id
 * given. One it cannot read, or whose Eagle id is hidden from it when named by that id, is absent.
 */
async function projectsNamed(access, parentIds) {
  const demiIds = parentIds.filter(id => !isEagleShaped(id));
  const [byEagleId, byDemiId] = await Promise.all([
    parentIds.length ? projects.listByEagleIds(access, parentIds) : [],
    demiIds.length ? projects.listRowsByIds(access, demiIds) : []
  ]);
  const named = new Map(byDemiId.map(row => [String(row.id), redactForAccess('projects', row, access)]));
  for (const [eagleId, rows] of groupByEagleId(byEagleId)) {
    const project = redactForAccess('projects', projects.pickByEagleId(rows, eagleId), access);
    if (project.eagleId !== undefined) named.set(eagleId, project);
  }
  return named;
}

/**
 * `parentIds` plus the other id of each project they name. A project the caller cannot read adds nothing, nor does one
 * whose Eagle id is a notification's: the notification owns the Updates under that id.
 */
async function withOtherIds(access, parentIds) {
  const named = [...(await projectsNamed(access, parentIds)).values()];
  const others = await Promise.all(named.map(async ({ id, eagleId }) => {
    if (!eagleId || await notifications.readForWrite(String(eagleId))) return [];
    return [id, eagleId].filter(Boolean).map(String);
  }));
  return [...new Set([...parentIds, ...others.flat()])];
}

/**
 * An Update's own `read[]` from Eagle's through `eagleBaseAcl`: minus compliance. An empty read
 * stays `[]` and a non-list is `[]`: neither is widened.
 */
function ownRead(eagleRead) {
  if (!Array.isArray(eagleRead) || eagleRead.length === 0) return [];
  return eagleBaseAcl(eagleRead);
}

/**
 * A parent an Eagle push sealed caps at its Eagle read minus compliance, the read its next push
 * lands; a DEMI seal, or a parent passed without its row, caps as stored.
 */
function ceilingRead(parent) {
  const { doc } = parent;
  if (!doc || levelOfRead(parent.read) !== 0 || isDemiSeal(doc)) return parent.read;
  return eagleBaseAcl(doc.sources && doc.sources.eagle && doc.sources.eagle.read);
}

/**
 * Capped where the ceiling sits lower or either side has no ladder token (levels cannot compare
 * those); otherwise kept verbatim. `[]` is capped only by a lower ceiling.
 */
const capIfLower = (own, ceiling) => {
  const byRoles = own.length > 0 && (noLadderToken(own) || (noLadderToken(ceiling) && ceiling.length > 0));
  return byRoles || levelOfRead(ceiling) < levelOfRead(own) ? capRead(own, ceiling) : own;
};

/** `['sysadmin','inspector']` under a `['sysadmin']` parent stores `['sysadmin']`. `[]` stays `[]`. */
function readUnder(eagleRead, parent) {
  const own = ownRead(eagleRead);
  return parent ? capIfLower(own, ceilingRead(parent)) : own;
}

/** Eagle sent no `read` at all: absent or null. `[]` is a read, and so is any non-list. */
function hasNoRead(doc) {
  return doc.read === undefined || doc.read === null;
}

const ARCHIVED = 'archived';

/**
 * `archived` never inherits: Eagle hides it from staff. A row with no status inherits only when
 * `active: true` and `read` is absent; Eagle's `$redact` pruned `read: []`, so that stays `[]`.
 */
function inheritsParentRead(doc) {
  if (!doc) return false;
  if (doc.status === undefined || doc.status === null) return hasNoRead(doc) && doc.active === true;
  const emptyRead = hasNoRead(doc) || (Array.isArray(doc.read) && doc.read.length === 0);
  return emptyRead && doc.status !== ARCHIVED;
}

/**
 * A row `inheritsParentRead` admits takes the parent's ceiling as is; every other row is `readUnder`.
 * @param {{read?: *, status?: *, active?: *}} doc  the Eagle record, or its `sources.eagle` copy
 */
function updateRead(doc, parent) {
  if (parent && inheritsParentRead(doc)) return ceilingRead(parent);
  return readUnder(doc && doc.read, parent);
}

/** The bar for emailing an Update: its parent, if it has one, is readable by anyone. */
function isPublicParent(parent) {
  return Boolean(parent) && Array.isArray(parent.read) && parent.read.includes('public');
}

module.exports = { readParent, projectsNamed, withOtherIds, ownRead, readUnder, hasNoRead, inheritsParentRead, updateRead, isPublicParent };
