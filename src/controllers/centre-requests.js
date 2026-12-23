'use strict';

/**
 * Access requests by the signed-in user, behind centreSession: any IDIR user. Keyed on the token
 * `sub`, never `preferred_username`. Both routes need the centre read client.
 */

const { APPS } = require('../centre/catalog');
const { centre } = require('../centre/settings');
const { appLevels } = require('../centre/access-model');
const keycloakAdmin = require('../centre/keycloak-admin');
const mail = require('../centre/mail');
const accessRequests = require('../repositories/access-requests');
const { pacificDay } = require('../domain/project-staff-fields');
const audit = require('../utils/audit');
const { personName } = require('../centre/audit-people');
const { sendError, serverError } = require('../helpers/response');
const { keycloakFailed } = require('./centre');
const { logger } = require('../utils/logger');

const REQUESTABLE = APPS.filter(app => app.active && app.requestable);
const UNAVAILABLE = 'Access requests are not available.';

const view = row => ({ id: row.id, appName: row.appName, status: row.status, createdAt: row.createdAt });

exports.requestCatalog = async (req, res) => {
  if (!keycloakAdmin.isConfigured('read')) return sendError(res, UNAVAILABLE, 503);
  const sub = String(req.user.sub);
  try {
    const [groups, pending] = await Promise.all([
      keycloakAdmin.userGroups(sub),
      accessRequests.list({ userId: sub, status: accessRequests.STATUS.PENDING })
    ]);
    const levels = appLevels(groups);
    const pendingApps = new Set(pending.map(row => row.appName));
    return res.json(REQUESTABLE.map(app => ({
      name: app.name,
      title: app.title,
      description: app.description,
      status: levels[app.name] ? 'accessed' : (pendingApps.has(app.name) ? 'pending' : 'not_requested')
    })));
  } catch (err) {
    return keycloakFailed(res, err, '[demi-api] centre request catalog failed');
  }
};

/** Username, display name and address from Keycloak: this client's tokens carry the first name as username. */
async function requester(sub, claims) {
  let user = null;
  try {
    user = await keycloakAdmin.getUser(sub);
  } catch {
    // keycloak-admin logged it; the request stands without the Keycloak copy.
  }
  const fullName = user ? personName(user) : '';
  return {
    username: (user && user.username) || '',
    name: fullName || claims.name || (user && user.username) || '',
    email: (user && user.email) || claims.email || ''
  };
}

/** Addresses of the app's admin group; on a failed lookup none, so only the admins' copy is lost. */
async function adminAddresses(app) {
  if (!centre.mail) return [];
  const adminGroupName = app.adminPath.split('/').pop();
  try {
    const group = await keycloakAdmin.appGroup(app.group);
    const admins = (group.subGroups || []).find(child => child.name === adminGroupName);
    if (!admins) throw new Error(`no ${app.adminPath} group`);
    const members = await keycloakAdmin.groupMembers(admins.id);
    return [...new Set(members.map(member => member.email).filter(Boolean))];
  } catch (err) {
    logger.warn(`[demi-api] centre access request admin mail skipped app=${app.name}`, { error: err.message, stack: err.stack });
    return [];
  }
}

async function sendRequestMails(app, person, request) {
  const data = {
    userName: person.name,
    userEmail: person.email,
    applicationName: app.title,
    requestedAt: pacificDay(request.createdAt),
    reviewUrl: centre.webUrl ? `${centre.webUrl}/access` : ''
  };
  const send = (templateId, to) => (to ? mail.sendMail(templateId, to, data) : null);
  const dst = centre.dstEmail;
  await Promise.all([
    send('centre-access-request-submitted', person.email),
    send('centre-access-request-received', dst),
    adminAddresses(app).then(addresses => Promise.all(addresses
      .filter(to => to.toLowerCase() !== dst.toLowerCase())
      .map(to => send('centre-access-request-received', to))))
  ]);
}

/** The caller's groups, or null when Keycloak fails: an outage never fails a request. */
async function groupsOrNull(sub) {
  try {
    return await keycloakAdmin.userGroups(sub);
  } catch (err) {
    logger.warn(`[demi-api] centre access request level check skipped sub=${sub}`, { error: err.message, stack: err.stack });
    return null;
  }
}

/**
 * 201 with a new request, 200 with the one already pending (no second row, no second mail), 409 when
 * the caller already holds a level in the app.
 */
exports.createAccessRequest = async (req, res) => {
  if (!keycloakAdmin.isConfigured('read')) return sendError(res, UNAVAILABLE, 503);
  const app = REQUESTABLE.find(candidate => candidate.name === req.params.app);
  if (!app) return sendError(res, 'This application does not take access requests.', 400);
  const sub = String(req.user.sub);
  try {
    const [groups, existing] = await Promise.all([groupsOrNull(sub), accessRequests.findPending(app.name, sub)]);
    // Checked before the pending request, the same order the catalog gives `accessed`.
    if (groups && appLevels(groups)[app.name]) return sendError(res, 'You already have access to this application.', 409);
    if (existing) return res.status(200).json(view(existing));

    const person = await requester(sub, req.user);
    const { request, created } = await accessRequests.createPending({ appName: app.name, userId: sub, username: person.username });
    if (!created) return res.status(200).json(view(request));

    audit.auditEvent(req, { action: 'centre.access-request.create', targetType: 'accessRequest', targetId: request.id, detail: { appName: app.name } });
    await sendRequestMails(app, person, request);
    return res.status(201).json(view(request));
  } catch (err) {
    return serverError(res, err, '[demi-api] centre access request create failed');
  }
};
