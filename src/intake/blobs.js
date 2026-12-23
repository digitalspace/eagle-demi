'use strict';

/**
 * Two identities on purpose: the app identity reads an `incoming` file only once Defender tagged it
 * clean (ABAC); only the quarantine identity handles the rest. Neither can write a tag.
 */

const config = require('../config');
const { createBlobClientFor } = require('../storage/azureBlob');
const { createCredential } = require('../utils/azure-credential');
const { MAX_SCAN_BYTES } = require('./decision');

const RESULT_TAG = 'Malware Scanning scan result';
const TIME_TAG = 'Malware Scanning scan time UTC';

let stagingClient;
let quarantineClient;

/** The app identity's view of `incoming`. */
function staging() {
  if (!stagingClient) {
    const { storageAccount, incomingContainer } = config.intake;
    stagingClient = createBlobClientFor(storageAccount, { container: incomingContainer });
  }
  return stagingClient;
}

/** The quarantine identity, `demi-intake-<env>`. */
function quarantineCredential() {
  const { quarantineClientId } = config.intake;
  if (!quarantineClientId) {
    throw new Error('[intake] INTAKE_QUARANTINE_CLIENT_ID is required to quarantine a file');
  }
  return createCredential({ ...process.env, AZURE_CLIENT_ID: quarantineClientId });
}

/** The quarantine identity's view of `incoming`. */
function quarantine() {
  if (!quarantineClient) {
    const { storageAccount, incomingContainer } = config.intake;
    quarantineClient = createBlobClientFor(storageAccount, { container: incomingContainer, credential: quarantineCredential() });
  }
  return quarantineClient;
}

/**
 * Move one upload from `incoming` to `destContainer` (default the intake quarantine container).
 * Returns the blob's properties, or null when there was nothing to move.
 */
async function moveToQuarantine(client, id, { destContainer = config.intake.quarantineContainer } = {}) {
  const stat = await client.statObject(id);
  if (!stat) return null;
  await client.copyObject(id, id, { destContainer, ifSourceEtag: stat.etag || undefined });
  await client.removeObject(id);
  return stat;
}

/** The tag named `name`, matched case-insensitively, as `{ key, value }`, or null. */
function findTag(tags, name) {
  const key = Object.keys(tags).find(k => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? null : { key, value: tags[key] };
}

/**
 * Defender's word on one upload, read as the quarantine identity: `missing`, `too-large`, `awaiting`,
 * `stale` (result older than the bytes) or `scanned` with `result` (`{ key, value }`) and `tags`.
 */
async function readScan(client, id) {
  const stat = await client.statObject(id);
  if (!stat) return { state: 'missing', stat: null };
  if (stat.size > MAX_SCAN_BYTES) return { state: 'too-large', stat };
  const tags = await client.getTags(id);
  const result = tags && findTag(tags, RESULT_TAG);
  if (!result) return { state: 'awaiting', stat };
  const time = findTag(tags, TIME_TAG);
  const scannedAt = Date.parse(time ? time.value : '');
  const blobAt = stat.lastModified ? new Date(stat.lastModified).getTime() : NaN;
  // A clean tag older than the bytes is for an overwritten upload; the new bytes get their own scan.
  if (!(scannedAt >= blobAt)) {
    return { state: 'stale', stat, result, tags, scanTime: time ? time.value : null, unreadable: Number.isNaN(scannedAt) };
  }
  return { state: 'scanned', stat, result, tags };
}

/** A read or copy pinned to the scanned etag found different bytes. */
const changedSinceScan = err => Boolean(err) && (err.statusCode === 412 || err.code === 'ConditionNotMet');

module.exports = { staging, quarantine, quarantineCredential, moveToQuarantine, readScan, changedSinceScan };
