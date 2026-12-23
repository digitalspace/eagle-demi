'use strict';

/**
 * eagle-centre user management, behind centreSession: user list, user detail, enable/disable and an
 * app's grantable levels. Every admin check runs here, on the caller's Keycloak groups read by `sub`.
 */

const kc = require('../centre/keycloak-admin');
const kcManage = require('../centre/keycloak-manage');
const { APPS } = require('../centre/catalog');
const { appLevels, canAdminApp, isDstAdmin, grantableLevels } = require('../centre/access-model');
const { auditRefusal } = require('../centre/refusal');
const { keycloakFailed, appGroupOrNull, userIdOf, isIdirName, isCentreUser } = require('./centre');
const { auditEvent } = require('../utils/audit');
const { actorDetail, targetDetail, failureDetail } = require('../centre/audit-people');
const { logger } = require('../utils/logger');

const SEARCH_MAX = 100;
// The minimum screens-access.md specifies, enforced here and not only in the SPA: searchUsers('')
// omits the filter, so the list has to refuse a term too short to be one.
const SEARCH_MIN = 3;
// Search-as-you-type waits for 3 letters and a 300 ms pause, so a person stays well under this.
const LIST_LIMIT = 30;
const LIST_WINDOW_MS = 60 * 1000;
const GROUPED_APPS = APPS.filter(app => app.group);

/** `event` names the action that was refused; without one the refusal is logged but not audited. */
function refuse(req, res, route, reason, error, event = {}) {
  auditRefusal(req, { route, reason, ...event });
  return res.status(403).json({ error: `Forbidden. ${error}` });
}

const NOT_ADMIN = 'Only an application admin may do this.';

const notConfigured = res => res.status(503).json({ error: 'User management is not configured.' });
const userNotFound = res => res.status(404).json({ error: 'User not found.' });

const userIdParam = req => userIdOf(req.params && req.params.userId);

const isSelf = (req, userId) => userId === String(req.user.sub).toLowerCase();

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
    const term = search.trim();
    if (term.length < SEARCH_MIN) {
      return res.status(400).json({ error: `search must be at least ${SEARCH_MIN} characters.` });
    }
    if (overListLimit(String(req.user.sub))) {
      logger.warn(`[demi-api] centre users limited sub=${req.user.sub}`);
      res.setHeader('Retry-After', String(LIST_WINDOW_MS / 1000));
      return res.status(429).json({ error: 'Too many user searches. Try again in a minute.' });
    }
    const apps = managedApps(await kc.userGroups(req.user.sub));
    if (!apps.length) return refuse(req, res, 'users', 'not-admin', NOT_ADMIN);
    const [users, byUser] = await Promise.all([kc.searchUsers(term), memberGroups(apps)]);
    return res.json(users.filter(isIdirName).map(user => userRow(user, accessIn(apps, byUser.get(user.id) || []))));
  } catch (err) {
    return keycloakFailed(res, err, '[demi-api] centre users list failed');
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
    return keycloakFailed(res, err, '[demi-api] centre user read failed');
  }
};

const isEnabledBody = body => Boolean(body) && typeof body === 'object' && !Array.isArray(body) &&
  Object.keys(body).length === 1 && typeof body.enabled === 'boolean';

/**
 * The action a refused account change is recorded against, so it sits with the successes under the
 * access log's `account` filter. A body that never named one reads as disable, the stricter label.
 */
const enableAction = body => (isEnabledBody(body) && body.enabled ? 'centre.user.enable' : 'centre.user.disable');

/** PATCH /centre/users/:userId with `{enabled}` */
exports.setUserEnabled = async (req, res) => {
  try {
    if (!kc.isConfigured('read') || !kc.isConfigured('manage')) return notConfigured(res);
    const userId = userIdParam(req);
    if (!userId) return userNotFound(res);
    const refusedEvent = { action: enableAction(req.body), targetType: 'user', targetId: userId };
    if (isSelf(req, userId)) return refuse(req, res, 'user-enabled', 'self', 'You cannot turn your own account on or off.', refusedEvent);
    if (!isDstAdmin(await kc.userGroups(req.user.sub))) return refuse(req, res, 'user-enabled', 'not-admin', 'Only a DST admin may turn accounts on or off.', refusedEvent);
    if (!isEnabledBody(req.body)) {
      return res.status(400).json({ error: 'The body must be {"enabled": true} or {"enabled": false} and nothing else.' });
    }
    const actor = actorDetail(String(req.user.sub).toLowerCase());
    const user = await kc.getUser(userId);
    if (!user || !isCentreUser(user)) return userNotFound(res);

    const { enabled } = req.body;
    if (!enabled && isDstAdmin(await kc.userGroups(userId))) {
      return refuse(req, res, 'user-enabled', 'target-dst-admin', 'Another DST admin\'s account cannot be turned off.',
        { ...refusedEvent, detail: targetDetail(user) });
    }
    const event = {
      action: enabled ? 'centre.user.enable' : 'centre.user.disable',
      targetType: 'user',
      targetId: userId,
      detail: targetDetail(user)
    };
    try {
      await kcManage.setUserEnabled(userId, enabled);
    } catch (err) {
      auditEvent(req, { ...event, outcome: 'failure', detail: { ...await actor, ...event.detail, ...failureDetail(err) } });
      throw err;
    }
    auditEvent(req, { ...event, detail: { ...await actor, ...event.detail } });
    return res.status(204).send('');
  } catch (err) {
    return keycloakFailed(res, err, '[demi-api] centre user enable failed');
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
    return keycloakFailed(res, err, '[demi-api] centre access levels failed');
  }
};
