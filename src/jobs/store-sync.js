'use strict';

/**
 * Keeps the NRS bucket and the Azure documents container full copies of each other. The recent pass
 * syncs the keys of rows changed in the last 2 hours; the full pass lists both stores and every record.
 */

const config = require('../config');
const documents = require('../repositories/documents');
const { systemAccess } = require('../helpers/access-sql');
const { selectWhere, fetchAll } = require('../repositories/_sql');
const { enqueueExtraction } = require('../extraction/enqueue');
const { createBlobClientFor } = require('../storage/azureBlob');
const { backupKeyFor } = require('../storage');
const sync = require('../storage/store-sync');
const { clientFor } = require('../scripts/backfill-objects');
const { errText, redact, withBackoff } = require('../scripts/backup-originals');
const { logger } = require('../utils/logger');
const { mapLimit } = require('../utils/worker-pool');
const minio = require('../storage/minio');

const TAG = '[store-sync]';
const RECENT_WINDOW_S = 2 * 60 * 60;
// Under the 5-minute tick and the 30-minute functionTimeout (host.json), leaving room for the copy in progress.
const BUDGET_MS = { recent: 4 * 60 * 1000, full: 25 * 60 * 1000 };
const CONCURRENCY = 4;
const MAX_REPORTED = 20;
const MAX_ORIGINALS_REMOVED = 5;
const COUNTERS = [
  'present', 'toAzure', 'toNrs', 'nrsDeleted', 'nrsRemoved', 'originalsRemoved', 'azureRemoved', 'conflict', 'held',
  'noMd5', 'deferred', 'failed'
];
// pdfTitle for the lease guard; the rest are what the enqueue skip rules read.
const ROW_FIELDS = ['id', 'projectId', 's3Key', 'pdfTitle', 'documentSource', 'scanStatus', 'isDeleted', 'contentExtracted'];

function rowsSpec(since) {
  return selectWhere({
    access: systemAccess(),
    partitionField: documents.PARTITION_FIELD,
    criteria: [
      { clause: "IS_STRING(c.s3Key) AND c.s3Key != ''", params: [] },
      since === undefined ? null : { clause: 'c._ts >= @since', params: [{ name: '@since', value: since }] }
    ],
    select: ROW_FIELDS.map(field => `c.${field}`).join(', ')
  });
}

// No access filter: `rowsSpec` leaves sealed rows out, and a row nobody may read still owns its file.
const rowByKeySpec = key => ({
  query: 'SELECT c.id FROM c WHERE c.s3Key = @key', parameters: [{ name: '@key', value: key }]
});

/** The title worker is between lease and commit, so the stored bytes may be about to change. */
const isHeld = row => Boolean(row.pdfTitle && typeof row.pdfTitle === 'object' &&
  (row.pdfTitle.lease || row.pdfTitle.inFlight));

/** Rows by stored key, and the held keys: a held original holds its backup key too. */
function indexRows(rows) {
  const byKey = new Map();
  const held = new Set();
  for (const row of rows) {
    if (!byKey.has(row.s3Key)) byKey.set(row.s3Key, []);
    byKey.get(row.s3Key).push(row);
    if (isHeld(row)) {
      held.add(row.s3Key);
      held.add(backupKeyFor(row.s3Key));
    }
  }
  return { byKey, held };
}

/** Each row's key, then its backup key once the row has a title record; backup keys are not rows. */
function recentEntries(rows) {
  const keys = new Set();
  for (const row of rows) {
    keys.add(row.s3Key);
    if (row.pdfTitle) keys.add(backupKeyFor(row.s3Key));
  }
  return [...keys].map(key => ({ key }));
}

/** One entry per key on either store or in the records, with what each listing read (null = missing). */
async function listedEntries(ctx, summary) {
  const entries = new Map();
  const known = key => {
    if (!entries.has(key)) entries.set(key, { key, known: { azure: null, nrs: null, record: null } });
    return entries.get(key).known;
  };
  for await (const o of sync.timed(ctx.nrs.listObjects(), ctx.timeoutMs, 'NRS list')) {
    if (!o.name || sync.isSkipped(o.name)) continue;
    summary.nrsObjects++;
    summary.nrsBytes += o.size;
    known(o.name).nrs = sync.nrsStat(o.size, o.etag);
  }
  for await (const item of ctx.docs.listBlobsFlat()) {
    if (sync.isSkipped(item.name)) continue;
    summary.azureObjects++;
    summary.azureBytes += item.properties.contentLength;
    known(item.name).azure = sync.azureStat(item.properties, item.versionId);
  }
  for await (const item of ctx.state.listBlobsFlat({ includeMetadata: true })) {
    known(item.name).record = sync.recordFrom(item.metadata);
  }
  return [...entries.values()];
}

/** The NRS bucket through the minio backend, plus a listing, whatever STORAGE_BACKEND says. */
function nrsStore() {
  const lister = clientFor(config.minioHost, config.minioPort, config.minioSsl, config.minioAccess, config.minioSecret);
  return { ...minio, listObjects: () => lister.listObjectsV2(config.minioBucket, '', true) };
}

/** Whether the settings the sync needs are set. Blob names are the recorded s3Key, so NRS keys carry no prefix. */
function configured() {
  return Boolean(config.azureStorageAccount && config.azureStorageContainer && config.storeSyncStateContainer &&
    !config.minioKeyPrefix);
}

function defaultStores() {
  const { azureStorageAccount: account, azureStorageContainer: container, storeSyncStateContainer: stateName } = config;
  if (!configured()) {
    throw new Error(`${TAG} needs AZURE_STORAGE_ACCOUNT, AZURE_STORAGE_CONTAINER, STORE_SYNC_STATE_CONTAINER ` +
      'and an empty MINIO_KEY_PREFIX');
  }
  return {
    docs: createBlobClientFor(account, { container }).getContainerClient(),
    state: createBlobClientFor(account, { container: stateName }).getContainerClient(),
    nrs: nrsStore()
  };
}

/** What `syncKey` reads; `deps` stores replace the configured ones. */
function contextFor(deps = {}) {
  const stores = deps.docs ? { docs: deps.docs, state: deps.state, nrs: deps.nrs } : defaultStores();
  return {
    ...stores, backend: deps.backend || config.storageBackend, bucket: config.minioBucket,
    timeoutMs: deps.timeoutMs || sync.NRS_TIMEOUT_MS, copyTimeoutMs: deps.copyTimeoutMs || sync.NRS_COPY_TIMEOUT_MS
  };
}

/** A missing container reads as one with every blob gone. */
async function requireContainers({ docs, state }) {
  for (const [name, container] of [['documents', docs], ['sync-state', state]]) {
    if (!(await container.exists())) throw new Error(`the ${name} container does not exist`);
  }
}

/**
 * Whether a pass may delete the NRS original at a key gone from Azure: never while a document row names
 * the key, and it throws once the pass has used its deletes.
 */
function removalGuard(env, readRows) {
  const removed = new Set();
  return async (key) => {
    if (env.byKey.has(key) || (await readRows(rowByKeySpec(key))).length) {
      logger.warn(`${TAG} ${key} is gone from Azure but a document row names it: copying it back from NRS`);
      return false;
    }
    // Counted before the delete, since several keys run at once, and by key, since a throttled one is tried again.
    if (!removed.has(key) && removed.size >= MAX_ORIGINALS_REMOVED) {
      throw new Error(`no document row names it, but this pass already deleted ${MAX_ORIGINALS_REMOVED} originals from NRS`);
    }
    removed.add(key);
    env.summary.originalsRemoved = removed.size;
    return true;
  };
}

/** The alert reads `failed=` and `conflict=` from this line. */
function summaryLine(s) {
  const fields = ['rows', 'keys', 'nrsObjects', 'nrsBytes', 'azureObjects', 'azureBytes', ...COUNTERS];
  return `${TAG} pass=${s.pass} ${fields.map(f => `${f}=${s[f]}`).join(' ')}`;
}

/** Extraction may have fetched before the blob landed and found nothing, so it is asked again. */
async function queueExtraction(env, key) {
  for (const row of env.byKey.get(key) || []) {
    if (row.contentExtracted !== true) await env.enqueue(row, 'store-sync');
  }
}

async function syncEntry(ctx, env, entry) {
  const { summary } = env;
  if (sync.isSkipped(entry.key)) return;
  if (env.now().getTime() - env.started >= env.budgetMs) { summary.deferred++; return; }
  if (env.held.has(entry.key)) { summary.held++; return; }
  try {
    const { outcome, noMd5 } = await withBackoff(() => sync.syncKey(ctx, entry.key, entry.known), env.sleep);
    if (noMd5) summary.noMd5++;
    if (outcome !== 'none') summary[outcome]++;
    if (outcome === 'conflict' && env.conflicts.length < MAX_REPORTED) env.conflicts.push(entry.key);
    if (outcome === 'toAzure') await queueExtraction(env, entry.key);
  } catch (err) {
    summary.failed++;
    if (env.failures.length < MAX_REPORTED) env.failures.push(`${entry.key}: ${redact(errText(err))}`);
  }
}

/**
 * @param {{full?: boolean}} opts  full: list both stores and the records; else rows changed lately
 * @param {object} [deps] test seam: {readRows, docs, state, nrs, backend, enqueueExtraction, now, sleep,
 *   budgetMs, concurrency, timeoutMs, copyTimeoutMs}
 */
async function run({ full = false } = {}, deps = {}) {
  const pass = full ? 'full' : 'recent';
  const now = deps.now || (() => new Date());
  const readRows = deps.readRows || (spec => fetchAll(documents.CONTAINER, spec));
  const ctx = contextFor(deps);
  const summary = { pass, rows: 0, keys: 0, nrsObjects: 0, nrsBytes: 0, azureObjects: 0, azureBytes: 0 };
  for (const counter of COUNTERS) summary[counter] = 0;
  const env = {
    summary, now, started: now().getTime(), budgetMs: deps.budgetMs ?? BUDGET_MS[pass],
    sleep: deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms))),
    enqueue: deps.enqueueExtraction || enqueueExtraction, conflicts: [], failures: []
  };

  ctx.mayRemoveOriginal = removalGuard(env, readRows);

  try {
    await requireContainers(ctx);
    const rows = await readRows(rowsSpec(full ? undefined : Math.floor(env.started / 1000) - RECENT_WINDOW_S));
    Object.assign(env, indexRows(rows));
    const entries = full ? await listedEntries(ctx, summary) : recentEntries(rows);
    summary.rows = rows.length;
    summary.keys = entries.length;
    await mapLimit(entries, deps.concurrency || CONCURRENCY, entry => syncEntry(ctx, env, entry));
  } catch (err) {
    // A failed read or listing ends the pass; the next tick tries again.
    summary.failed++;
    env.failures.push(redact(errText(err)));
  }

  logger.info(summaryLine(summary));
  if (env.conflicts.length) logger.error(`${TAG} both sides changed since the last sync, not copied: ${env.conflicts.join(' | ')}`);
  if (env.failures.length) logger.error(`${TAG} first ${env.failures.length} failures: ${env.failures.join(' | ')}`);
  return summary;
}

module.exports = { run, summaryLine, contextFor, configured };
