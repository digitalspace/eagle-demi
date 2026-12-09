'use strict';

/**
 * Access rules over Keycloak group representations (`users/{sub}/groups?briefRepresentation=false`),
 * and token client roles, as centre-api and EPIC.auth apply them. Pure: no I/O.
 */

const { APPS } = require('./catalog');
const { USER_TYPES, OTHER_IDIR } = require('./user-types');

const BY_GROUP = new Map(APPS.filter(app => app.group).map(app => [app.group, app]));
const BY_NAME = new Map(APPS.map(app => [app.name, app]));
const DST_ADMIN_PATH = BY_NAME.get('epic_centre').adminPath;
const CENTRE_CLIENT_ID = BY_NAME.get('epic_centre').clientId;

const attr = (group, key) => {
  const values = group.attributes && group.attributes[key];
  return Array.isArray(values) ? values[0] : undefined;
};
// Keycloak paths start with '/'; the catalog's admin paths are written without it, as EPIC.auth sends them.
const pathOf = group => String(group.path || '').replace(/^\//, '');
const heldPaths = groups => new Set(groups.map(pathOf));
const isHidden = group => attr(group, 'hide_in_centre') === 'true';

/** The `level` attribute as a number, or null when it is not whole digits (EPIC.auth get_level). */
function levelOf(group) {
  const level = attr(group, 'level');
  return typeof level === 'string' && /^\d+$/.test(level) ? Number(level) : null;
}

/**
 * Per app, the user's subgroup with the highest numeric level; a level on the app's own group never
 * counts, as in EPIC.centre. Hidden subgroups count, and a tie keeps the one listed first.
 */
function appLevels(groups) {
  const best = {};
  for (const group of groups) {
    const level = levelOf(group);
    if (level === null) continue;
    const path = pathOf(group);
    const [appGroup, subgroup] = path.split('/');
    const app = BY_GROUP.get(appGroup);
    if (!app || !subgroup || (best[app.name] && level <= best[app.name].level)) continue;
    best[app.name] = { level, displayName: attr(group, 'display_name') || null, groupName: group.name || null, groupPath: path };
  }
  return best;
}

/** Tile apps (C2): active apps where the winning group has a display name, plus the public apps. */
function tileApps(levels) {
  return APPS.filter(app => app.active && (app.isPublic || Boolean(levels[app.name] && levels[app.name].displayName)));
}

const isDstAdmin = groups => heldPaths(groups).has(DST_ADMIN_PATH);

/** Names of the apps whose admin group the user is in (C10). */
function adminApps(groups) {
  const held = heldPaths(groups);
  return APPS.filter(app => app.adminPath && held.has(app.adminPath)).map(app => app.name);
}

/** Admin of the app, or the DST admin, who may not grant epic_compliance but may revoke or reject it (C10). */
function canAdminApp(groups, appName, { grant = false } = {}) {
  const app = BY_NAME.get(appName);
  if (!app || !app.adminPath) return false;
  const held = heldPaths(groups);
  if (held.has(app.adminPath)) return true;
  return held.has(DST_ADMIN_PATH) && !(grant && appName === 'epic_compliance');
}

/** The levels an admin may grant (C7): named, non-hidden subgroups of the app group, lowest level first. */
function grantableLevels(appGroup) {
  return (appGroup.subGroups || [])
    .filter(group => !isHidden(group) && attr(group, 'display_name'))
    .map(group => ({
      id: group.id,
      name: attr(group, 'display_name'),
      level: levelOf(group),
      groupName: group.name,
      groupPath: pathOf(group),
      description: attr(group, 'description') || ''
    }))
    .sort((a, b) => (a.level || 0) - (b.level || 0));
}

/**
 * The `epic-centre` client role names in a verified token payload (C11). A service token (one with
 * `client_id` or `clientId`) and a missing or malformed claim give none.
 */
function centreClientRoles(claims) {
  if (Object.hasOwn(claims, 'client_id') || Object.hasOwn(claims, 'clientId')) return [];
  const access = claims.resource_access;
  const roles = access && access[CENTRE_CLIENT_ID] && access[CENTRE_CLIENT_ID].roles;
  return Array.isArray(roles) ? roles.filter(role => typeof role === 'string') : [];
}

/** The /centre/me capabilities from group paths and `epic-centre` client role names (C11). */
function capabilities(groups, clientRoles) {
  const roles = new Set(clientRoles);
  const caps = [];
  if (adminApps(groups).length) caps.push('access-admin');
  if (isDstAdmin(groups)) caps.push('dst-admin');
  if (roles.has('ai_search_user')) caps.push('ai-search');
  if (roles.has('view_ssl_info') || roles.has('edit_app_url')) caps.push('ssl-view');
  if (roles.has('edit_app_url')) caps.push('ssl-edit');
  return caps;
}

/** The ids of every user type whose group the caller holds, in table order, else [OTHER_IDIR]. */
function userTypes(groups, types = USER_TYPES) {
  const held = heldPaths(groups);
  const ids = types.filter(type => type.groups.some(path => held.has(pathOf({ path })))).map(type => type.id);
  return ids.length ? ids : [OTHER_IDIR];
}

module.exports = {
  appLevels, tileApps, isDstAdmin, adminApps, canAdminApp, grantableLevels, centreClientRoles,
  capabilities, userTypes
};
