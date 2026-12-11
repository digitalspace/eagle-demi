'use strict';

// The commit for one `{loadId}` on `map-commit`: rules R1 to R5 in order. Every step is safe to repeat,
// so a redelivered message finishes what a crashed one left.

const crypto = require('node:crypto');
const readline = require('node:readline');
const { Readable } = require('node:stream');
const mapLayers = require('../repositories/map-layers');
const mapFeatures = require('../repositories/map-features');
const { createBlobClientFor } = require('../storage/azureBlob');
const queueClient = require('../jobs/queue-client');
const audit = require('../utils/audit');
const { logger } = require('../utils/logger');
const settings = require('./settings');

const FINISHED = new Set(['committed', 'refused', 'failed', 'superseded']);
const WARNINGS_CAP = 1000;
const ROW_BATCH = 500;

const stores = new Map();
function store(container) {
  const account = settings.map.storageAccount;
  if (!account) throw new Error('[map] MAP_STORAGE_ACCOUNT is not set');
  const key = `${account}/${container}`;
  if (!stores.has(key)) stores.set(key, createBlobClientFor(account, { container }));
  return stores.get(key);
}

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
    return store(settings.TILES_CONTAINER).removeObject(`${layer}/${loadId}/staff.pmtiles`);
  },
  async enqueueBuild(loadId) {
    const name = settings.map.storageAccount ? settings.BUILD_QUEUE : '';
    // Plain JSON text: host.json `messageEncoding: "none"`, and the job reads text.
    await queueClient.queueClientFor({ name, setting: 'MAP_STORAGE_ACCOUNT', feature: 'map rebuild' })
      .sendMessage(JSON.stringify({ loadId }));
  }
};

const buildKey = (load, file) => `${load.layer}/${load.loadId}/${file}`;
const iso = ms => new Date(ms).toISOString();

/** The report as kept on the load record, warnings capped. */
function summaryOf(report) {
  if (report.ok !== true) return { ok: false, error: report.error || null };
  const warnings = Array.isArray(report.warnings) ? report.warnings : [];
  return {
    ok: true,
    sourceDigest: report.sourceDigest ?? null,
    builtAt: report.builtAt ?? null,
    sourceUpdatedAt: report.sourceUpdatedAt ?? null,
    counts: report.counts || {},
    largestProjectFeatureCount: report.largestProjectFeatureCount ?? null,
    maxGeometryTolerance: report.maxGeometryTolerance ?? null,
    warningCount: warnings.length,
    warnings: warnings.slice(0, WARNINGS_CAP)
  };
}

function settle(load, status, fields, now) {
  const operations = [
    { op: 'set', path: '/status', value: status },
    { op: 'set', path: '/finishedAt', value: iso(now) },
    ...Object.entries(fields).map(([key, value]) => ({ op: 'set', path: `/${key}`, value }))
  ];
  return mapLayers.patchLoad(load.loadId, operations);
}

function auditLoad(load, action, detail = {}) {
  audit.auditEvent(null, { action, targetType: 'mapLoad', targetId: load.loadId, detail: { layer: load.layer, ...detail } });
}

/** R2's steps: the load is the current version, so mark it and drop the archive it replaced. */
async function finish(load, previousVersion, now) {
  await settle(load, 'committed', {}, now);
  if (previousVersion && previousVersion !== load.loadId) await storage.removeArchive(load.layer, previousVersion);
  auditLoad(load, 'map.load.commit', { previousVersion: previousVersion || null });
  logger.info('[map] load committed', { loadId: load.loadId, layer: load.layer, previousVersion });
}

/** Drops this load's lease; a lost race is left to the lease's expiry. */
async function releaseLease(leased) {
  try {
    await mapLayers.replaceDescriptor({ ...leased, commitLoad: null, commitLeaseUntil: null });
  } catch (err) {
    if (err.code !== 412) throw err;
    logger.warn('[map] commit lease release lost a race; it expires on its own', { layer: leased.id });
  }
}

/** Projects whose live level is now narrower than the level their rows were built at (rows cap at 2). */
async function narrowedProjects(link) {
  const linked = Object.values((link && link.projects) || {});
  const live = await mapLayers.liveProjectLevels([...new Set(linked.map(p => String(p.projectId)))]);
  // A project with no row any more is treated as team only, so no staff archive keeps it.
  const levelOf = id => live.get(String(id)) ?? 1;
  return { live: levelOf, narrowed: linked.filter(p => Math.min(levelOf(p.projectId), 2) < Math.min(p.level, 2)) };
}

/** A new load from the same scanned source with today's levels; any failure throws before this load changes. */
async function startRebuild(load, link, levelOf, now) {
  const loadId = crypto.randomUUID();
  const projects = Object.fromEntries(Object.entries(link.projects)
    .map(([trackId, p]) => [trackId, { ...p, level: levelOf(p.projectId) }]));
  const rebuild = { loadId, layer: load.layer };
  await storage.writeJson(buildKey(rebuild, 'link.json'), { ...link, projects });
  await mapLayers.createLoad({
    ...rebuild, status: 'building', startedAt: iso(now), digest: load.digest ?? null, rebuildOf: load.loadId, attempts: 0,
    // Same source, same row count: an approved shrink must still pass the guard.
    allowShrink: load.allowShrink === true, uploadedBy: load.uploadedBy ?? null
  });
  await storage.enqueueBuild(loadId);
  return loadId;
}

async function writeRows(load) {
  let batch = [];
  for await (const row of storage.readRows(buildKey(load, 'features.ndjson'))) {
    batch.push(...mapFeatures.storedRowsOf(row, load.layer, load.loadId));
    if (batch.length >= ROW_BATCH) {
      await mapFeatures.upsertRows(load.layer, batch);
      batch = [];
    }
  }
  if (batch.length) await mapFeatures.upsertRows(load.layer, batch);
}

async function markInvalidGeometry(load) {
  const invalid = await mapFeatures.invalidGeometries(load.layer, load.loadId);
  if (invalid.length === 0) return 0;
  await mapFeatures.markInvalid(load.layer, invalid.map(row => row.id));
  logger.warn('[map] invalid geometry marked', { loadId: load.loadId, layer: load.layer, count: invalid.length, first: invalid[0].reason });
  return invalid.length;
}

/** The rows of a build that loaded, then the narrowing check, then the flip. Returns the rule outcome. */
async function writeAndFlip(load, leased, report, now) {
  try {
    await writeRows(load);
  } catch (err) {
    if (err.code !== 'bad-row') throw err;
    await settle(load, 'failed', { reason: { code: 'bad-row', message: err.message } }, now);
    await releaseLease(leased);
    logger.error('[map] build output refused', { loadId: load.loadId, error: err.message, stack: err.stack });
    return 'failed';
  }
  const invalidGeometry = await markInvalidGeometry(load);
  await mapLayers.patchLoad(load.loadId, [{ op: 'set', path: '/counts/invalidGeometry', value: invalidGeometry }]);

  const link = await storage.readJson(buildKey(load, 'link.json'));
  const { live, narrowed } = await narrowedProjects(link);
  if (narrowed.length) {
    const rebuildId = await startRebuild(load, link, live, now);
    await settle(load, 'superseded', { reason: { code: 'project-narrowed', message: `rebuilt as ${rebuildId}` }, rebuiltAs: rebuildId }, now);
    await releaseLease(leased);
    logger.info('[map] load superseded by a rebuild', { loadId: load.loadId, rebuildId, narrowed: narrowed.map(p => p.projectId) });
    return 'superseded';
  }

  const archive = report.archive || {};
  await mapLayers.replaceDescriptor({
    ...leased,
    currentVersion: load.loadId,
    previousVersion: leased.currentVersion,
    versionStartedAt: load.startedAt,
    archiveProjects: archive.projects || [],
    archive: { bounds: archive.bounds ?? null, minZoom: archive.minZoom ?? null, maxZoom: archive.maxZoom ?? null, sourceLayers: archive.sourceLayers || [] },
    sourceUpdatedAt: report.sourceUpdatedAt ?? null,
    loadedAt: iso(now),
    rowCount: report.counts.rows,
    commitLoad: null,
    commitLeaseUntil: null
  });
  await finish(load, leased.currentVersion, now);
  return 'committed';
}

/** R5: lease, report, shrink guard, rows, narrowing, flip. */
async function commitUnderLease(load, descriptor, now) {
  const leased = await mapLayers.replaceDescriptor({
    ...descriptor, commitLoad: load.loadId, commitLeaseUntil: iso(now + settings.COMMIT_LEASE_MS)
  });
  const report = await storage.readJson(buildKey(load, 'report.json'));
  await mapLayers.patchLoad(load.loadId, [
    { op: 'set', path: '/status', value: 'committing' },
    { op: 'set', path: '/attempts', value: (load.attempts || 0) + 1 },
    { op: 'set', path: '/report', value: summaryOf(report) },
    { op: 'set', path: '/counts', value: (report.counts && { ...report.counts }) || {} }
  ]);

  if (report.ok !== true) {
    await settle(load, 'failed', { reason: report.error || { code: 'unknown', message: 'report has no error' } }, now);
    await releaseLease(leased);
    logger.info('[map] load failed in build', { loadId: load.loadId, code: report.error && report.error.code });
    return 'failed';
  }

  const current = leased.rowCount || 0;
  if (current > 0 && report.counts.rows < current * settings.SHRINK_FLOOR && load.allowShrink !== true) {
    const message = `${report.counts.rows} rows is under ${settings.SHRINK_FLOOR * 100} percent of the current ${current}`;
    await settle(load, 'refused', { reason: { code: 'shrink', message } }, now);
    await releaseLease(leased);
    auditLoad(load, 'map.load.refuse', { reason: 'shrink', rows: report.counts.rows, currentRows: current });
    logger.warn('[map] load refused by the shrink guard', { loadId: load.loadId, rows: report.counts.rows, currentRows: current });
    return 'refused';
  }
  return writeAndFlip(load, leased, report, now);
}

/**
 * Applies R1 to R5 to one load. Returns the outcome; throws when the message must be redelivered
 * (another load's live lease, a lost etag race, a failed write or enqueue).
 */
async function commitLoad(loadId, now = Date.now()) {
  const load = await mapLayers.readLoad(loadId);
  if (!load) {
    logger.warn('[map] commit for an unknown load', { loadId });
    return 'unknown';
  }
  if (FINISHED.has(load.status)) return 'done';

  const layer = settings.LAYERS[load.layer];
  const descriptor = await mapLayers.ensureDescriptor(load.layer, { requiredMapLevel: layer ? layer.requiredMapLevel : 0 });
  if (descriptor.currentVersion === loadId) {
    await finish(load, descriptor.previousVersion, now);
    return 'committed';
  }
  if (descriptor.versionStartedAt && load.startedAt && descriptor.versionStartedAt > load.startedAt) {
    await settle(load, 'superseded', { reason: { code: 'newer-version', message: `current version ${descriptor.currentVersion}` } }, now);
    return 'superseded';
  }
  if (descriptor.commitLoad && descriptor.commitLoad !== loadId && Date.parse(descriptor.commitLeaseUntil) > now) {
    throw new Error(`[map] layer ${load.layer} is committing load ${descriptor.commitLoad} until ${descriptor.commitLeaseUntil}`);
  }
  return commitUnderLease(load, descriptor, now);
}

/** Queue entry: a message that names no valid load id is logged and dropped, never retried. */
function commitMessage(message) {
  let body = message;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  const loadId = body && body.loadId;
  if (typeof loadId !== 'string' || !settings.LOAD_ID.test(loadId)) {
    logger.error('[map] commit message names no valid load id');
    return Promise.resolve('invalid');
  }
  return commitLoad(loadId);
}

module.exports = { commitLoad, commitMessage, storage };
