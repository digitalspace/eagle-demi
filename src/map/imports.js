'use strict';

// Imported map layers, each owned by one user and stored in that user's `userdata` partition as
// `mapImport:<id>`. Nothing reads an upload before Defender tags it clean; the import job then builds it.

const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const cosmos = require('../db/cosmos-nosql');
const userdata = require('../repositories/userdata');
const queueClient = require('../jobs/queue-client');
const { decide, UPLOAD_LINK_SECONDS } = require('../intake/decision');
const { changedSinceScan } = require('../intake/blobs');
const { mapBlobs: store, importLink, uploadUrl } = require('./tile-grants');
const { SCAN_TIMEOUT_MS, guarded } = require('./deliveries');
const { logger } = require('../utils/logger');
const scan = require('./scan');
const settings = require('./settings');

const CONTAINER = 'userdata';
const TYPE = 'mapImport';
// Decision 9.
const MAX_IMPORTS = 20;
const MAX_BYTES = 50 * 1024 * 1024;
// The job's message comes back after 1 hour hidden and poisons on its 3rd dequeue, with no done message.
const BUILD_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const OPEN = Object.freeze(['scanning', 'building']);
// Everything the import job writes under `imports/<id>/` besides the source.
const OUTPUTS = Object.freeze(['tiles.pmtiles', 'features.fgb', 'result.json']);

const recordId = importId => `${TYPE}:${importId}`;
const iso = ms => new Date(ms).toISOString();
const sourceKey = record => `${record.importId}/source/${record.fileName}`;

/** Blob and queue reach, one object so tests can stub it. */
const storage = {
  uploadUrl,
  importLink,
  keep(blob, stat, source) {
    return store(settings.INCOMING_CONTAINER).copyObject(blob, source, { destContainer: settings.IMPORTS_CONTAINER, ifSourceEtag: stat.etag });
  },
  removeIncoming(blob) {
    return store(settings.INCOMING_CONTAINER).removeObject(blob);
  },
  removeImportBlob(key) {
    return store(settings.IMPORTS_CONTAINER).removeObject(key);
  },
  async enqueueImport(importId, userId) {
    // Plain JSON text, the shape the import job reads.
    await queueClient.queueClientFor({ name: settings.map.importQueue, setting: 'MAP_IMPORT_QUEUE', feature: 'map import' })
      .sendMessage(JSON.stringify({ importId, userId }));
  },
  async featureStream(importId) {
    return Readable.toWeb(await store(settings.IMPORTS_CONTAINER).getObjectStream(`${importId}/features.fgb`));
  }
};

/**
 * Patches an import only while it is still `from`. Answers false when the owner deleted it or another
 * step moved it on, so a racing tick, done message or delete never undoes the other.
 */
async function moveOn(record, from, fields) {
  const operations = Object.entries(fields).map(([key, value]) => ({ op: 'set', path: `/${key}`, value }));
  try {
    await cosmos.patch(CONTAINER, record.id, record.userId, operations, `FROM c WHERE c.status = '${from}'`);
    return true;
  } catch (err) {
    if (err.code === 404 || err.code === 412) return false;
    throw err;
  }
}

/** The owner's view of one import, with a read link when it is ready. */
async function present(record, now) {
  const link = record.status === 'ready' ? await storage.importLink(record.importId, now) : { url: null, expiresAt: null };
  return {
    id: record.importId,
    name: record.name,
    fileName: record.fileName,
    size: record.size,
    status: record.status,
    createdAt: record.createdAt,
    finishedAt: record.finishedAt ?? null,
    reason: record.reason ?? null,
    message: record.message ?? null,
    counts: record.counts ?? null,
    bounds: record.bounds ?? null,
    ...link
  };
}

const getImport = (userId, importId) => userdata.getItem(userId, recordId(importId));

/** A `scanning` import and its 15-minute write-only link, or `{ status, error }` at the per-user cap. */
async function createImport(userId, { fileName, size, name }, now = Date.now()) {
  if (await userdata.countByType(userId, TYPE) >= MAX_IMPORTS) {
    return { status: 409, error: `You can keep at most ${MAX_IMPORTS} imports. Delete one first.` };
  }
  const importId = crypto.randomUUID();
  const blob = `imports/${importId}/${fileName}`;
  // Signed before the record exists, so a signing failure leaves nothing for the settle step.
  const url = await storage.uploadUrl(blob, now);
  await userdata.put(userId, {
    id: recordId(importId), type: TYPE, importId, name: name || fileName, fileName, size, blob,
    status: 'scanning', createdAt: iso(now)
  });
  return { id: importId, uploadUrl: url, expiresAt: iso(now + UPLOAD_LINK_SECONDS * 1000) };
}

/** The owner's imports, newest first. */
async function listImports(userId, now = Date.now()) {
  const records = (await userdata.listAll(userId)).filter(row => row.type === TYPE);
  records.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return Promise.all(records.map(record => present(record, now)));
}

/** Renames one of the owner's imports; null when the owner has no such import. */
async function renameImport(userId, importId, name, now = Date.now()) {
  let saved;
  try {
    saved = await cosmos.patch(CONTAINER, recordId(importId), String(userId), [{ op: 'set', path: '/name', value: name }]);
  } catch (err) {
    if (err.code === 404) return null;
    throw err;
  }
  if (!saved) throw new Error('userdata container not configured');
  return present(saved, now);
}

/** Deletes one of the owner's imports and every blob it has; false when the owner has no such import. */
async function deleteImport(userId, importId) {
  const record = await getImport(userId, importId);
  if (!record) return false;
  // Blobs first: a failure leaves the record, so the owner can delete again.
  await Promise.all([
    storage.removeIncoming(record.blob),
    storage.removeImportBlob(sourceKey(record)),
    ...OUTPUTS.map(file => storage.removeImportBlob(`${importId}/${file}`))
  ]);
  await userdata.remove(userId, recordId(importId));
  return true;
}

async function refuse(record, reason, verdict, now) {
  if (verdict.stat) await scan.quarantine(record.blob);
  const scanned = verdict.state === 'scanned';
  await moveOn(record, 'scanning', {
    status: 'refused', finishedAt: iso(now), reason,
    message: reason === 'too-large' ? 'The file is too large to scan.' : 'The virus scan did not pass this file.',
    ...(scanned ? { scanResult: verdict.result.value, scannedAt: iso(now) } : {})
  });
  logger.warn('[map] import quarantined', { importId: record.importId, reason, moved: Boolean(verdict.stat) });
  return 'refused';
}

/** Copies a clean upload to `imports/<id>/source/` and queues the import job. */
async function release(record, verdict, now) {
  const { stat } = verdict;
  if (stat.size > MAX_BYTES) {
    await storage.removeIncoming(record.blob);
    await moveOn(record, 'scanning', { status: 'failed', finishedAt: iso(now), reason: 'too-large', message: 'The file is over 50 MB.' });
    return 'failed';
  }
  try {
    await storage.keep(record.blob, stat, sourceKey(record));
  } catch (err) {
    if (!changedSinceScan(err)) throw err;
    logger.warn('[map] import changed after its scan; it waits for its own scan', { importId: record.importId });
    return 'waiting';
  }
  const moved = await moveOn(record, 'scanning', {
    status: 'building', buildingAt: iso(now), scanResult: verdict.result.value, scannedAt: iso(now)
  });
  if (!moved) {
    // Deleted while the copy ran: the delete may have missed the new copy.
    await Promise.all([storage.removeImportBlob(sourceKey(record)), storage.removeIncoming(record.blob)]);
    return 'deleted';
  }
  try {
    await storage.enqueueImport(record.importId, record.userId);
  } catch (err) {
    // Back to scanning: the next tick finds the upload still in `incoming` and tries again.
    await moveOn(record, 'building', { status: 'scanning' });
    throw err;
  }
  try {
    await storage.removeIncoming(record.blob);
  } catch (err) {
    logger.error('[map] released import left in incoming', { importId: record.importId, error: err.message, stack: err.stack });
  }
  logger.info('[map] import queued', { importId: record.importId });
  return 'building';
}

/** One open import: its verdict applied, or failed after the scan or build timeout. */
async function settleImport(record, now) {
  if (record.status === 'building') {
    if (now - Date.parse(record.buildingAt) <= BUILD_TIMEOUT_MS) return 'waiting';
    await moveOn(record, 'building', { status: 'failed', finishedAt: iso(now), reason: 'build-timeout', message: 'The import did not finish in time.' });
    logger.warn('[map] import build timed out', { importId: record.importId });
    return 'failed';
  }
  const verdict = await scan.read(record.blob);
  if (verdict.state === 'scanned') {
    const decision = decide(verdict.result.value);
    return decision.status === 'clean' ? release(record, verdict, now) : refuse(record, decision.reason, verdict, now);
  }
  if (verdict.state === 'too-large') return refuse(record, 'too-large', verdict, now);
  if (now - Date.parse(record.createdAt) < SCAN_TIMEOUT_MS) return 'waiting';
  if (verdict.stat) await scan.quarantine(record.blob);
  await moveOn(record, 'scanning', {
    status: 'failed', finishedAt: iso(now), reason: 'scan-timeout',
    message: verdict.stat ? 'The file was not scanned in time.' : 'Nothing was uploaded in time.'
  });
  logger.warn('[map] import timed out', { importId: record.importId, uploaded: Boolean(verdict.stat) });
  return 'failed';
}

/** The import half of one `mapSettle` tick. Never throws; skipped while imports are off. */
async function settleTick(now = Date.now()) {
  if (!settings.map.storageAccount || !settings.map.importQueue) return null;
  const summary = {};
  const open = await guarded('import listing', async () => (await cosmos.query(CONTAINER, {
    query: 'SELECT * FROM c WHERE c.type = @type AND ARRAY_CONTAINS(@open, c.status)',
    parameters: [{ name: '@type', value: TYPE }, { name: '@open', value: [...OPEN] }]
  })).items, {}, []);
  for (const record of open) {
    const outcome = await guarded('import settle', () => settleImport(record, now), { importId: record.importId });
    summary[outcome] = (summary[outcome] || 0) + 1;
  }
  logger.info('[map-settle] imports', summary);
  return summary;
}

/**
 * Geometry of the owner's ready import features by `featureIndex`, as a Map. A missing, unready or
 * other user's import gives an empty Map.
 */
async function importShapes(userId, importId, indexes) {
  const record = await getImport(userId, importId);
  const shapes = new Map();
  if (!record || record.status !== 'ready') return shapes;
  const wanted = new Set(indexes);
  const { deserialize } = require('flatgeobuf/geojson');
  // ponytail: full scan of the file (spatial order, not featureIndex order); keep an index-to-offset table if slow.
  for await (const feature of deserialize(await storage.featureStream(importId))) {
    const index = feature.properties && feature.properties.featureIndex;
    if (wanted.has(index)) {
      shapes.set(index, feature.geometry);
      if (shapes.size === wanted.size) break;
    }
  }
  return shapes;
}

module.exports = {
  storage, MAX_IMPORTS, MAX_BYTES, TYPE, recordId, getImport, moveOn,
  createImport, listImports, renameImport, deleteImport, settleTick, importShapes
};
