'use strict';

/**
 * eagle-centre access administration. Each handler reads the caller's Keycloak groups by token `sub`
 * and refuses with 403 unless they administer the app, before it reads or writes the target.
 */

const { MANAGED_APPS } = require('../centre/catalog');
const { centre } = require('../centre/settings');
const { canAdminApp, adminApps, isDstAdmin, grantableLevels } = require('../centre/access-model');
const keycloakAdmin = require('../centre/keycloak-admin');
const keycloakManage = require('../centre/keycloak-manage');
const submit = require('../centre/submit');
const mail = require('../centre/mail');
const accessRequests = require('../repositories/access-requests');
const audit = require('../utils/audit');
const { personName, actorDetail, targetDetail, failureDetail } = require('../centre/audit-people');
const { sendError } = require('../helpers/response');
const { auditRefusal } = require('../centre/refusal');
const { overWriteLimit, WINDOW_SECONDS } = require('../centre/rate-limit');
const { keycloakFailed, appGroupOrNull, userIdOf, isCentreUser, isPlainObject } = require('./centre');
const { logger } = require('../utils/logger');

const { STATUS } = accessRequests;
const DST_ADMIN_PATH = MANAGED_APPS.get('epic_centre').adminPath;
const GRANT_FIELDS = new Set(['appName', 'groupName', 'accessRequestId']);
const LIST_FILTERS = new Set(['status', 'userId']);

const UNAVAILABLE = 'Access administration is not available.';
const REFUSED = 'You cannot manage access to this application.';
const OTHER_DST_ADMIN = 'Another DST admin\'s access cannot be changed here.';
const OWN_CENTRE = 'You cannot revoke your own EPIC.centre access.';
const OWN_CENTRE_LEVEL = 'You cannot lower your own EPIC.centre access.';
const DECIDED = 'This access request has already been handled.';
const NO_REQUEST = 'Access request not found.';
const CONCURRENT = 'Another change to this user\'s access ran at the same time. Check their access and try again.';
const TOO_MANY = 'Too many access changes. Try again in a minute.';

const callerOf = req => String(req.user.sub).toLowerCase();

/** Load shedding, not a refusal: nothing was attempted, so there is no action to record. */
function tooManyWrites(req, res, route, sub) {
  logger.warn(`[demi-api] centre ${route} write limited sub=${sub}`);
  res.setHeader('Retry-After', WINDOW_SECONDS);
  return sendError(res, TOO_MANY, 429);
}
// Both id shapes (`pending:<app>:<user>` and a uuid) fit; Cosmos refuses '/', '\', '#' and '?' in an id.
const isRequestId = value => typeof value === 'string' && /^[\w:-]{1,200}$/.test(value);
// Keycloak paths start with '/'; any group below the app group is one of its subgroups, the app group itself is not.
const inApp = (app, group) => String(group.path || '').replace(/^\//, '').startsWith(`${app.group}/`);

/** `event` names the action that was refused; without one the refusal is logged but not audited. */
function refuse(req, res, route, sub, reason, event = {}, message = REFUSED) {
  auditRefusal(req, { route, sub, reason, ...event });
  return sendError(res, message, 403);
}

/** The audit shape of a refused action against a user, so the row sits beside the successful ones. */
const userEvent = (action, targetId, detail) => ({ action, targetType: 'user', targetId, detail });

/** True when the change is to another user in the app that holds the DST admin group. */
const guardsDstAdmin = (sub, userId, app) => userId !== sub && inApp(app, { path: DST_ADMIN_PATH });

/**
 * True when the caller would lower their own epic_centre level: a grant's removals run first, so this
 * is the self-revoke revokeAccess refuses. Re-granting yourself DST admin is not a demotion.
 */
const demotesSelfInCentre = (sub, userId, app, level, groups) =>
  userId === sub && app.name === 'epic_centre' && level.groupPath !== DST_ADMIN_PATH && isDstAdmin(groups);

/** True when another user would lose the DST admin group: removeAppGroups drops every app subgroup but `keepId`. */
async function demotesOtherDstAdmin(sub, userId, app, keepId = null) {
  if (!guardsDstAdmin(sub, userId, app)) return false;
  const held = await keycloakAdmin.userGroups(userId);
  return held.some(group => inApp(app, group) && group.id !== keepId && isDstAdmin([group]));
}

function refusalReason(groups, appName, { grant = false } = {}) {
  if (grant && appName === 'epic_compliance' && isDstAdmin(groups)) return 'dst-compliance';
  return adminApps(groups).length ? 'other-app' : 'not-admin';
}

// adminApps counts the DST admin group as epic_centre's admin group.
const isAnyAdmin = groups => adminApps(groups).length > 0;

/** The target account, or null unless it is a user centreSession admits. */
async function targetUser(userId) {
  const user = await keycloakAdmin.getUser(userId);
  return user && isCentreUser(user) ? user : null;
}

const mailName = user => personName(user) || user.username || '';

const view = row => ({
  id: row.id,
  appName: row.appName,
  userId: row.userId,
  username: row.username || '',
  status: row.status,
  createdAt: row.createdAt,
  ...(row.decidedAt ? { decidedAt: row.decidedAt, decidedBy: row.decidedBy } : {})
});

/** The decided row, or null when another decision got there first. */
async function decideOnce(request, status, decidedBy) {
  try {
    return await accessRequests.decide(request, { status, decidedBy });
  } catch (err) {
    if (err.statusCode === 404 || err.statusCode === 409) return null;
    throw err;
  }
}

/**
 * Reads the user's groups now and removes every subgroup of the app but `keepId`; returns the removed names.
 * Another user's DST admin group stays: one held now was added after the demotesOtherDstAdmin check.
 */
async function removeAppGroups(sub, userId, app, keepId = null) {
  const spareDstAdmin = guardsDstAdmin(sub, userId, app);
  const held = (await keycloakAdmin.userGroups(userId)).filter(group => inApp(app, group) && group.id !== keepId);
  if (spareDstAdmin && isDstAdmin(held)) logger.warn(`[demi-api] centre left the DST admin group sub=${sub} user=${userId}`);
  const removable = spareDstAdmin ? held.filter(group => !isDstAdmin([group])) : held;
  for (const group of removable) {
    await keycloakManage.removeUserFromGroup(userId, group.id);
    keycloakAdmin.forgetGroupMembers(group.id);
    keycloakAdmin.forgetUserGroups(userId);
  }
  return removable.map(group => group.name);
}

/**
 * Runs the Keycloak writes and records one audit row, `outcome: 'failure'` when they throw. The writes
 * fill in `detail` as they go, so a failure part way still shows what changed. `actor` is the
 * actorDetail promise, started before the writes so the lookup runs beside them.
 */
async function audited(req, event, actor, writes) {
  const detail = { ...event.detail };
  try {
    await writes(detail);
  } catch (err) {
    audit.auditEvent(req, { ...event, outcome: 'failure', detail: { ...await actor, ...detail, ...failureDetail(err) } });
    throw err;
  }
  audit.auditEvent(req, { ...event, detail: { ...await actor, ...detail } });
}

/** After failed writes, the approval goes back to pending so the same grant can be retried. */
async function reopenRequest(decided, pending) {
  try {
    await accessRequests.reopen(decided, pending);
  } catch (err) {
    logger.error(`[demi-api] centre access request left approved after a failed grant id=${decided.id}`, { error: err.message, stack: err.stack });
  }
}

/** The grant input, or `{ error }` for a 400. */
function grantInput(params, body) {
  const userId = userIdOf(params.userId);
  if (!userId) return { error: 'The user id is not valid.' };
  if (!isPlainObject(body) || Object.keys(body).some(key => !GRANT_FIELDS.has(key))) {
    return { error: 'The body takes appName, groupName and accessRequestId only.' };
  }
  const { appName, groupName, accessRequestId } = body;
  const app = typeof appName === 'string' ? MANAGED_APPS.get(appName) : undefined;
  if (!app) return { error: 'Unknown application.' };
  if (typeof groupName !== 'string' || !groupName) return { error: 'groupName is required.' };
  if (accessRequestId !== undefined && !isRequestId(accessRequestId)) return { error: 'The access request id is not valid.' };
  return { userId, app, groupName, accessRequestId };
}

/** The pending request this grant approves, or `{ status, error }` when it names any other. */
async function approvedRequest(accessRequestId, app, userId) {
  // A point read in the app's partition: a request of another app is not found here.
  const request = await accessRequests.findById(accessRequestId, app.name);
  if (!request) return { status: 404, error: NO_REQUEST };
  if (request.appName !== app.name || request.userId !== userId) {
    return { status: 400, error: 'The access request does not match this grant.' };
  }
  if (request.status !== STATUS.PENDING) return { status: 409, error: DECIDED };
  return { request };
}

/** Best effort: the Submit staff user and the granted mail. Neither throws. */
function afterGrant(app, user, level, request) {
  return Promise.all([
    app.name === 'epic_submit' ? submit.createStaffUser({ email: user.email || '', groupPath: `${app.group}/${level.groupName}` }) : null,
    request && user.email
      ? mail.sendMail('centre-access-granted', user.email, {
        userName: mailName(user),
        applicationName: app.title,
        accessLevel: level.name,
        launchpadUrl: centre.webUrl
      })
      : null
  ]);
}

/** A grant's Keycloak writes and audit row; false when a concurrent grant took the level away again. */
async function writeGrant(req, { sub, userId, user, app, level, request, decided, actor }) {
  const event = {
    action: 'centre.access.grant',
    targetType: 'user',
    targetId: userId,
    detail: { appName: app.name, groupName: level.groupName, ...(request ? { accessRequestId: request.id } : {}), ...targetDetail(user) }
  };
  try {
    await audited(req, event, actor, async (detail) => {
      // Removals first: a failure part way leaves the user with less access than before, never more.
      detail.removed = await removeAppGroups(sub, userId, app, level.id);
      await keycloakManage.addUserToGroup(userId, level.id);
      keycloakAdmin.forgetGroupMembers(level.id);
      keycloakAdmin.forgetUserGroups(userId);
      // A second pass drops a group a concurrent grant added between the first read and the add.
      detail.removed.push(...await removeAppGroups(sub, userId, app, level.id));
      // Two grants at once can each remove the other's level in their second pass.
      if (!(await keycloakAdmin.userGroups(userId)).some(group => group.id === level.id)) {
        throw Object.assign(new Error('centre grant lost its level to a concurrent change'), { statusCode: 409, lostLevel: true });
      }
    });
    return true;
  } catch (err) {
    if (decided) await reopenRequest(decided, request);
    if (err.lostLevel) return false;
    throw err;
  }
}

/**
 * PUT /centre/users/:userId/access `{appName, groupName, accessRequestId?}`. Leaves the user in
 * exactly that subgroup of the app; with a request id, approves that pending request.
 */
exports.grantAccess = async (req, res) => {
  if (!keycloakAdmin.isConfigured('read') || !keycloakAdmin.isConfigured('manage')) return sendError(res, UNAVAILABLE, 503);
  const sub = callerOf(req);
  const input = grantInput(req.params, req.body);
  if (input.error) return sendError(res, input.error, 400);
  if (overWriteLimit(sub)) return tooManyWrites(req, res, 'grant', sub);
  const { userId, app, groupName, accessRequestId } = input;

  try {
    const grantEvent = userEvent('centre.access.grant', userId, { appName: app.name, groupName });
    const groups = await keycloakAdmin.userGroups(sub);
    if (!canAdminApp(groups, app.name, { grant: true })) {
      return refuse(req, res, 'grant', sub, refusalReason(groups, app.name, { grant: true }), grantEvent);
    }
    const actor = actorDetail(sub);

    const appGroup = await appGroupOrNull(app);
    if (!appGroup) return sendError(res, 'Application not found.', 404);
    if (!(appGroup.subGroups || []).some(group => group.name === groupName)) return sendError(res, 'Unknown access level.', 400);
    const level = grantableLevels(appGroup).find(candidate => candidate.groupName === groupName);
    // Covers hidden and unnamed subgroups alike: anything the access-levels list leaves out.
    if (!level) return refuse(req, res, 'grant', sub, 'hidden-group', grantEvent);

    const user = await targetUser(userId);
    if (!user) return sendError(res, 'User not found.', 404);
    // Before the request is decided and before any Keycloak write or mail.
    if (await demotesOtherDstAdmin(sub, userId, app, level.id)) {
      return refuse(req, res, 'grant', sub, 'target-dst-admin', grantEvent, OTHER_DST_ADMIN);
    }
    if (demotesSelfInCentre(sub, userId, app, level, groups)) {
      return refuse(req, res, 'grant', sub, 'self-demote-centre', grantEvent, OWN_CENTRE_LEVEL);
    }

    let request = null;
    if (accessRequestId !== undefined) {
      const found = await approvedRequest(accessRequestId, app, userId);
      if (found.error) return sendError(res, found.error, found.status);
      request = found.request;
    }
    // Decided before Keycloak changes, so a concurrent reject of the same request cannot also win.
    const decided = request ? await decideOnce(request, STATUS.APPROVED, sub) : null;
    if (request && !decided) return sendError(res, DECIDED, 409);

    if (!(await writeGrant(req, { sub, userId, user, app, level, request, decided, actor }))) return sendError(res, CONCURRENT, 409);

    await afterGrant(app, user, level, request);
    return res.status(204).send('');
  } catch (err) {
    return keycloakFailed(res, err, '[demi-api] centre access grant failed');
  }
};

/** DELETE /centre/users/:userId/access/:appName. Removes the app's subgroups; the app group mapping stays. */
exports.revokeAccess = async (req, res) => {
  if (!keycloakAdmin.isConfigured('read') || !keycloakAdmin.isConfigured('manage')) return sendError(res, UNAVAILABLE, 503);
  const sub = callerOf(req);
  const userId = userIdOf(req.params.userId);
  if (!userId) return sendError(res, 'The user id is not valid.', 400);
  const app = MANAGED_APPS.get(req.params.appName);
  if (!app) return sendError(res, 'Unknown application.', 400);
  if (overWriteLimit(sub)) return tooManyWrites(req, res, 'revoke', sub);

  try {
    const revokeEvent = userEvent('centre.access.revoke', userId, { appName: app.name });
    const groups = await keycloakAdmin.userGroups(sub);
    if (!canAdminApp(groups, app.name)) return refuse(req, res, 'revoke', sub, refusalReason(groups, app.name), revokeEvent);
    if (userId === sub && app.name === 'epic_centre') return refuse(req, res, 'revoke', sub, 'self-revoke-centre', revokeEvent, OWN_CENTRE);
    const actor = actorDetail(sub);

    const user = await targetUser(userId);
    if (!user) return sendError(res, 'User not found.', 404);
    if (await demotesOtherDstAdmin(sub, userId, app)) return refuse(req, res, 'revoke', sub, 'target-dst-admin', revokeEvent, OTHER_DST_ADMIN);

    const event = { action: 'centre.access.revoke', targetType: 'user', targetId: userId, detail: { appName: app.name, ...targetDetail(user) } };
    await audited(req, event, actor, async (detail) => {
      detail.removed = await removeAppGroups(sub, userId, app);
      // A second pass drops a group a concurrent grant added after the first read.
      detail.removed.push(...await removeAppGroups(sub, userId, app));
    });

    if (app.name === 'epic_track') await submit.removeStaffWork(user.username);
    return res.status(204).send('');
  } catch (err) {
    return keycloakFailed(res, err, '[demi-api] centre access revoke failed');
  }
};

/** GET /centre/access-requests?status=&userId=, limited to the apps the caller administers (all for DST admin). */
exports.listAccessRequests = async (req, res) => {
  if (!keycloakAdmin.isConfigured('read')) return sendError(res, UNAVAILABLE, 503);
  const sub = callerOf(req);
  const query = req.query || {};
  if (Object.keys(query).some(key => !LIST_FILTERS.has(key))) return sendError(res, 'Filters are status and userId only.', 400);
  const { status } = query;
  if (status !== undefined && !Object.values(STATUS).includes(status)) return sendError(res, 'Unknown status.', 400);
  const userId = query.userId === undefined ? undefined : userIdOf(query.userId);
  if (userId === null) return sendError(res, 'The user id is not valid.', 400);

  try {
    const groups = await keycloakAdmin.userGroups(sub);
    if (!isAnyAdmin(groups)) return refuse(req, res, 'access-requests', sub, 'not-admin');

    const rows = isDstAdmin(groups)
      ? await accessRequests.list({ status, userId })
      : (await Promise.all(adminApps(groups).map(appName => accessRequests.list({ appName, status, userId }))))
        .flat()
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return res.json(rows.map(view));
  } catch (err) {
    return keycloakFailed(res, err, '[demi-api] centre access request list failed');
  }
};

/** POST /centre/access-requests/:id/reject. Pending requests only, by an admin of the request's app. */
exports.rejectAccessRequest = async (req, res) => {
  if (!keycloakAdmin.isConfigured('read')) return sendError(res, UNAVAILABLE, 503);
  const sub = callerOf(req);
  const { id } = req.params;
  if (!isRequestId(id)) return sendError(res, 'The access request id is not valid.', 400);

  try {
    const rejectEvent = detail => ({ action: 'centre.access-request.reject', targetType: 'accessRequest', targetId: id, detail });
    const groups = await keycloakAdmin.userGroups(sub);
    if (!isAnyAdmin(groups)) return refuse(req, res, 'reject', sub, 'not-admin', rejectEvent({}));

    const request = await accessRequests.findById(id);
    if (!request) return sendError(res, NO_REQUEST, 404);
    // Same answer as a missing id, so an admin of one app cannot probe another app's requests. The
    // audit row is written anyway: the probe is what the trail is for, the 404 is only what it tells the caller.
    if (!canAdminApp(groups, request.appName)) {
      auditRefusal(req, { route: 'reject', sub, reason: 'other-app', ...rejectEvent({ appName: request.appName, userId: request.userId }) });
      return sendError(res, NO_REQUEST, 404);
    }
    if (request.status !== STATUS.PENDING) return sendError(res, DECIDED, 409);

    // Both lookups run beside the decide; the requester read also serves the denied mail.
    const actor = actorDetail(sub);
    // keycloak-admin logged a failure; without the requester the row keeps the request's username.
    const requester = keycloakAdmin.getUser(request.userId).catch(() => null);
    const decided = await decideOnce(request, STATUS.REJECTED, sub);
    if (!decided) return sendError(res, DECIDED, 409);

    const user = await requester;
    audit.auditEvent(req, {
      action: 'centre.access-request.reject',
      targetType: 'accessRequest',
      targetId: request.id,
      detail: { ...await actor, appName: request.appName, userId: request.userId, username: request.username, ...(user ? targetDetail(user) : {}) }
    });

    await sendDeniedMail(request, user);
    return res.json(view(decided));
  } catch (err) {
    return keycloakFailed(res, err, '[demi-api] centre access request reject failed');
  }
};

/** Best effort: without the requester's Keycloak account there is no mail. */
async function sendDeniedMail(request, user) {
  if (!centre.mail || !user || !user.email) return;
  const app = MANAGED_APPS.get(request.appName);
  await mail.sendMail('centre-access-denied', user.email, {
    userName: mailName(user),
    applicationName: app ? app.title : request.appName
  });
}
