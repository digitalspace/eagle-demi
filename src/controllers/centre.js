'use strict';

/**
 * The eagle-centre launchpad reads, behind centreSession: any IDIR user, no realm role needed.
 * Everything per user keys on the token `sub`; centreSession refuses a token without one.
 */

const config = require('../config');
const { APPS } = require('../centre/catalog');
const kc = require('../centre/keycloak-admin');
const model = require('../centre/access-model');
const appLogins = require('../repositories/app-logins');
const launchpadPrefs = require('../repositories/launchpad-prefs');
const { SEARCH_GROUPS } = require('./centre-search');
const audit = require('../utils/audit');
const { logger } = require('../utils/logger');
const { canAdmin, resolveAccess } = require('../helpers/access-sql');
const { serverError } = require('../helpers/response');

// keycloak-admin logs its own failures and gives each a numeric status; anything else is a fault here.
const keycloakFailed = (res, err, context) => (typeof err.status === 'number'
  ? res.status(502).json({ error: 'Keycloak could not complete the request.' })
  : serverError(res, err, context));
exports.keycloakFailed = keycloakFailed;

/** Keycloak mints lower-case ids; folding case keeps two spellings of one id from acting as two users. */
exports.userIdOf = value => (typeof value === 'string' && kc.KEYCLOAK_ID.test(value) ? value.toLowerCase() : null);

exports.isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isIdirName = user => String(user.username || '').toLowerCase().endsWith('@idir');
exports.isIdirName = isIdirName;

/** A Keycloak user centreSession admits: an IDIR name, or a DEMI_CENTRE_LOCAL_USERS id, which has none. */
exports.isCentreUser = user => isIdirName(user) || config.centreLocalUsers.includes(String(user.id).toLowerCase());

/** The app group with its subgroups, or null when the realm has no such group. */
exports.appGroupOrNull = app => kc.appGroup(app.group).catch((err) => {
  if (err.status === 404) return null;
  throw err;
});

/** Every active app when the read client is off (phase 2's list), else the user's tiles (C2). */
async function tiles(sub) {
  if (!kc.isConfigured('read')) return APPS.filter(app => app.active).map(app => ({ app, access: 'unknown', level: null }));
  const levels = model.appLevels(await kc.userGroups(sub));
  return model.tileApps(levels).map(app => ({
    app,
    access: app.isPublic ? 'public' : 'granted',
    level: (levels[app.name] && levels[app.name].displayName) || null
  }));
}

exports.applications = async (req, res) => {
  const sub = String(req.user.sub);
  let list;
  try {
    list = await tiles(sub);
  } catch (err) {
    return keycloakFailed(res, err, '[demi-api] centre applications failed');
  }
  try {
    const [rows, prefs] = await Promise.all([appLogins.listForUser(sub), launchpadPrefs.get(sub)]);
    const lastLogin = new Map(rows.map(row => [row.appName, row.lastLoginTime]));
    const env = config.environmentName;
    return res.json(list.map(({ app, access, level }) => {
      const place = prefs.order.indexOf(app.name);
      return {
        name: app.name,
        title: app.title,
        description: app.description,
        launchUrl: app.launchUrls[env] || null,
        isPublic: app.isPublic,
        accessLevel: level,
        access,
        lastAccessed: lastLogin.get(app.name) || null,
        sortOrder: place === -1 ? null : place,
        bookmarks: prefs.bookmarks[app.name] || [],
        userManagementUrl: app.userManagementUrls[env] || null
      };
    }));
  } catch (err) {
    return serverError(res, err, '[demi-api] centre applications failed');
  }
};

// Names the client shows for the read ladder; `accessLevel` already means an app group on tiles.
const SEARCH_LEVELS = { 1: 'admin', 2: 'staff', 3: 'idir', 4: 'public' };

exports.me = async (req, res) => {
  const user = req.user;
  const searchLevel = SEARCH_LEVELS[resolveAccess(req).level];
  const roles = (user.realm_access && user.realm_access.roles) || [];
  const capabilities = [];
  if (canAdmin(roles)) capabilities.push('ops');
  if (roles.includes('sysadmin')) capabilities.push('eagle-admin');
  let groups = [];
  let adminApps = [];
  if (kc.isConfigured('read')) {
    try {
      groups = await kc.recentUserGroups(String(user.sub));
      // canAdminApp counts the DST admin as admin of every app, which adminApps() alone does not.
      adminApps = APPS.filter(app => model.canAdminApp(groups, app.name)).map(app => app.name);
    } catch (err) {
      return keycloakFailed(res, err, '[demi-api] centre me failed');
    }
  }
  capabilities.push(...model.capabilities(groups, model.centreClientRoles(user)));
  const username = String(user.preferred_username || '').toLowerCase();
  return res.json({
    username, name: user.name || null, email: user.email || null, capabilities, adminApps,
    userTypes: model.userTypes(groups), searchLevel
  });
};

const EXPORT_KINDS = new Set([...SEARCH_GROUPS, 'passages']);
const EXPORT_KEYS = ['kind', 'rows', 'columns', 'scope'];
const isCount = value => Number.isSafeInteger(value) && value >= 0;

// Four keys of any names suffice: a missing one fails its own check below.
function exportProblem(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== EXPORT_KEYS.length) {
    return 'Send {kind, rows, columns, scope}.';
  }
  if (!EXPORT_KINDS.has(body.kind)) return 'kind must be a search group or passages.';
  if (!isCount(body.rows) || !isCount(body.columns)) return 'rows and columns must be whole numbers of 0 or more.';
  if (body.scope !== 'all' && body.scope !== 'selected') return 'scope must be all or selected.';
  return null;
}

/** Audits one client-side CSV export: counts only, never keywords or ids. */
exports.recordExport = (req, res) => {
  const problem = exportProblem(req.body);
  if (problem) return res.status(400).json({ error: problem });
  const { kind, rows, columns, scope } = req.body;
  audit.auditEvent(req, { action: 'centre.search.export', targetType: 'search', detail: { kind, rows, columns, scope } });
  logger.info(`[demi-api] centre export kind=${kind} rows=${rows} columns=${columns} scope=${scope}`);
  return res.json({ recorded: true });
};
