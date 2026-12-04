'use strict';

/**
 * eagle-centre service inventory: application URLs and the certificates they use (C12, C13), behind
 * centreSession. Reads need `ssl-view`, writes `ssl-edit`, both from the caller's `epic-centre` client roles.
 */

const inventory = require('../repositories/service-inventory');
const keycloakAdmin = require('../centre/keycloak-admin');
const { capabilities } = require('../centre/access-model');
const { certificateStatus, isPlatformManaged } = require('../centre/cert-status');
const { readCertificate } = require('../centre/tls-check');
const { logRefusal } = require('../middleware/centre-auth');
const { serverError } = require('../helpers/response');
const { raced } = require('../helpers/etag-write');
const { auditEvent } = require('../utils/audit');
const { logger } = require('../utils/logger');

const RENEWAL_STATUSES = ['NONE', 'TICKET_CREATED', 'ORDERED', 'PLANNED'];
const CHECK_LIMIT = 10;
const CHECK_WINDOW_MS = 60 * 1000;
const URL_MAX = 500;
const COMMENTS_MAX = 2000;

const fail = (res, status, error) => res.status(status).json({ error });

const urlView = row => ({
  id: row.id,
  appName: row.appName,
  environment: row.environment,
  url: row.url,
  certificateId: row.certificateId || null,
  isActive: row.isActive
});

const certView = row => ({
  id: row.id,
  origin: row.origin,
  host: row.host,
  port: row.port,
  status: certificateStatus(row),
  expiresAt: row.expiresAt || null,
  issuer: row.issuer || null,
  checkError: row.checkError || null,
  lastChecked: row.lastChecked || null,
  isPlatformManaged: isPlatformManaged(row.host),
  ticketReference: row.ticketReference || null,
  renewalStatus: row.renewalStatus || 'NONE',
  renewalComments: row.renewalComments || null
});

/** Trimmed text of 1 to `max` characters, else null. */
function text(value, max) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed && trimmed.length <= max ? trimmed : null;
}

/** An absolute http or https URL, trimmed, else null: links open in the browser. */
function webUrl(value) {
  const url = text(value, URL_MAX);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname ? url : null;
  } catch {
    return null;
  }
}

/** The renewal fields in the body, blanks stored as null; `{ error }` when one is invalid. */
function renewalFields(body) {
  const fields = {};
  for (const key of ['ticketReference', 'renewalComments']) {
    if (!(key in body)) continue;
    const value = body[key];
    if (value !== null && typeof value !== 'string') return { error: `${key} must be text or null.` };
    fields[key] = value === null ? null : value.trim() || null;
  }
  if (fields.ticketReference && fields.ticketReference.length > 50) {
    return { error: 'ticketReference is at most 50 characters.' };
  }
  // EPIC.centre stores comments as unbounded text; this cap keeps a row far under the Cosmos item limit.
  if (fields.renewalComments && fields.renewalComments.length > COMMENTS_MAX) {
    return { error: `renewalComments is at most ${COMMENTS_MAX} characters.` };
  }
  if ('renewalStatus' in body) {
    if (!RENEWAL_STATUSES.includes(body.renewalStatus)) {
      return { error: `renewalStatus must be one of ${RENEWAL_STATUSES.join(', ')}.` };
    }
    fields.renewalStatus = body.renewalStatus;
  }
  return { fields };
}

/** Per caller and per Function instance: DEMI has no shared limiter (C13). */
function checkLimiter(clock) {
  const recent = new Map();
  return (sub) => {
    const now = clock();
    const kept = (recent.get(sub) || []).filter(at => now - at < CHECK_WINDOW_MS);
    const allowed = kept.length < CHECK_LIMIT;
    if (allowed) kept.push(now);
    recent.set(sub, kept);
    return allowed;
  };
}

/** Tests pass a fake certificate reader, role lookup and clock. */
function createInventoryController({
  readCert = readCertificate,
  clientRoles = sub => keycloakAdmin.userClientRoles(sub),
  clock = () => Date.now()
} = {}) {
  const takeCheck = checkLimiter(clock);

  /** Answers the refusal and returns false unless the caller holds `capability`. */
  async function permitted(req, res, route, capability) {
    if (!keycloakAdmin.isConfigured('read')) {
      fail(res, 503, 'Centre access lookups are not configured.');
      return false;
    }
    let roles;
    try {
      roles = await clientRoles(String(req.user.sub));
    } catch (err) {
      // keycloak-admin logs its own failures, which carry a status.
      if (err.status === undefined) logger.error(`[demi-api] centre ${route} role lookup failed`, { error: err.message, stack: err.stack });
      fail(res, 502, 'Could not read your access from Keycloak.');
      return false;
    }
    if (capabilities([], roles).includes(capability)) return true;
    logRefusal(route, req.user, 'role');
    fail(res, 403, 'Forbidden.');
    return false;
  }

  const handler = (route, capability, run) => async (req, res) => {
    try {
      if (!(await permitted(req, res, route, capability))) return res;
      return await run(req, res, String(req.user.sub));
    } catch (err) {
      if (raced(err)) return fail(res, 409, 'This row was changed by someone else. Reload and try again.');
      return serverError(res, err, `[demi-api] centre ${route} failed`);
    }
  };

  const listUrls = handler('application-urls', 'ssl-view', async (req, res) =>
    res.json((await inventory.listActiveUrls()).map(urlView)));

  const createUrl = handler('application-urls', 'ssl-edit', async (req, res, sub) => {
    const body = req.body || {};
    const appName = text(body.appName, 100);
    const environment = text(body.environment, 50);
    const url = webUrl(body.url);
    if (!appName) return fail(res, 400, 'appName is required, up to 100 characters.');
    if (!environment) return fail(res, 400, 'environment is required, up to 50 characters.');
    if (!url) return fail(res, 400, `url must be an absolute http or https URL, up to ${URL_MAX} characters.`);

    const env = environment.toUpperCase();
    const sameApp = await inventory.activeUrlsForApp(appName);
    // The first spelling stays, so the app's URLs keep one group.
    const name = sameApp.length ? sameApp[0].appName : appName;
    let row;
    try {
      row = await inventory.createUrl({ appName: name, environment: env, url, createdBy: sub });
    } catch (err) {
      if (err.code !== inventory.SLOT_TAKEN) throw err;
      return fail(res, 409, `${name} already has a ${env} URL. Edit that one instead.`);
    }
    auditEvent(req, { action: 'centre.url.create', targetType: 'applicationUrl', targetId: row.id, detail: { appName: name, environment: env } });
    return res.status(201).json(urlView(row));
  });

  const updateUrl = handler('application-urls', 'ssl-edit', async (req, res, sub) => {
    const url = webUrl((req.body || {}).url);
    if (!url) return fail(res, 400, `url must be an absolute http or https URL, up to ${URL_MAX} characters.`);
    const row = await inventory.getActiveUrl(req.params.id);
    if (!row) return fail(res, 404, 'URL not found.');
    const saved = await inventory.updateUrl(row, url, sub);
    auditEvent(req, { action: 'centre.url.update', targetType: 'applicationUrl', targetId: row.id, detail: { certificateId: saved.certificateId } });
    return res.json(urlView(saved));
  });

  const deleteUrl = handler('application-urls', 'ssl-edit', async (req, res, sub) => {
    const row = await inventory.getActiveUrl(req.params.id);
    if (!row) return fail(res, 404, 'URL not found.');
    await inventory.deactivateUrl(row, sub);
    auditEvent(req, { action: 'centre.url.delete', targetType: 'applicationUrl', targetId: row.id });
    return res.status(204).send('');
  });

  const listCertificates = handler('ssl-certificates', 'ssl-view', async (req, res) =>
    res.json((await inventory.listCertificatesInUse()).map(certView)));

  const updateRenewal = handler('ssl-certificates', 'ssl-edit', async (req, res, sub) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(res, 400, 'A JSON object is required.');
    const { fields, error } = renewalFields(body);
    if (error) return fail(res, 400, error);
    const cert = await inventory.getCertificateInUse(req.params.id);
    if (!cert) return fail(res, 404, 'Certificate not found.');
    const saved = await inventory.save({ ...cert, ...fields, updatedAt: new Date().toISOString(), updatedBy: sub });
    auditEvent(req, { action: 'centre.cert.renewal', targetType: 'sslCertificate', targetId: cert.id, detail: { fields: Object.keys(fields), renewalStatus: saved.renewalStatus } });
    return res.json(certView(saved));
  });

  // Sends no mail; the timer job owns notices.
  const checkCertificate = handler('ssl-certificates', 'ssl-edit', async (req, res, sub) => {
    if (!takeCheck(sub)) {
      res.set('Retry-After', String(CHECK_WINDOW_MS / 1000));
      return fail(res, 429, `At most ${CHECK_LIMIT} checks a minute. Try again shortly.`);
    }
    const cert = await inventory.getCertificateInUse(req.params.id);
    if (!cert) return fail(res, 404, 'Certificate not found.');
    const reading = await readCert(cert.host, cert.port);
    const saved = await inventory.recordCertificateCheck(cert, reading);
    const view = certView(saved);
    auditEvent(req, { action: 'centre.cert.check', targetType: 'sslCertificate', targetId: cert.id, detail: { status: view.status } });
    return res.json(view);
  });

  return { listUrls, createUrl, updateUrl, deleteUrl, listCertificates, updateRenewal, checkCertificate };
}

module.exports = { createInventoryController, ...createInventoryController() };
