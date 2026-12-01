'use strict';

/**
 * Stateful in-memory stand-ins, so tests assert where bytes and rows ended up rather than which
 * calls were made.
 */

const { PassThrough, Readable } = require('node:stream');
const { logger } = require('../../src/utils/logger');
const { PATCH_MAX_OPERATIONS } = require('../../src/db/cosmos-nosql');
const { patchesFor } = require('../../src/intake/store');

const ACCOUNT = 'demiintest';
const INTAKE_VARS = [
  'INTAKE_STORAGE_ACCOUNT', 'INTAKE_INCOMING_CONTAINER', 'INTAKE_QUARANTINE_CONTAINER',
  'INTAKE_QUARANTINE_CLIENT_ID', 'INTAKE_SWEEP_SCHEDULE', 'INTAKE_PENDING_TIMEOUT_HOURS',
  'INTAKE_CAP_GB_PER_MONTH'
];

/** Set the INTAKE_* settings for one test; anything not named is cleared. Restored after. */
function setIntakeEnv(t, values = { INTAKE_STORAGE_ACCOUNT: ACCOUNT }) {
  const saved = INTAKE_VARS.map(v => [v, process.env[v]]);
  for (const v of INTAKE_VARS) {
    if (values[v] === undefined) delete process.env[v];
    else process.env[v] = values[v];
  }
  t.after(() => {
    for (const [v, value] of saved) {
      if (value === undefined) delete process.env[v];
      else process.env[v] = value;
    }
  });
}

/**
 * Rows by id. `settle` only lands on a pending row, as the real conditional patch does, and throws
 * on a field set the real store would send as a patch over the Cosmos operation limit.
 */
function fakeStore(rows) {
  const byId = new Map(rows.map(r => [r.id, { ...r }]));
  return {
    rows: byId,
    async findById(id) { return byId.has(id) ? { ...byId.get(id) } : null; },
    async settle(row, fields) {
      const widest = Math.max(...patchesFor(fields).map(ops => ops.length));
      if (widest > PATCH_MAX_OPERATIONS) {
        throw new RangeError(`[Cosmos] patch() supports at most ${PATCH_MAX_OPERATIONS} operations, got ${widest}.`);
      }
      const stored = byId.get(row.id);
      if (!stored || stored.scanStatus !== 'pending') return false;
      Object.assign(stored, fields);
      return true;
    },
    /** Pages of pending rows, oldest first; the token is the next page's start index. */
    async listPending({ pageSize, continuationToken = 0 }) {
      const pending = [...byId.values()].filter(r => r.scanStatus === 'pending')
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const end = continuationToken + pageSize;
      return {
        items: pending.slice(continuationToken, end).map(r => ({ ...r })),
        continuationToken: end < pending.length ? end : undefined
      };
    },
    async countPendingAfter(createdAt) {
      return [...byId.values()].filter(r => r.scanStatus === 'pending' && r.createdAt > createdAt).length;
    },
    async listStalePending(cutoff) {
      return [...byId.values()].filter(r => r.scanStatus === 'pending' && r.createdAt < cutoff);
    },
    async listNoUploadSince(since) {
      return [...byId.values()].filter(r =>
        r.scanStatus === 'rejected' && r.scanRejectReason === 'no-upload' && r.createdAt >= since);
    },
    async scannedBytesBetween(from, to) {
      return [...byId.values()]
        .filter(r => r.scannedAt >= from && r.scannedAt < to && typeof r.scanSizeBytes === 'number')
        .reduce((sum, r) => sum + r.scanSizeBytes, 0);
    }
  };
}

/**
 * The intake account: `incoming` seeded with `{ id: { bytes, size?, etag, contentType, lastModified, tags } }`.
 * Set `denyTags` to a set of ids, or true for all, to answer their tag reads with 403.
 */
function fakeAccount(incoming = {}) {
  const containers = { incoming: new Map(Object.entries(incoming)), quarantine: new Map() };
  const account = { containers, denyTags: null };
  const client = {
    async statObject(key) {
      const blob = containers.incoming.get(key);
      return blob ? {
        size: blob.size ?? blob.bytes.length, etag: blob.etag, contentType: blob.contentType || null,
        lastModified: blob.lastModified || null
      } : null;
    },
    async getTags(key) {
      if (account.denyTags === true || (account.denyTags && account.denyTags.has(key))) {
        throw Object.assign(new Error('This request is not authorized'), {
          statusCode: 403, code: 'AuthorizationPermissionMismatch'
        });
      }
      const blob = containers.incoming.get(key);
      return blob ? { ...blob.tags } : null;
    },
    async getRangeStream(key, offset, length, { ifMatch } = {}) {
      const blob = containers.incoming.get(key);
      if (ifMatch && ifMatch.replace(/"/g, '') !== String(blob.etag).replace(/"/g, '')) {
        throw Object.assign(new Error('The condition specified using HTTP conditional header(s) is not met.'), {
          statusCode: 412, code: 'ConditionNotMet'
        });
      }
      return Readable.from([blob.bytes.subarray(offset, offset + length)]);
    },
    async copyObject(src, dest, { destContainer } = {}) {
      containers[destContainer || 'incoming'].set(dest, containers.incoming.get(src));
      return {};
    },
    async removeObject(key) { containers.incoming.delete(key); }
  };
  account.blobs = { staging: () => client, quarantine: () => client };
  return account;
}

/**
 * The object store: what was written, keyed by object key. Reads the body as minio does, by pipe
 * with no error listener on the body, so a body that errors is uncaught and fails the test.
 */
function fakeNrs() {
  const objects = new Map();
  return {
    objects,
    async putObjectStream(key, stream, contentType) {
      const sink = new PassThrough();
      const parts = [];
      await new Promise((resolve, reject) => {
        stream.pipe(sink).on('error', reject);
        sink.on('data', part => parts.push(part)).on('end', resolve);
      });
      objects.set(key, { bytes: Buffer.concat(parts), contentType });
      return key;
    },
    async removeObject(key) { objects.delete(key); }
  };
}

/** Every logger call, by level, as `{ message, meta }`. */
function recordLogs(t) {
  const logs = { debug: [], info: [], warn: [], error: [] };
  for (const level of Object.keys(logs)) {
    t.mock.method(logger, level, (message, meta) => { logs[level].push({ message, meta }); });
  }
  logs.all = () => [...logs.debug, ...logs.info, ...logs.warn, ...logs.error];
  return logs;
}

module.exports = { ACCOUNT, setIntakeEnv, fakeStore, fakeAccount, fakeNrs, recordLogs };
