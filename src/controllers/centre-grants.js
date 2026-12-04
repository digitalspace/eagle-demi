'use strict';

/**
 * eagle-centre access administration. Each handler reads the caller's Keycloak groups by token `sub`
 * and refuses with 403 unless they administer the app, before it reads or writes the target.
 */

const { APPS } = require('../centre/catalog');
const { centre } = require('../centre/settings');
const { canAdminApp, adminApps, isDstAdmin, isGrantableGroup } = require('../centre/access-model');
const keycloakAdmin = require('../centre/keycloak-admin');
const keycloakManage = require('../centre/keycloak-manage');
const submit = require('../centre/submit');
const mail = require('../centre/mail');
const accessRequests = require('../repositories/access-requests');
const audit = require('../utils/audit');
const { sendError, serverError } = require('../helpers/response');
const { logger } = require('../utils/logger');

const { STATUS } = accessRequests;
// Apps with a Keycloak group and an admin group; the public apps have neither.
const MANAGED_APPS = new Map(APPS.filter(app => app.group && app.adminPath).map(app => [app.name, app]));
const KEYCLOAK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_REQUEST_ID = 200;
const GRANT_FIELDS = new Set(['appName', 'groupName', 'accessRequestId']);
const LIST_FILTERS = new Set(['status', 'userId']);

const UNAVAILABLE = 'Access administration is not available.';
const REFUSED = 'You cannot manage access to this application.';
const DECIDED = 'This access request has already been handled.';

const isKeycloakId = value => typeof value === 'string' && KEYCLOAK_ID.test(value);
const isRequestId = value => typeof value === 'string' && value.length > 0 && value.length <= MAX_REQUEST_ID;
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const attr = (group, key) => (group.attributes && Array.isArray(group.attributes[key]) ? group.attributes[key][0] : undefined);
// Keycloak paths start with '/'; any group below the app group is one of its subgroups, the app group itself is not.
const inApp = (app, group) => String(group.path || '').replace(/^\//, '').startsWith(`${app.group}/`);

function refuse(res, route, sub, reason) {
  logger.warn(`[demi-api] centre ${route} refused sub=${sub} reason=${reason}`);
  return sendError(res, REFUSED, 403);
}

function refusalReason(groups, appName, { grant = false } = {}) {
  if (grant && appName === 'epic_compliance' && isDstAdmin(groups)) return 'dst-compliance';
  return adminApps(groups).length ? 'other-app' : 'not-admin';
}

const isAnyAdmin = groups => isDstAdmin(groups) || adminApps(groups).length > 0;

/** The target account, or null when it is missing or not IDIR: the centre manages IDIR staff only. */
async function targetUser(userId) {
  const user = await keycloakAdmin.getUser(userId);
  return user && /@idir$/i.test(String(user.username || '')) ? user : null;
}

const personName = user => [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username || '';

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

/** The grant input, or `{ error }` for a 400. */
function grantInput(params, body) {
  if (!isKeycloakId(params.userId)) return { error: 'The user id is not valid.' };
  if (!isPlainObject(body) || Object.keys(body).some(key => !GRANT_FIELDS.has(key))) {
    return { error: 'The body takes appName, groupName and accessRequestId only.' };
  }
  const { appName, groupName, accessRequestId } = body;
  const app = typeof appName === 'string' ? MANAGED_APPS.get(appName) : undefined;
  if (!app) return { error: 'Unknown application.' };
  if (typeof groupName !== 'string' || !groupName) return { error: 'groupName is required.' };
  if (accessRequestId !== undefined && !isRequestId(accessRequestId)) return { error: 'The access request id is not valid.' };
  return { userId: params.userId, app, groupName, accessRequestId };
}

/** The pending request this grant approves, or `{ status, error }` when it names any other. */
async function approvedRequest(accessRequestId, app, userId) {
  // A point read in the app's partition: a request of another app is not found here.
  const request = await accessRequests.findById(accessRequestId, app.name);
  if (!request) return { status: 404, error: 'Access request not found.' };
  if (request.appName !== app.name || request.userId !== userId) {
    return { status: 400, error: 'The access request does not match this grant.' };
  }
  if (request.status !== STATUS.PENDING) return { status: 409, error: DECIDED };
  return { request };
}

/** Best effort: the Submit staff user and the granted mail. Neither throws. */
function afterGrant(app, user, level, request) {
  return Promise.all([
    app.name === 'epic_submit' ? submit.createStaffUser({ email: user.email || '', groupPath: `${app.group}/${level.name}` }) : null,
    request && user.email
      ? mail.sendMail('centre-access-granted', user.email, {
        userName: personName(user),
        applicationName: app.title,
        accessLevel: attr(level, 'display_name') || level.name,
        launchpadUrl: centre.webUrl
      })
      : null
  ]);
}

/**
 * PUT /centre/users/:userId/access `{appName, groupName, accessRequestId?}`. Leaves the user in
 * exactly that subgroup of the app; with a request id, approves that pending request.
 */
exports.grantAccess = async (req, res) => {
  if (!keycloakAdmin.isConfigured('read') || !keycloakAdmin.isConfigured('manage')) return sendError(res, UNAVAILABLE, 503);
  const sub = String(req.user.sub);
  const input = grantInput(req.params, req.body);
  if (input.error) return sendError(res, input.error, 400);
  const { userId, app, groupName, accessRequestId } = input;

  try {
    const groups = await keycloakAdmin.userGroups(sub);
    if (!canAdminApp(groups, app.name, { grant: true })) {
      return refuse(res, 'grant', sub, refusalReason(groups, app.name, { grant: true }));
    }

    const appGroup = await keycloakAdmin.appGroup(app.group);
    const level = (appGroup.subGroups || []).find(group => group.name === groupName);
    if (!level) return sendError(res, 'Unknown access level.', 400);
    if (!isGrantableGroup(appGroup, groupName)) return refuse(res, 'grant', sub, 'hidden-group');

    const user = await targetUser(userId);
    if (!user) return sendError(res, 'User not found.', 404);

    let request = null;
    if (accessRequestId !== undefined) {
      const found = await approvedRequest(accessRequestId, app, userId);
      if (found.error) return sendError(res, found.error, found.status);
      request = found.request;
    }

    const others = (await keycloakAdmin.userGroups(userId)).filter(group => inApp(app, group) && group.id !== level.id);
    // Decided before Keycloak changes, so a concurrent reject of the same request cannot also win.
    if (request && !(await decideOnce(request, STATUS.APPROVED, sub))) return sendError(res, DECIDED, 409);
    // Removals first: a failure part way leaves the user with less access than before, never more.
    for (const group of others) await keycloakManage.removeUserFromGroup(userId, group.id);
    await keycloakManage.addUserToGroup(userId, level.id);

    audit.auditEvent(req, {
      action: 'centre.access.grant',
      targetType: 'user',
      targetId: userId,
      detail: { appName: app.name, groupName, removed: others.map(group => group.name), ...(request ? { accessRequestId: request.id } : {}) }
    });

    await afterGrant(app, user, level, request);
    return res.status(204).send('');
  } catch (err) {
    return serverError(res, err, '[demi-api] centre access grant failed');
  }
};

/** DELETE /centre/users/:userId/access/:appName. Removes the app's subgroups; the app group mapping stays. */
exports.revokeAccess = async (req, res) => {
  if (!keycloakAdmin.isConfigured('read') || !keycloakAdmin.isConfigured('manage')) return sendError(res, UNAVAILABLE, 503);
  const sub = String(req.user.sub);
  const { userId, appName } = req.params;
  if (!isKeycloakId(userId)) return sendError(res, 'The user id is not valid.', 400);
  const app = MANAGED_APPS.get(appName);
  if (!app) return sendError(res, 'Unknown application.', 400);

  try {
    const groups = await keycloakAdmin.userGroups(sub);
    if (!canAdminApp(groups, app.name)) return refuse(res, 'revoke', sub, refusalReason(groups, app.name));

    const user = await targetUser(userId);
    if (!user) return sendError(res, 'User not found.', 404);

    const held = (await keycloakAdmin.userGroups(userId)).filter(group => inApp(app, group));
    for (const group of held) await keycloakManage.removeUserFromGroup(userId, group.id);

    audit.auditEvent(req, {
      action: 'centre.access.revoke',
      targetType: 'user',
      targetId: userId,
      detail: { appName: app.name, removed: held.map(group => group.name) }
    });

    if (app.name === 'epic_track') await submit.removeStaffWork(user.username);
    return res.status(204).send('');
  } catch (err) {
    return serverError(res, err, '[demi-api] centre access revoke failed');
  }
};

/** GET /centre/access-requests?status=&userId=, limited to the apps the caller administers (all for DST admin). */
exports.listAccessRequests = async (req, res) => {
  if (!keycloakAdmin.isConfigured('read')) return sendError(res, UNAVAILABLE, 503);
  const sub = String(req.user.sub);
  const query = req.query || {};
  if (Object.keys(query).some(key => !LIST_FILTERS.has(key))) return sendError(res, 'Filters are status and userId only.', 400);
  const { status, userId } = query;
  if (status !== undefined && !Object.values(STATUS).includes(status)) return sendError(res, 'Unknown status.', 400);
  if (userId !== undefined && !isKeycloakId(userId)) return sendError(res, 'The user id is not valid.', 400);

  try {
    const groups = await keycloakAdmin.userGroups(sub);
    if (!isAnyAdmin(groups)) return refuse(res, 'access-requests', sub, 'not-admin');

    const rows = isDstAdmin(groups)
      ? await accessRequests.list({ status, userId })
      : (await Promise.all(adminApps(groups).map(appName => accessRequests.list({ appName, status, userId }))))
        .flat()
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return res.json(rows.map(view));
  } catch (err) {
    return serverError(res, err, '[demi-api] centre access request list failed');
  }
};

/** POST /centre/access-requests/:id/reject. Pending requests only, by an admin of the request's app. */
exports.rejectAccessRequest = async (req, res) => {
  if (!keycloakAdmin.isConfigured('read')) return sendError(res, UNAVAILABLE, 503);
  const sub = String(req.user.sub);
  const { id } = req.params;
  if (!isRequestId(id)) return sendError(res, 'The access request id is not valid.', 400);

  try {
    const groups = await keycloakAdmin.userGroups(sub);
    if (!isAnyAdmin(groups)) return refuse(res, 'reject', sub, 'not-admin');

    const request = await accessRequests.findById(id);
    if (!request) return sendError(res, 'Access request not found.', 404);
    if (!canAdminApp(groups, request.appName)) return refuse(res, 'reject', sub, 'other-app');
    if (request.status !== STATUS.PENDING) return sendError(res, DECIDED, 409);

    const decided = await decideOnce(request, STATUS.REJECTED, sub);
    if (!decided) return sendError(res, DECIDED, 409);

    audit.auditEvent(req, {
      action: 'centre.access-request.reject',
      targetType: 'accessRequest',
      targetId: request.id,
      detail: { appName: request.appName, userId: request.userId }
    });

    await sendDeniedMail(request);
    return res.json(view(decided));
  } catch (err) {
    return serverError(res, err, '[demi-api] centre access request reject failed');
  }
};

/** Best effort: a failed requester lookup only loses the mail. */
async function sendDeniedMail(request) {
  if (!centre.mail) return;
  let user = null;
  try {
    user = await keycloakAdmin.getUser(request.userId);
  } catch {
    // keycloak-admin logged it.
  }
  if (!user || !user.email) return;
  const app = MANAGED_APPS.get(request.appName);
  await mail.sendMail('centre-access-denied', user.email, {
    userName: personName(user),
    applicationName: app ? app.title : request.appName
  });
}
