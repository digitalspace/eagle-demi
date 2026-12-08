'use strict';

/**
 * A clean upload goes to the object store with its requested `read`, capped at its parent's;
 * any other scan result quarantines the file and rejects the row.
 */

const crypto = require('crypto');
const path = require('path');
const { Readable } = require('stream');
const { logger } = require('../utils/logger');
const audit = require('../utils/audit');
const documents = require('../repositories/documents');
const syncOut = require('../sync-out');
const { DOCUMENT } = require('../sync-out/kinds');
const extraction = require('../extraction/enqueue');
const { decide, extensionOf, isUpdateImage, IMAGE_HEAD_BYTES } = require('./decision');
const { moveToQuarantine } = require('./blobs');
const { indexDocumentsNow } = require('../search/document-query');
const { capRead, levelOfRead, readForLevel, systemAccess } = require('../helpers/access-sql');
const { parentOf } = require('../helpers/parent-admit');
const { writeGuarded } = require('../helpers/etag-write');

// `publishRefused` for a notification parent too.
const NOT_PUBLIC = 'project-not-public';
const isPublic = parent => Boolean(parent) && levelOfRead(parent.read) === 4;

/**
 * Read fields to settle, capped at the parent (project or notification) as it is now, and below
 * level 4: only `publishOnRelease` under a public parent publishes.
 */
async function releaseAccess(row) {
  const wantsPublish = row.publishOnRelease === true;
  if (!Array.isArray(row.requestedRead) && !wantsPublish) return { fields: {}, publish: false };
  const parent = await parentOf(systemAccess(), row.projectId);
  if (!parent) {
    logger.warn('[intake] parent not found, released with an empty read list', {
      documentId: row.id, projectId: row.projectId
    });
  }
  const fields = {};
  if (Array.isArray(row.requestedRead)) {
    const own = levelOfRead(row.requestedRead) === 4 ? readForLevel(3) : row.requestedRead;
    // The system read skips a sealed parent too; a request already sealed stays sealed.
    const sealed = levelOfRead(own) === 0 ? own : [];
    const read = parent ? capRead(own, parent.read) : sealed;
    Object.assign(fields, { read, isPublished: false });
    // The project cascade reopens a row from `ownRead`; one that met the pending row stored its empty `read` there.
    if (parent && (row.ownRead || levelOfRead(read) < levelOfRead(own))) fields.ownRead = own;
  }
  if (wantsPublish && !isPublic(parent)) fields.publishRefused = NOT_PUBLIC;
  return { fields, publish: wantsPublish && isPublic(parent) };
}

/** The row's own key, else `<projectId>/<32 hex>.<ext>`, the shape the upload controller writes. */
function objectKeyFor(row) {
  if (row.s3Key) return row.s3Key;
  const name = String(row.id).replace(/-/g, '') + (row.fileExt ? `.${row.fileExt}` : '');
  return path.posix.join(String(row.projectId), name);
}

const bareEtag = (etag) => String(etag).replace(/"/g, '');

/** A read pinned to the scanned etag found different bytes. */
const changedSinceScan = err => Boolean(err) && (err.statusCode === 412 || err.code === 'ConditionNotMet');

/** Whether an Update upload's bytes are the image its names say; reads only the first bytes. */
async function isUpdateImageBlob(client, row, stat, etag) {
  if (!(stat.size > 0)) return false;
  const length = Math.min(IMAGE_HEAD_BYTES, stat.size);
  const stream = await client.getRangeStream(row.id, 0, length, { ifMatch: etag });
  const extensions = [row.fileExt, extensionOf(row.documentFileName)].filter(Boolean);
  return isUpdateImage({
    head: Buffer.concat(await stream.toArray()), size: stat.size, contentType: stat.contentType, extensions
  });
}

/** Copy the scanned bytes to the object store, hashing and counting them as they pass. */
async function copyToStore(client, id, { nrs, key, stat, etag }) {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  let sourceError = null;
  const source = stat.size > 0
    ? await client.getRangeStream(id, 0, stat.size, { ifMatch: etag })
    : Readable.from([]);
  async function* tapped() {
    try {
      for await (const chunk of source) {
        hash.update(chunk);
        bytes += chunk.length;
        yield chunk;
      }
    } catch (err) {
      // minio pipes the body without an error listener, so a throw here is uncaught and its
      // upload never settles. End short instead; the truncated object is removed below.
      sourceError = err;
    }
  }
  await nrs.putObjectStream(key, Readable.from(tapped(), { objectMode: false }), stat.contentType || undefined);
  if (sourceError) {
    try {
      await nrs.removeObject(key);
    } catch (err) {
      logger.error('[intake] could not remove a truncated copy; no row names it', {
        documentId: id, key, error: err.message, stack: err.stack
      });
    }
    throw sourceError;
  }
  return { fileSize: bytes, uploadSha256: hash.digest('hex') };
}

/** Whether `row` was deleted, closed or rejected since the release read it as `before`. */
const withheldSince = (before, row) => !row || row.isDeleted === true || row.levelHeldAt !== before.levelHeldAt ||
  (row.eaoStatus === 'Rejected' && before.eaoStatus !== 'Rejected');

/** One try of the publish, judged on the stored row `current` and guarded on its etag. */
async function tryPublish(before, current) {
  if (withheldSince(before, current)) return { status: 'withheld' };
  // Read after the row: a project cascade this read misses has yet to patch the row, so one of the two sees the other.
  if (!isPublic(await parentOf(systemAccess(), current.projectId))) return { status: NOT_PUBLIC };
  await documents.setPublished(current.id, current.projectId, 4,
    { levelHeldAt: documents.levelHoldAfter(current, 4, null), etag: current._etag });
  return { status: 'published', from: levelOfRead(current.read) };
}

async function recordRefusal(row, reason, store) {
  await quietly('publish refusal record', row, async () => {
    if (!(await store.markPublishRefused(row, reason))) {
      logger.warn('[intake] publish refusal not recorded; the row is no longer released', { documentId: row.id });
    }
  });
}

/**
 * Publish a released row its uploader asked to publish, with a system audit row. A publish that fails or loses
 * every try leaves the row at its capped level with `publishRefused` saying so.
 */
async function publish(row, store) {
  const reread = () => store.findById(row.id);
  let result;
  try {
    result = await writeGuarded({
      existing: await reread(), reread, attempt: current => tryPublish(row, current),
      onLost: (_current, attempt) => logger.warn('[intake] row changed during publish on release', { documentId: row.id, attempt })
    });
    if (result.status === 'conflict') throw new Error('the row changed on every try');
  } catch (err) {
    logger.error('[intake] publish on release failed; the row stays at its capped level', {
      documentId: row.id, error: err.message, stack: err.stack
    });
    await recordRefusal(row, 'publish-failed', store);
    return;
  }
  if (result.status !== 'published') {
    logger.warn('[intake] publish on release dropped', { documentId: row.id, reason: result.status });
    if (result.status === NOT_PUBLIC) await recordRefusal(row, NOT_PUBLIC, store);
    return;
  }
  audit.auditEvent(null, {
    action: 'record.widen',
    targetType: 'document',
    targetId: row.id,
    projectId: row.projectId,
    detail: {
      from: result.from, to: 4, confirmed: false,
      reason: 'publish on upload', requestedBy: row.publishRequestedBy ?? null
    }
  });
}

/** A step after the release has landed: a failure is logged and never undoes it. */
async function quietly(step, row, run) {
  try {
    await run();
  } catch (err) {
    logger.error(`[intake] ${step} after release failed`, { documentId: row.id, error: err.message, stack: err.stack });
  }
}

/**
 * Index the saved row, then queue its Eagle copy and its extraction. Separate queues, so Eagle
 * never waits for docling.
 */
async function afterRelease(saved) {
  if (!saved || saved.scanStatus !== 'clean') {
    logger.warn('[intake] released row not readable as clean; index and queues skipped', {
      documentId: saved ? saved.id : null
    });
    return;
  }
  await indexDocumentsNow([saved]);
  await quietly('sync-out enqueue', saved, () => syncOut.enqueueQuietly(saved, { kind: DOCUMENT }));
  await quietly('extraction enqueue', saved, () => extraction.enqueueExtraction(saved, 'intake'));
}

/** One try of the release write, capped at the parent read after `current` (as in `tryPublish`) and guarded on its etag. */
async function trySettle(current, fields, store) {
  if (!current) return { status: 'raced' };
  const access = await releaseAccess(current);
  const settled = await store.settle(current, { ...fields, ...access.fields }, { etag: current._etag });
  return { status: settled ? 'released' : 'raced', row: current, publish: access.publish };
}

/** Throws when every try lost: the row stays pending with its upload in place, and the next sweep releases it. */
async function settleRelease(row, fields, store) {
  const result = await writeGuarded({
    existing: row,
    reread: async () => {
      const stored = await store.findById(row.id);
      return stored && stored.scanStatus === 'pending' ? stored : null;
    },
    attempt: current => trySettle(current, fields, store),
    onLost: (_current, attempt) => logger.warn('[intake] row changed during release', { documentId: row.id, attempt })
  });
  if (result.status === 'conflict') throw new Error('the row changed on every try to release it; it stays pending');
  return result;
}

/** `listed` is the pending listing's few columns; what the uploader asked for is on the full row. */
async function release(listed, scan, deps) {
  const { store, blobs, nrs } = deps;
  const row = await store.findById(listed.id);
  if (!row) {
    logger.warn('[intake] row gone before release', { documentId: listed.id });
    return { outcome: 'raced', sizeBytes: null };
  }
  const client = blobs.staging();
  const stat = await client.statObject(listed.id);
  if (!stat) {
    logger.warn('[intake] clean result but the upload is gone; the sweep will reject it', { documentId: listed.id });
    return { outcome: 'missing', sizeBytes: null };
  }
  // The client may overwrite while its upload link lives; the new bytes get their own scan and tag.
  const etag = scan.eTag;
  if (!etag || (stat.etag && bareEtag(etag) !== bareEtag(stat.etag))) {
    logger.warn('[intake] clean result is for an overwritten upload, ignored', { documentId: listed.id });
    return { outcome: 'stale', sizeBytes: stat.size };
  }

  const key = objectKeyFor(row);
  let copied;
  try {
    if (row.documentSource === documents.UPDATE_SOURCE && !(await isUpdateImageBlob(client, row, stat, etag))) {
      return reject(listed, scan, 'not-an-image', deps);
    }
    copied = await copyToStore(client, listed.id, { nrs, key, stat, etag });
  } catch (err) {
    if (!changedSinceScan(err)) throw err;
    logger.warn('[intake] upload changed after its scan; nothing released, the row stays pending', {
      documentId: listed.id, key, error: err.message
    });
    return { outcome: 'stale', sizeBytes: stat.size };
  }
  const released = await settleRelease(row, {
    scanStatus: 'clean', scanResult: scan.result, scannedAt: scan.scannedAt, scanSizeBytes: stat.size,
    s3Key: key, ...copied, ...(stat.contentType ? { mimeType: stat.contentType } : {})
  }, store);
  if (released.status === 'raced') {
    logger.warn('[intake] row settled by another writer while releasing', { documentId: listed.id, key });
    return { outcome: 'raced', sizeBytes: stat.size };
  }
  if (released.publish) await publish(released.row, store);
  await client.removeObject(listed.id);
  await afterRelease(await store.findById(listed.id));
  return { outcome: 'clean', sizeBytes: stat.size };
}

async function reject(row, scan, reason, { store, blobs }) {
  const stat = await moveToQuarantine(blobs.quarantine(), row.id);
  const malwareNames = scan.malwareNames || [];
  const sizeBytes = stat ? stat.size : null;
  const settled = await store.settle(row, {
    scanStatus: 'rejected', scanResult: scan.result || null, scanRejectReason: reason,
    malwareNames, scannedAt: scan.scannedAt, scanSizeBytes: sizeBytes, read: [], isPublished: false
  });
  logger.warn('intake quarantined', {
    documentId: row.id, result: scan.result, reason, malwareNames, moved: Boolean(stat)
  });
  return { outcome: settled ? 'rejected' : 'raced', sizeBytes };
}

/**
 * `scan.eTag` is the blob the result was read from. Throws on a storage or Cosmos failure; the row
 * stays pending.
 */
async function applyScanResult(row, scan, deps) {
  const started = Date.now();
  const decision = decide(scan.result);
  const { outcome, sizeBytes } = decision.status === 'clean'
    ? await release(row, scan, deps)
    : await reject(row, scan, decision.reason, deps);
  logger.info('intake scanned', {
    documentId: row.id, result: scan.result, outcome, sizeBytes, durationMs: Date.now() - started
  });
  return outcome;
}

/** Reject an upload Defender will never scan. No scan time, so its bytes do not count toward the cap. */
async function rejectUnscannable(row, reason, deps) {
  const { outcome } = await reject(row, { result: null, scannedAt: null, malwareNames: [] }, reason, deps);
  return outcome;
}

module.exports = { applyScanResult, rejectUnscannable, objectKeyFor };
