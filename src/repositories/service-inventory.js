'use strict';

/**
 * Partition `/kind`: `url:<id>` rows, one `cert:<host>:<port>` row per https origin (none for http),
 * a `slot` row per active URL's app and environment, so only one is active, a `notice` row per notice
 * sent, and the `lease` row the timer run holds.
 */

const crypto = require('node:crypto');
const cosmos = require('../db/cosmos-nosql');
const { recordCheck } = require('../centre/cert-status');
const { readCertificate } = require('../centre/tls-check');
const { writeGuarded, raced } = require('../helpers/etag-write');
const { logger } = require('../utils/logger');

const CONTAINER = 'serviceInventory';
const KIND = Object.freeze({ URL: 'url', CERT: 'cert', SLOT: 'slot', NOTICE: 'notice', LEASE: 'lease' });
const LEASE_ID = 'ssl-run';
/** `err.code` from createUrl when the app and environment already have an active URL. */
const SLOT_TAKEN = 'SLOT_TAKEN';
// Far longer than a claim plus one URL write, so a live claim is never taken over.
const SLOT_STALE_MS = 60 * 1000;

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
 * Every active URL, ordered by app, environment, then first created. Callers filter this list
 * rather than query per app: the inventory is a few hundred rows at most.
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

/** Hashed because staff type the app name, and an id may not hold `/`, `?`, `#` or more than 255 characters. */
function slotId(appName, environment) {
  const key = `${String(appName).toLowerCase()}\n${String(environment).toUpperCase()}`;
  return `slot:${crypto.createHash('sha256').update(key).digest('hex')}`;
}

const slotTaken = () => Object.assign(new Error('the app and environment already have an active URL'), { code: SLOT_TAKEN });

/** True when no active URL holds the slot and its claim is old: a crash or a failed release left it. */
async function abandoned(slot) {
  if (Date.now() - Date.parse(slot.claimedAt) < SLOT_STALE_MS) return false;
  return !(await getActiveUrl(slot.urlId));
}

/** Create the slot row; throws `SLOT_TAKEN` while another active URL holds it. */
async function claimSlot(slot) {
  try {
    return stored(await cosmos.create(CONTAINER, slot));
  } catch (err) {
    if (!raced(err)) throw err;
  }
  const held = await cosmos.readItem(CONTAINER, slot.id, KIND.SLOT);
  if (held && !(await abandoned(held))) throw slotTaken();
  try {
    return stored(held
      ? await cosmos.replace(CONTAINER, slot.id, KIND.SLOT, slot, held._etag)
      : await cosmos.create(CONTAINER, slot));
  } catch (err) {
    if (raced(err)) throw slotTaken();
    throw err;
  }
}

/** Remove the slot when `urlId` still holds it. */
async function releaseSlot(urlId, appName, environment) {
  const held = await cosmos.readItem(CONTAINER, slotId(appName, environment), KIND.SLOT);
  if (held && held.urlId === urlId) await cosmos.remove(CONTAINER, held.id, KIND.SLOT, { etag: held._etag });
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
    if (!raced(err)) throw err;
    return cosmos.readItem(CONTAINER, origin.id, KIND.CERT);
  }
}

/**
 * Add a URL row and its certificate. `id` defaults to `url:<uuid>`; the import passes `url:<EPIC.centre id>`.
 * An active URL first claims its app and environment slot: throws `code` SLOT_TAKEN when another holds it.
 */
async function createUrl({ id, appName, environment, url, isActive = true, createdAt, createdBy = null }) {
  const at = createdAt ? new Date(createdAt) : new Date();
  const urlId = id || `url:${crypto.randomUUID()}`;
  if (isActive) {
    await claimSlot({
      id: slotId(appName, environment),
      kind: KIND.SLOT,
      urlId,
      appName,
      environment,
      claimedAt: new Date().toISOString()
    });
  }
  try {
    const cert = await findOrCreateCertificate(url, at);
    return stored(await cosmos.create(CONTAINER, {
      id: urlId,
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
  } catch (err) {
    if (isActive) {
      await releaseSlot(urlId, appName, environment).catch(releaseErr =>
        logger.warn(`[demi-api] centre inventory slot release failed url=${urlId}`, { error: releaseErr.message, stack: releaseErr.stack }));
    }
    throw err;
  }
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

/** Never deletes the URL: the row stays, inactive, for history. Its slot is freed. */
async function deactivateUrl(row, updatedBy) {
  const saved = await save({ ...row, isActive: false, updatedAt: new Date().toISOString(), updatedBy });
  await releaseSlot(row.id, row.appName, row.environment);
  return saved;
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

/** Store a `readCertificate` result. After a concurrent write the row is re-read and the result applied again. */
async function recordCertificateCheck(cert, reading, now = new Date()) {
  const saved = await writeGuarded({
    existing: cert,
    reread: () => cosmos.readItem(CONTAINER, cert.id, KIND.CERT),
    attempt: current => save(recordCheck(current, reading, now))
  });
  if (saved.status === 'conflict') throw Object.assign(new Error(`${cert.id} kept changing`), { code: 412 });
  return saved;
}

/** Handshake with the certificate's origin and store what it read. */
async function checkCertificate(cert, readCert = readCertificate, now = new Date()) {
  return recordCertificateCheck(cert, await readCert(cert.host, cert.port), now);
}

/** True when `holder` now holds the run lease until `now + ms`; false while another holder's lease is live. */
async function takeLease(holder, ms, now = new Date()) {
  const lease = { id: LEASE_ID, kind: KIND.LEASE, holder, expiresAt: new Date(now.getTime() + ms).toISOString() };
  const held = await cosmos.readItem(CONTAINER, LEASE_ID, KIND.LEASE);
  if (held && Date.parse(held.expiresAt) > now.getTime()) return false;
  try {
    stored(held ? await cosmos.replace(CONTAINER, LEASE_ID, KIND.LEASE, lease, held._etag) : await cosmos.create(CONTAINER, lease));
    return true;
  } catch (err) {
    if (raced(err)) return false;
    throw err;
  }
}

/** Drop the lease when `holder` still holds it. */
async function releaseLease(holder) {
  const held = await cosmos.readItem(CONTAINER, LEASE_ID, KIND.LEASE);
  if (held && held.holder === holder) await cosmos.remove(CONTAINER, LEASE_ID, KIND.LEASE, { etag: held._etag });
}

async function noticeSent(id) {
  return Boolean(await cosmos.readItem(CONTAINER, id, KIND.NOTICE));
}

/** Log a sent notice; a 409 means a row is already there, which is the same result. */
async function recordNotice(row) {
  try {
    await cosmos.create(CONTAINER, { ...row, kind: KIND.NOTICE });
  } catch (err) {
    if (!raced(err)) throw err;
  }
}

module.exports = {
  CONTAINER,
  KIND,
  SLOT_TAKEN,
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
  recordCertificateCheck,
  checkCertificate,
  takeLease,
  releaseLease,
  noticeSent,
  recordNotice
};
