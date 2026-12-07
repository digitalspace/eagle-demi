'use strict';

/**
 * eagle-centre user management, behind centreSession: user list, user detail, enable/disable and an
 * app's grantable levels. Every admin check runs here, on the caller's Keycloak groups read by `sub`.
 */

const config = require('../config');
const kc = require('../centre/keycloak-admin');
const kcManage = require('../centre/keycloak-manage');
const { APPS } = require('../centre/catalog');
const { appLevels, canAdminApp, isDstAdmin, grantableLevels } = require('../centre/access-model');
const { logRefusal } = require('../middleware/centre-auth');
const { auditEvent } = require('../utils/audit');
const { logger } = require('../utils/logger');

const SEARCH_MAX = 100;
// Search-as-you-type waits for 3 letters and a 300 ms pause, so a person stays well under this.
const LIST_LIMIT = 30;
const LIST_WINDOW_MS = 60 * 1000;
const GROUPED_APPS = APPS.filter(app => app.group);

function refuse(req, res, route, reason, error) {
  logRefusal(route, req.user, reason);
  return res.status(403).json({ error: `Forbidden. ${error}` });
}

const NOT_ADMIN = 'Only an application admin may do this.';

const notConfigured = res => res.status(503).json({ error: 'User management is not configured.' });
const userNotFound = res => res.status(404).json({ error: 'User not found.' });

/** Keycloak mints lower-case ids; folding case keeps an upper-case copy of the caller's own id from passing as someone else. */
function userIdParam(req) {
  const id = req.params && req.params.userId;
  return typeof id === 'string' && kc.KEYCLOAK_ID.test(id) ? id.toLowerCase() : null;
}

const isSelf = (req, userId) => userId === String(req.user.sub).toLowerCase();

const isIdirName = user => String(user.username || '').toLowerCase().endsWith('@idir');
// centreSession admits DEMI_CENTRE_LOCAL_USERS by id; they have no @idir name.
const isCentreUser = user => isIdirName(user) || config.centreLocalUsers.includes(String(user.id).toLowerCase());

/** Apps the caller administers; every app with a group for the DST admin. */
const managedApps = groups => GROUPED_APPS.filter(app => canAdminApp(groups, app.name));

/** The user's level in each of `apps`, from their group representations. */
function accessIn(apps, groups) {
  const levels = appLevels(groups);
  return apps.filter(app => levels[app.name]).map(app => {
    const { groupName, displayName, level } = levels[app.name];
    return { appName: app.name, groupName, displayName: displayName || groupName, level };
  });
}

/** Named fields only: the Keycloak representation also carries attributes and federation links. */
const userRow = (user, access) => ({
  id: user.id,
  username: user.username,
  firstName: user.firstName,
  lastName: user.lastName,
  email: user.email,
  enabled: user.enabled === true,
  access
});

/** The app group with its subgroups, or null when the realm has no such group. */
function appGroupOrNull(app) {
  return kc.appGroup(app.group).catch((err) => {
    if (err.status === 404) return null;
    throw err;
  });
}

/** Keycloak user id -> the subgroups of `apps` they sit in, read per subgroup rather than per user. */
async function memberGroups(apps) {
  const byUser = new Map();
  await Promise.all(apps.map(async (app) => {
    const group = await appGroupOrNull(app);
    if (!group) return;
    const members = await Promise.all(group.subGroups.map(sub => kc.groupMembers(sub.id)));
    // Pushed in subgroup order so appLevels breaks a level tie the same way on every call.
    group.subGroups.forEach((sub, i) => {
      for (const member of members[i]) {
        if (!byUser.has(member.id)) byUser.set(member.id, []);
        byUser.get(member.id).push(sub);
      }
    });
  }));
  return byUser;
}

function failed(res, err, context) {
  // keycloak-admin sets status on its own failures and has logged the line for them already.
  if (err && err.status !== undefined) return res.status(502).json({ error: 'The user directory did not answer.' });
  logger.error(context, { error: err && err.message, stack: err && err.stack });
  return res.status(500).json({ error: 'Internal server error.' });
}

/**
 * Per-`sub` fixed window over the list, which fans out to Keycloak once per subgroup.
 * The window is per Function instance, so each added instance raises the real limit.
 */
const listWindows = new Map();

function overListLimit(sub) {
  const now = Date.now();
  if (listWindows.size > 1000) {
    for (const [key, window] of listWindows) if (now - window.start >= LIST_WINDOW_MS) listWindows.delete(key);
  }
  const window = listWindows.get(sub);
  if (!window || now - window.start >= LIST_WINDOW_MS) {
    listWindows.set(sub, { start: now, count: 1 });
    return false;
  }
  window.count += 1;
  return window.count > LIST_LIMIT;
}

/** GET /centre/users?search= */
exports.listUsers = async (req, res) => {
  try {
    if (!kc.isConfigured('read')) return notConfigured(res);
    const { search = '', ...rest } = req.query || {};
    const unknown = Object.keys(rest)[0];
    if (unknown) return res.status(400).json({ error: `unknown parameter: ${unknown}` });
    if (typeof search !== 'string' || search.length > SEARCH_MAX) {
      return res.status(400).json({ error: `search must be one value of at most ${SEARCH_MAX} characters.` });
    }
    if (overListLimit(String(req.user.sub))) {
      logger.warn(`[demi-api] centre users limited sub=${req.user.sub}`);
      res.setHeader('Retry-After', String(LIST_WINDOW_MS / 1000));
      return res.status(429).json({ error: 'Too many user searches. Try again in a minute.' });
    }
    const apps = managedApps(await kc.userGroups(req.user.sub));
    if (!apps.length) return refuse(req, res, 'users', 'not-admin', NOT_ADMIN);
    const [users, byUser] = await Promise.all([kc.searchUsers(search.trim()), memberGroups(apps)]);
    return res.json(users.filter(isIdirName).map(user => userRow(user, accessIn(apps, byUser.get(user.id) || []))));
  } catch (err) {
    return failed(res, err, '[demi-api] centre users list failed');
  }
};

/** GET /centre/users/:userId */
exports.getUser = async (req, res) => {
  try {
    if (!kc.isConfigured('read')) return notConfigured(res);
    const userId = userIdParam(req);
    if (!userId) return userNotFound(res);
    const self = isSelf(req, userId);
    const apps = self ? GROUPED_APPS : managedApps(await kc.userGroups(req.user.sub));
    if (!apps.length) return refuse(req, res, 'user', 'not-admin', NOT_ADMIN);
    const user = await kc.getUser(userId);
    if (!user || (!self && !isCentreUser(user))) return userNotFound(res);
    return res.json(userRow(user, accessIn(apps, await kc.userGroups(userId))));
  } catch (err) {
    return failed(res, err, '[demi-api] centre user read failed');
  }
};

const isEnabledBody = body => Boolean(body) && typeof body === 'object' && !Array.isArray(body) &&
  Object.keys(body).length === 1 && typeof body.enabled === 'boolean';

/** PATCH /centre/users/:userId with `{enabled}` */
exports.setUserEnabled = async (req, res) => {
  try {
    if (!kc.isConfigured('read') || !kc.isConfigured('manage')) return notConfigured(res);
    const userId = userIdParam(req);
    if (!userId) return userNotFound(res);
    if (isSelf(req, userId)) return refuse(req, res, 'user-enabled', 'self', 'You cannot turn your own account on or off.');
    if (!isDstAdmin(await kc.userGroups(req.user.sub))) return refuse(req, res, 'user-enabled', 'not-admin', 'Only a DST admin may turn accounts on or off.');
    if (!isEnabledBody(req.body)) {
      return res.status(400).json({ error: 'The body must be {"enabled": true} or {"enabled": false} and nothing else.' });
    }
    const user = await kc.getUser(userId);
    if (!user || !isCentreUser(user)) return userNotFound(res);

    const { enabled } = req.body;
    if (!enabled && isDstAdmin(await kc.userGroups(userId))) {
      return refuse(req, res, 'user-enabled', 'target-dst-admin', 'Another DST admin\'s account cannot be turned off.');
    }
    const event = {
      action: enabled ? 'centre.user.enable' : 'centre.user.disable',
      targetType: 'user',
      targetId: userId,
      detail: { username: user.username }
    };
    try {
      await kcManage.setUserEnabled(userId, enabled);
    } catch (err) {
      auditEvent(req, { ...event, outcome: 'failure' });
      throw err;
    }
    auditEvent(req, event);
    return res.status(204).send('');
  } catch (err) {
    return failed(res, err, '[demi-api] centre user enable failed');
  }
};

/** GET /centre/applications/:app/access-levels */
exports.accessLevels = async (req, res) => {
  try {
    if (!kc.isConfigured('read')) return notConfigured(res);
    const app = GROUPED_APPS.find(a => a.name === (req.params && req.params.app));
    if (!app) return res.status(404).json({ error: 'Application not found.' });
    if (!canAdminApp(await kc.userGroups(req.user.sub), app.name)) return refuse(req, res, 'access-levels', 'other-app', 'You do not administer this application.');
    const group = await appGroupOrNull(app);
    if (!group) return res.status(404).json({ error: 'Application not found.' });
    return res.json(grantableLevels(group).map(({ groupName, name, level }) => ({ groupName, displayName: name, level })));
  } catch (err) {
    return failed(res, err, '[demi-api] centre access levels failed');
  }
};
