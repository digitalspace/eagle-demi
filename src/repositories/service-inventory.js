'use strict';

/**
 * The eagle-centre service inventory: partition `/kind`. Application URLs are `url:<id>` rows; each
 * https origin has one `cert:<host>:<port>` row that every URL on it shares. http URLs have none.
 */

const crypto = require('node:crypto');
const cosmos = require('../db/cosmos-nosql');
const { recordCheck } = require('../centre/cert-status');

const CONTAINER = 'serviceInventory';
const KIND = Object.freeze({ URL: 'url', CERT: 'cert' });

const statusOf = err => err && (err.code || err.statusCode);

function stored(row) {
  if (!row) throw new Error(`${CONTAINER} container not configured`);
  return row;
}

/** `{ id, origin, host, port }` for an https URL, else null. The host is lower case. */
function parseOrigin(url) {
  let parsed;
  try {
    parsed = new URL(String(url || '').trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) return null;
  const host = parsed.hostname.toLowerCase();
  const port = Number(parsed.port) || 443;
  return { id: `cert:${host}:${port}`, origin: `https://${host}:${port}`, host, port };
}

const byCreated = (a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''));

/**
 * Every active URL, ordered by app, environment, then first created.
 * ponytail: whole list per lookup; query per app once the inventory passes a few hundred rows.
 */
async function listActiveUrls() {
  const { items } = await cosmos.query(CONTAINER, {
    query: 'SELECT * FROM c WHERE c.isActive = true',
    parameters: []
  }, { partitionKey: KIND.URL });
  return items.sort((a, b) => a.appName.toLowerCase().localeCompare(b.appName.toLowerCase()) ||
    a.environment.localeCompare(b.environment) || byCreated(a, b));
}

/** The app's active URLs, its name matched case-insensitively, first created first. */
async function activeUrlsForApp(appName) {
  const wanted = String(appName).toLowerCase();
  return (await listActiveUrls()).filter(row => row.appName.toLowerCase() === wanted).sort(byCreated);
}

async function getActiveUrl(id) {
  if (!String(id).startsWith('url:')) return null;
  const row = await cosmos.readItem(CONTAINER, id, KIND.URL);
  return row && row.isActive ? row : null;
}

/** The origin's certificate row, added when new; null for a URL that is not https. */
async function findOrCreateCertificate(url, now = new Date()) {
  const origin = parseOrigin(url);
  if (!origin) return null;
  try {
    return stored(await cosmos.create(CONTAINER, {
      ...origin,
      kind: KIND.CERT,
      expiresAt: null,
      issuer: null,
      subject: null,
      serialNumber: null,
      fingerprintSha256: null,
      checkError: null,
      lastChecked: null,
      failingSince: null,
      ticketReference: null,
      renewalStatus: 'NONE',
      renewalComments: null,
      createdAt: now.toISOString()
    }));
  } catch (err) {
    if (statusOf(err) !== 409) throw err;
    return cosmos.readItem(CONTAINER, origin.id, KIND.CERT);
  }
}

/**
 * Add a URL row and its certificate. `id` defaults to `url:<uuid>`; the import passes `url:<EPIC.centre id>`.
 * The one-active-per-app-and-environment rule is the caller's.
 */
async function createUrl({ id, appName, environment, url, isActive = true, createdAt, createdBy = null }) {
  const at = createdAt ? new Date(createdAt) : new Date();
  const cert = await findOrCreateCertificate(url, at);
  return stored(await cosmos.create(CONTAINER, {
    id: id || `url:${crypto.randomUUID()}`,
    kind: KIND.URL,
    appName,
    environment,
    url,
    certificateId: cert ? cert.id : null,
    isActive,
    createdAt: at.toISOString(),
    createdBy,
    updatedAt: null,
    updatedBy: null
  }));
}

/** Replace a row read earlier; a write in between makes this throw 412. */
async function save(row) {
  return stored(await cosmos.replace(CONTAINER, row.id, row.kind, row, row._etag));
}

/** Point the URL at `url`, moving it to the new origin's certificate. */
async function updateUrl(row, url, updatedBy) {
  const cert = await findOrCreateCertificate(url);
  return save({ ...row, url, certificateId: cert ? cert.id : null, updatedAt: new Date().toISOString(), updatedBy });
}

/** Never deletes: the row stays, inactive, for history. */
async function deactivateUrl(row, updatedBy) {
  return save({ ...row, isActive: false, updatedAt: new Date().toISOString(), updatedBy });
}

async function certificatesByIds(ids) {
  if (!ids.length) return [];
  const { items } = await cosmos.query(CONTAINER, {
    query: 'SELECT * FROM c WHERE ARRAY_CONTAINS(@ids, c.id)',
    parameters: [{ name: '@ids', value: ids }]
  }, { partitionKey: KIND.CERT });
  return items;
}

/** Certificates at least one active URL uses, by host then port. */
async function listCertificatesInUse() {
  const ids = [...new Set((await listActiveUrls()).map(row => row.certificateId).filter(Boolean))];
  const certs = await certificatesByIds(ids);
  return certs.sort((a, b) => a.host.localeCompare(b.host) || a.port - b.port);
}

/** The certificate when an active URL uses it, else null. */
async function getCertificateInUse(id) {
  if (!String(id).startsWith('cert:')) return null;
  const active = await listActiveUrls();
  if (!active.some(row => row.certificateId === id)) return null;
  return cosmos.readItem(CONTAINER, id, KIND.CERT);
}

/** Store a `readCertificate` result. A concurrent write is re-read and the result applied once more. */
async function recordCertificateCheck(cert, reading, now = new Date()) {
  try {
    return await save(recordCheck(cert, reading, now));
  } catch (err) {
    if (statusOf(err) !== 412) throw err;
    const fresh = await cosmos.readItem(CONTAINER, cert.id, KIND.CERT);
    if (!fresh) throw err;
    return save(recordCheck(fresh, reading, now));
  }
}

module.exports = {
  CONTAINER,
  KIND,
  parseOrigin,
  listActiveUrls,
  activeUrlsForApp,
  getActiveUrl,
  findOrCreateCertificate,
  createUrl,
  updateUrl,
  deactivateUrl,
  save,
  listCertificatesInUse,
  getCertificateInUse,
  recordCertificateCheck
};
