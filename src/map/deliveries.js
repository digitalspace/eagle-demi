'use strict';

// Map deliveries: the upload link, the `mapSettle` tick (scan verdicts, timeouts, row cleanup, the
// narrowing check) and rebuilds from a kept delivery. Nothing reads a delivery before a clean verdict.

const crypto = require('node:crypto');
const readline = require('node:readline');
const { Readable } = require('node:stream');
const mapLayers = require('../repositories/map-layers');
const mapFeatures = require('../repositories/map-features');
const { mapBlobs: store, archiveKey } = require('./tile-grants');
const queueClient = require('../jobs/queue-client');
const { decide, monthBounds, UPLOAD_LINK_SECONDS } = require('../intake/decision');
const { changedSinceScan } = require('../intake/blobs');
const { logger } = require('../utils/logger');
const scan = require('./scan');
const settings = require('./settings');

const HOUR_MS = 60 * 60 * 1000;
const SCAN_TIMEOUT_MS = 6 * HOUR_MS;
// The build job's replica timeout (3,300 s, `azure/modules/map-build-job.bicep`) plus 15 minutes.
const BUILD_TIMEOUT_MS = (3300 + 15 * 60) * 1000;
const MAX_COMMIT_ATTEMPTS = 5;
// Rows per Cosmos bulk call, for the commit's writes and the sweeper's deletes.
const ROW_BATCH = 500;
// Rows a tick deletes at most; the rest wait for the next tick.
const ROW_DELETES_PER_TICK = 10000;
// Rows at this level or wider are baked into the staff archive.
const STAFF_LEVEL = 2;

/** Blob and queue reach, one object so tests can stub it. Keys follow the build job (`map-build/job.py`). */
const storage = {
  async readJson(key) {
    return JSON.parse((await store(settings.BUILDS_CONTAINER).getBuffer(key)).toString('utf8'));
  },
  async *readRows(key) {
    const lines = readline.createInterface({ input: await store(settings.BUILDS_CONTAINER).getObjectStream(key), crlfDelay: Infinity });
    for await (const line of lines) if (line.trim()) yield JSON.parse(line);
  },
  async writeJson(key, value) {
    await store(settings.BUILDS_CONTAINER).putObjectStream(key, Readable.from([Buffer.from(JSON.stringify(value))]), 'application/json');
  },
  removeArchive(layer, loadId) {
    return store(settings.TILES_CONTAINER).removeObject(archiveKey(layer, loadId));
  },
  async enqueueBuild(loadId) {
    const name = settings.map.storageAccount ? settings.BUILD_QUEUE : '';
    // Plain JSON text: host.json `messageEncoding: "none"`, and the job reads text.
    await queueClient.queueClientFor({ name, setting: 'MAP_STORAGE_ACCOUNT', feature: 'map build' })
      .sendMessage(JSON.stringify({ loadId }));
  },
  async enqueueCommit(loadId) {
    await queueClient.queueClientFor({ name: settings.map.commitQueue, setting: 'MAP_COMMIT_QUEUE', feature: 'map commit retry' })
      .sendMessage(JSON.stringify({ loadId }));
  },
  uploadUrl(blob, now) {
    return store(settings.INCOMING_CONTAINER).getUploadUrl(blob, { expirySeconds: UPLOAD_LINK_SECONDS, now });
  },
  /** SHA-256 of a clean delivery, read as the API identity and pinned to the scanned etag. */
  async digestOf(blob, stat) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of await store(settings.INCOMING_CONTAINER).getRangeStream(blob, 0, stat.size, { ifMatch: stat.etag })) {
      hash.update(chunk);
    }
    return hash.digest('hex');
  },
  /** Copies a clean delivery into `sources`, unless the same bytes are kept there already. */
  async keep(blob, stat, source) {
    if (await store(settings.SOURCES_CONTAINER).statObject(source)) return;
    await store(settings.INCOMING_CONTAINER).copyObject(blob, source, { destContainer: settings.SOURCES_CONTAINER, ifSourceEtag: stat.etag });
  },
  removeIncoming(blob) {
    return store(settings.INCOMING_CONTAINER).removeObject(blob);
  }
};

const iso = ms => new Date(ms).toISOString();
/** Blob name of one build file in `builds`, as the build job writes it. */
const buildKey = (layer, loadId, file) => `${layer}/${loadId}/${file}`;

/** Sets a load's final status, `finishedAt` and `fields`. */
function settleLoad(load, status, fields, now) {
  const operations = [
    { op: 'set', path: '/status', value: status },
    { op: 'set', path: '/finishedAt', value: iso(now) },
    ...Object.entries(fields).map(([key, value]) => ({ op: 'set', path: `/${key}`, value }))
  ];
  return mapLayers.patchLoad(load.loadId, operations);
}

/** `link.json` for a kept delivery: Track ids mapped to projects at their live level. */
async function linkFor(layer, source) {
  if (!settings.LAYERS[layer].trackLinked) return { source };
  const projects = {};
  for (const { trackId, projectId, level } of await mapLayers.trackProjectLinks()) {
    // A sealed project links nothing, so its rows drop as unmatched rather than load at any level.
    if (level >= 1) projects[trackId] = { projectId, level };
  }
  return { source, projects };
}

/** A new `building` load from `from`'s kept delivery; `fields` override the copied ones. Throws before enqueue on any failure. */
async function startRebuild(from, link, now, fields = {}) {
  const loadId = crypto.randomUUID();
  await storage.writeJson(buildKey(from.layer, loadId, 'link.json'), link);
  await mapLayers.createLoad({
    loadId, layer: from.layer, status: 'building', startedAt: iso(now), buildingAt: iso(now), attempts: 0,
    digest: from.digest ?? null, source: link.source, rebuildOf: from.loadId,
    // Same source, same row count: an approved shrink must still pass the guard.
    allowShrink: from.allowShrink === true, uploadedBy: from.uploadedBy ?? null, ...fields
  });
  await storage.enqueueBuild(loadId);
  return loadId;
}

/** A `scanning` load and its 15-minute write-only link into `incoming/deliveries/<loadId>/`. */
async function createDelivery({ layer, fileName, size, allowShrink, uploadedBy }, now = Date.now()) {
  const loadId = crypto.randomUUID();
  const blob = `deliveries/${loadId}/${fileName}`;
  // Signed before the load exists, so a signing failure leaves no load for the sweeper.
  const uploadUrl = await storage.uploadUrl(blob, now);
  await mapLayers.createLoad({
    loadId, layer, status: 'scanning', startedAt: iso(now), attempts: 0, uploadedBy, digest: null,
    allowShrink: allowShrink === true, fileName, size, blob
  });
  return { loadId, uploadUrl, expiresAt: iso(now + UPLOAD_LINK_SECONDS * 1000) };
}

/**
 * Rebuild `layer` from load `loadId` (default the current version) at today's levels. Answers
 * `{ loadId }`, or `{ status, error }` for a load in flight (409), no such load (404) or no kept delivery (409).
 */
async function rebuild(layer, { loadId, allowShrink, requestedBy }, now = Date.now()) {
  const open = await mapLayers.loadsInStatus(settings.IN_FLIGHT);
  const busy = open.find(load => load.layer === layer);
  if (busy) return { status: 409, error: `Load ${busy.loadId} of this layer is ${busy.status}.` };
  const descriptor = await mapLayers.readDescriptor(layer);
  const fromId = loadId || (descriptor && descriptor.currentVersion);
  if (!fromId) return { status: 409, error: 'This layer has no current version to rebuild.' };
  const from = await mapLayers.readLoad(fromId);
  if (!from || from.layer !== layer) return { status: 404, error: 'Load not found.' };
  if (!from.source) return { status: 409, error: `Load ${fromId} has no kept delivery.` };
  const rebuilt = await startRebuild(from, await linkFor(layer, from.source), now, { allowShrink: allowShrink === true, requestedBy });
  logger.info('[map] rebuild started', { layer, loadId: rebuilt, rebuildOf: fromId });
  return { loadId: rebuilt, rebuildOf: fromId };
}

async function refuse(load, reason, verdict, now) {
  if (verdict.stat) await scan.quarantine(load.blob);
  const scanned = verdict.state === 'scanned';
  await settleLoad(load, 'refused', {
    reason: { code: reason, message: scanned ? verdict.result.value : reason },
    ...(scanned ? { scanResult: verdict.result.value, scannedAt: iso(now), scanSizeBytes: verdict.stat.size } : {})
  }, now);
  logger.warn('[map] delivery quarantined', { loadId: load.loadId, layer: load.layer, reason, moved: Boolean(verdict.stat) });
  return 'refused';
}

/** Keeps a clean delivery in `sources`, writes `link.json` and queues the build. */
async function release(load, verdict, now) {
  const { stat } = verdict;
  if (!(stat.size > 0)) return refuse(load, 'empty', verdict, now);
  let digest;
  let source;
  try {
    digest = await storage.digestOf(load.blob, stat);
    source = `${load.layer}/${digest}/${load.fileName}`;
    await storage.keep(load.blob, stat, source);
  } catch (err) {
    if (!changedSinceScan(err)) throw err;
    logger.warn('[map] delivery changed after its scan; it waits for its own scan', { loadId: load.loadId });
    return 'waiting';
  }
  await storage.writeJson(buildKey(load.layer, load.loadId, 'link.json'), await linkFor(load.layer, source));
  await mapLayers.patchLoad(load.loadId, [
    { op: 'set', path: '/status', value: 'building' },
    { op: 'set', path: '/buildingAt', value: iso(now) },
    { op: 'set', path: '/digest', value: digest },
    { op: 'set', path: '/source', value: source },
    { op: 'set', path: '/scanResult', value: verdict.result.value },
    { op: 'set', path: '/scannedAt', value: iso(now) },
    { op: 'set', path: '/scanSizeBytes', value: stat.size }
  ]);
  try {
    await storage.enqueueBuild(load.loadId);
  } catch (err) {
    // Back to scanning: the next tick finds the blob still in `incoming` and tries again.
    await mapLayers.patchLoad(load.loadId, [{ op: 'set', path: '/status', value: 'scanning' }]);
    throw err;
  }
  try {
    await storage.removeIncoming(load.blob);
  } catch (err) {
    logger.error('[map] kept delivery left in incoming', { loadId: load.loadId, error: err.message, stack: err.stack });
  }
  logger.info('[map] delivery kept', { loadId: load.loadId, layer: load.layer, source });
  return 'building';
}

/** One `scanning` load: its verdict applied, or failed `scan-timeout` after 6 hours without one. */
async function settleDelivery(load, now) {
  const verdict = await scan.readDelivery(load.blob);
  if (verdict.state === 'scanned') {
    const decision = decide(verdict.result.value);
    return decision.status === 'clean' ? release(load, verdict, now) : refuse(load, decision.reason, verdict, now);
  }
  if (verdict.state === 'too-large') return refuse(load, 'too-large', verdict, now);
  if (now - Date.parse(load.startedAt) < SCAN_TIMEOUT_MS) return 'waiting';
  if (verdict.stat) await scan.quarantine(load.blob);
  await settleLoad(load, 'failed', {
    reason: { code: 'scan-timeout', message: verdict.stat ? 'no scan result in 6 hours' : 'nothing uploaded in 6 hours' }
  }, now);
  logger.warn('[map] delivery timed out', { loadId: load.loadId, layer: load.layer, uploaded: Boolean(verdict.stat) });
  return 'failed';
}

/** A `building` load past the job's timeout fails; a `committing` load whose lease ran out is queued again. */
async function sweepLoad(load, descriptor, now) {
  if (load.status === 'building') {
    if (now - Date.parse(load.buildingAt || load.startedAt) <= BUILD_TIMEOUT_MS) return 'waiting';
    await settleLoad(load, 'failed', { reason: { code: 'build-timeout', message: 'no build result in time' } }, now);
    logger.warn('[map] build timed out', { loadId: load.loadId, layer: load.layer });
    return 'failed';
  }
  const leased = descriptor && descriptor.commitLoad === load.loadId && Date.parse(descriptor.commitLeaseUntil) > now;
  if (leased) return 'waiting';
  if ((load.attempts || 0) >= MAX_COMMIT_ATTEMPTS) {
    await settleLoad(load, 'failed', { reason: { code: 'commit-attempts', message: `${load.attempts} commit attempts` } }, now);
    logger.error('[map] commit failed after 5 attempts', { loadId: load.loadId, layer: load.layer });
    return 'failed';
  }
  await storage.enqueueCommit(load.loadId);
  logger.warn('[map] stalled commit queued again', { loadId: load.loadId, attempts: load.attempts || 0 });
  return 'requeued';
}

/**
 * Starts a rebuild when a project in the current archive is now narrower than staff and no load of
 * the layer is in flight. A failed narrowing rebuild of the same version is not retried on its own.
 */
async function checkNarrowing(layer, descriptor, inFlight, now) {
  if (!descriptor || !descriptor.currentVersion || inFlight.has(layer)) return null;
  const ids = (descriptor.archiveProjects || []).map(String);
  if (ids.length === 0) return null;
  const live = await mapLayers.liveProjectLevels(ids);
  // A project with no row any more is treated as team only, as the commit does.
  const narrowed = ids.filter(id => (live.get(id) ?? 1) < STAFF_LEVEL);
  if (narrowed.length === 0) return null;
  const { items: [newest] } = await mapLayers.listLoads({ layer, pageSize: 1 });
  if (newest && newest.rebuildOf === descriptor.currentVersion && ['failed', 'refused'].includes(newest.status)) {
    logger.error('[map] narrowed archive not rebuilt: the last rebuild failed', { layer, loadId: newest.loadId, narrowed });
    return null;
  }
  const current = await mapLayers.readLoad(descriptor.currentVersion);
  if (!current || !current.source) {
    logger.error('[map] narrowed archive not rebuilt: no kept delivery', { layer, loadId: descriptor.currentVersion, narrowed });
    return null;
  }
  const loadId = await startRebuild(current, await linkFor(layer, current.source), now);
  logger.info('[map] narrowed archive rebuilding', { layer, loadId, rebuildOf: current.loadId, narrowed });
  return loadId;
}

/** Deletes rows of finished loads that are not current, in batches, up to the tick's budget. */
async function clearRows(loads, descriptors, now) {
  let budget = ROW_DELETES_PER_TICK;
  let deleted = 0;
  for (const load of loads) {
    const descriptor = descriptors.get(load.layer);
    if (descriptor && descriptor.currentVersion === load.loadId) continue;
    for (;;) {
      if (budget <= 0) return deleted;
      const ids = await mapFeatures.rowIdsOfLoad(load.layer, load.loadId, Math.min(ROW_BATCH, budget));
      if (ids.length === 0) {
        await mapLayers.patchLoad(load.loadId, [{ op: 'set', path: '/rowsClearedAt', value: iso(now) }]);
        break;
      }
      await mapFeatures.deleteRows(load.layer, ids);
      budget -= ids.length;
      deleted += ids.length;
    }
  }
  return deleted;
}

/** Runs `fn`, logging a failure so the rest of the tick still runs; answers `failed` then. */
async function guarded(what, fn, fields = {}, failed = 'error') {
  try {
    return await fn();
  } catch (err) {
    logger.error(`[map-settle] ${what} failed`, { ...fields, error: err.message, stack: err.stack });
    return failed;
  }
}

/** One `mapSettle` tick. Never throws; each part logs its own failure. */
async function settleTick(now = Date.now()) {
  if (!settings.map.storageAccount) {
    logger.info('[map-settle] MAP_STORAGE_ACCOUNT is unset, tick skipped');
    return null;
  }
  const summary = {};
  const count = outcome => { summary[outcome] = (summary[outcome] || 0) + 1; };
  const open = await guarded('load listing', () => mapLayers.loadsInStatus(settings.IN_FLIGHT), {}, null);
  const finished = await guarded('finished load listing',
    () => mapLayers.loadsInStatus(settings.FINISHED, { rowsUncleared: true }), {}, null);
  // Read after the listings: a load listed as committed was flipped before this read, so it is never mistaken for old.
  const descriptors = new Map();
  for (const layer of Object.keys(settings.LAYERS)) {
    // A symbol, not undefined: undefined would take `guarded`'s default and look like a descriptor.
    const unread = Symbol('unread');
    const descriptor = await guarded('descriptor read', () => mapLayers.readDescriptor(layer), { layer }, unread);
    if (descriptor !== unread) descriptors.set(layer, descriptor);
  }
  for (const load of open || []) {
    if (load.status === 'scanning') count(await guarded('settle', () => settleDelivery(load, now), { loadId: load.loadId }));
    // Without its descriptor a live lease cannot be told from an expired one.
    else if (descriptors.has(load.layer)) count(await guarded('sweep', () => sweepLoad(load, descriptors.get(load.layer), now), { loadId: load.loadId }));
  }
  // Without the listing, no layer is known to be idle.
  const inFlight = new Set(open ? open.map(load => load.layer) : Object.keys(settings.LAYERS));
  for (const [layer, descriptor] of descriptors) {
    if (await guarded('narrowing check', () => checkNarrowing(layer, descriptor, inFlight, now), { layer }, null)) count('rebuild');
  }
  if (finished && descriptors.size === Object.keys(settings.LAYERS).length) {
    summary.rowsDeleted = await guarded('row cleanup', () => clearRows(finished, descriptors, now), {}, null);
  }
  await guarded('scanned bytes', async () => {
    const { from, to } = monthBounds(now);
    // Plain text: the scan-cap alert in azure/modules/map-store.bicep parses the message only.
    logger.info(`[map-settle] month-to-date scannedBytes=${await mapLayers.scannedBytesBetween(from, to)}`);
  });
  logger.info('[map-settle] tick', summary);
  return summary;
}

module.exports = {
  storage, iso, buildKey, ROW_BATCH, settleLoad, startRebuild, createDelivery, rebuild, settleTick
};
