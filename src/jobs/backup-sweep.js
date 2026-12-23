'use strict';

/**
 * Copies originals the archive lacks, so the PDF title gate finds them. The recent pass reads rows
 * changed in the last 2 hours; the full pass reads every row and compares a name listing.
 */

const config = require('../config');
const documents = require('../repositories/documents');
const { systemAccess } = require('../helpers/access-sql');
const { selectWhere, fetchAll } = require('../repositories/_sql');
const { logger } = require('../utils/logger');
const { mapLimit } = require('../utils/worker-pool');
const azureBlob = require('../storage/azureBlob');
const { azureSource } = require('../storage/store-sync');
const {
  ACCOUNT_NAME, BLOCK_SIZE, Mismatch, copyOne, defaultContainers, defaultSource, errText, redact, withBackoff
} = require('../scripts/backup-originals');

const TAG = '[backup-sweep]';
const RECENT_WINDOW_S = 2 * 60 * 60;
// Under the 5-minute tick and the 30-minute functionTimeout (host.json), leaving room for the copy in progress.
const BUDGET_MS = { recent: 4 * 60 * 1000, full: 25 * 60 * 1000 };
const CONCURRENCY = 4;
const MAX_REPORTED = 20;

function rowsSpec(since) {
  return selectWhere({
    access: systemAccess(),
    partitionField: documents.PARTITION_FIELD,
    criteria: [
      { clause: "IS_STRING(c.s3Key) AND c.s3Key != ''", params: [] },
      since === undefined ? null : { clause: 'c._ts >= @since', params: [{ name: '@since', value: since }] }
    ],
    select: 'c.id, c.s3Key, c.pdfTitle'
  });
}

/** The title worker may have rewritten this file, so the stored bytes may differ from the original. */
function isHeld(row) {
  const record = row.pdfTitle;
  if (!record || typeof record !== 'object') return false;
  if (record.lease || record.inFlight) return true;
  // A record made for another key belongs to a replaced file, as baseRecord in the controller reads it.
  return record.sourceKey === row.s3Key && (record.status === 'titled' || record.status === 'needs-review');
}

/** One entry per key: rows can share a stored file, and one held row holds the file. */
function entriesFor(rows) {
  const byKey = new Map();
  for (const row of rows) {
    const entry = byKey.get(row.s3Key) || { key: row.s3Key, documentIds: [], held: false };
    entry.documentIds.push(row.id);
    entry.held = entry.held || isHeld(row);
    byKey.set(row.s3Key, entry);
  }
  return [...byKey.values()];
}

function defaultOriginals() {
  if (!ACCOUNT_NAME.test(config.backupAccount) || !config.backupContainer) {
    throw new Error(`${TAG} BACKUP_ACCOUNT and BACKUP_CONTAINER must be set`);
  }
  return defaultContainers(config.backupAccount)(config.backupContainer);
}

/** The primary store as the copy source, and its bucket or container name for the archive metadata. */
function primarySource() {
  if (config.storageBackend === 'azure') {
    return { source: azureSource(azureBlob.getContainerClient()), bucket: config.azureStorageContainer };
  }
  // Blob names are the recorded s3Key, read from the bucket as is.
  if (config.storageBackend !== 'minio' || config.minioKeyPrefix) {
    throw new Error(`${TAG} needs STORAGE_BACKEND=azure, or minio with an empty MINIO_KEY_PREFIX`);
  }
  return { source: defaultSource(), bucket: config.minioBucket };
}

/** The alert parses `failed=` from this line and counts its absence as a failure, so it ends in `failed`. */
function summaryLine(c) {
  return `${TAG} pass=${c.pass} rows=${c.rows} keys=${c.keys} deferred=${c.deferred} copied=${c.copied} ` +
    `present=${c.present} held=${c.held} missingInSource=${c.missingInSource} mismatch=${c.mismatch} failed=${c.failed}`;
}

async function listNames(originals) {
  const names = new Set();
  for await (const item of originals.listBlobsFlat()) names.add(item.name);
  return names;
}

/**
 * @param {{full?: boolean}} opts  full: every row against a name listing; else rows changed lately
 * @param {object} [deps] test seam: {readRows, source, originals, bucket, now, sleep, budgetMs, concurrency}
 */
async function run({ full = false } = {}, deps = {}) {
  const pass = full ? 'full' : 'recent';
  const now = deps.now || (() => new Date());
  const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const readRows = deps.readRows || (spec => fetchAll(documents.CONTAINER, spec));
  const budgetMs = deps.budgetMs ?? BUDGET_MS[pass];
  const originals = deps.originals || defaultOriginals();
  const { source, bucket } = deps.source ? deps : primarySource();
  const ctx = { originals, source, bucket, live: true, blockSize: BLOCK_SIZE, now };

  const started = now().getTime();
  const rows = await readRows(rowsSpec(full ? undefined : Math.floor(started / 1000) - RECENT_WINDOW_S));
  const entries = entriesFor(rows);
  const listed = full ? await listNames(originals) : null;
  const summary = { copied: 0, present: 0, held: 0, missingInSource: 0, mismatch: 0, failed: 0, deferred: 0 };
  const held = [];
  const failures = [];

  await mapLimit(entries, deps.concurrency || CONCURRENCY, async (entry) => {
    if (listed && listed.has(entry.key)) { summary.present++; return; }
    if (now().getTime() - started >= budgetMs) { summary.deferred++; return; }
    try {
      if (entry.held) {
        const exists = await withBackoff(() => originals.getBlockBlobClient(entry.key).exists(), sleep);
        if (exists) summary.present++;
        else { summary.held++; held.push(entry.key); }
        return;
      }
      const { outcome } = await withBackoff(() => copyOne(ctx, entry), sleep);
      summary[outcome]++;
    } catch (err) {
      if (err instanceof Mismatch) summary.mismatch++;
      summary.failed++;
      if (failures.length < MAX_REPORTED) failures.push(`${entry.key}: ${redact(errText(err))}`);
    }
  });

  logger.info(summaryLine({ pass, rows: rows.length, keys: entries.length, ...summary }));
  if (held.length) {
    logger.error(`${TAG} held, not copied: the stored file may carry a title: ${held.slice(0, MAX_REPORTED).join(' | ')}`);
  }
  if (failures.length) logger.error(`${TAG} first ${failures.length} failures: ${failures.join(' | ')}`);
  return summary;
}

module.exports = { run, summaryLine };
