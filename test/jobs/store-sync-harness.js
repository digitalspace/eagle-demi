'use strict';

const assert = require('node:assert');
const crypto = require('crypto');
const { PassThrough, Readable } = require('stream');
const { SEALED_TOKEN } = require('../../src/helpers/access-sql');

const NOW = new Date('2026-12-04T12:00:00Z');
const md5 = buf => crypto.createHash('md5').update(buf).digest('hex');
const restError = (statusCode, errorCode) =>
  Object.assign(new Error(''), { name: 'RestError', statusCode, details: { errorCode } });

/**
 * A container on a versioned account. Put Blob, Put Block List, Copy Blob and Set Blob Metadata each
 * add a version and a new etag; Copy Blob keeps the source Content-MD5. `writes` logs the sync's writes.
 */
function fakeContainer() {
  const blobs = new Map();
  const writes = [];
  const staged = new Map();
  let seq = 0;
  const commit = (name, fields) => {
    seq++;
    const blob = { metadata: {}, contentType: 'application/pdf', ...fields, etag: `"0x8DD${seq}"`, versionId: `v${seq}` };
    blobs.set(name, blob);
    return blob;
  };
  const check = (name, conditions = {}) => {
    const blob = blobs.get(name);
    if (conditions.ifNoneMatch === '*' && blob) throw restError(409, 'BlobAlreadyExists');
    if (conditions.ifMatch && (!blob || blob.etag !== conditions.ifMatch)) throw restError(412, 'ConditionNotMet');
  };
  const client = name => ({
    async exists() { return blobs.has(name); },
    async getProperties() {
      const b = blobs.get(name);
      if (!b) throw restError(404, 'BlobNotFound');
      return {
        contentLength: b.body.length, contentMD5: b.md5, etag: b.etag, versionId: b.versionId,
        contentType: b.contentType, metadata: b.metadata
      };
    },
    async stageBlock(id, body) {
      if (!staged.has(name)) staged.set(name, new Map());
      staged.get(name).set(id, Buffer.from(body));
    },
    async commitBlockList(ids, opts) {
      writes.push(['commit', name]);
      check(name, opts.conditions);
      const blocks = staged.get(name);
      staged.delete(name);
      commit(name, {
        body: Buffer.concat(ids.map(id => blocks.get(id))), md5: opts.blobHTTPHeaders.blobContentMD5,
        contentType: opts.blobHTTPHeaders.blobContentType, metadata: opts.metadata || {}, tier: opts.tier
      });
    },
    async upload(body, length, opts = {}) {
      writes.push(['upload', name]);
      check(name, opts.conditions);
      commit(name, { body: Buffer.from(body), md5: crypto.createHash('md5').update(body).digest(), metadata: opts.metadata || {} });
    },
    async setMetadata(metadata) {
      writes.push(['setMetadata', name]);
      commit(name, { ...blobs.get(name), metadata });
    },
    async download(offset, count, opts = {}) {
      check(name, opts.conditions);
      if (!blobs.has(name)) throw restError(404, 'BlobNotFound');
      return { readableStreamBody: Readable.from([blobs.get(name).body]) };
    },
    async delete(opts = {}) {
      writes.push(['delete', name]);
      if (!blobs.has(name)) throw restError(404, 'BlobNotFound');
      check(name, opts.conditions);
      blobs.delete(name);
    },
    async deleteIfExists() {
      writes.push(['delete', name]);
      return { succeeded: blobs.delete(name) };
    }
  });
  return {
    blobs, writes,
    async exists() { return true; },
    getBlockBlobClient: client,
    async *listBlobsFlat({ includeMetadata } = {}) {
      for (const [name, b] of blobs) {
        yield {
          name, versionId: b.versionId, metadata: includeMetadata ? b.metadata : undefined,
          properties: { contentLength: b.body.length, contentMD5: b.md5, etag: b.etag, contentType: b.contentType }
        };
      }
    },
    /** A DEMI write: Put Blob with the Content-MD5 the writer sent, or none. */
    put(name, body, { withMd5 = true } = {}) {
      return commit(name, { body, md5: withMd5 ? crypto.createHash('md5').update(body).digest() : undefined });
    },
    /** Copy Blob, as storage `copyObject` does for a backup or a restore. */
    copy(src, dest) {
      const from = blobs.get(src);
      return commit(dest, { body: from.body, md5: from.md5, contentType: from.contentType });
    }
  };
}

/**
 * The NRS bucket through the minio backend's methods. A multipart object's etag is not its md5. As in the
 * minio client, a put whose body breaks never settles and stores nothing, and one whose body ends is stored.
 */
function fakeNrs() {
  const objects = new Map();
  const writes = [];
  let parts = 0;
  return {
    objects, writes,
    set(key, body, { multipart = false } = {}) {
      objects.set(key, { body, etag: multipart ? `${md5(Buffer.from(`parts${++parts}`))}-2` : md5(body) });
    },
    async statObject(key) {
      const o = objects.get(key);
      if (!o) return null;
      return { size: o.body.length, etag: o.etag, contentType: 'application/pdf' };
    },
    async getObjectStream(key) { return Readable.from([objects.get(key).body]); },
    async putObjectStream(key, stream) {
      writes.push(['put', key]);
      const chunks = [];
      for await (const chunk of stream.pipe(new PassThrough({ objectMode: true }))) chunks.push(chunk);
      objects.set(key, { body: Buffer.concat(chunks), etag: md5(Buffer.concat(chunks)) });
    },
    async removeObject(key) {
      writes.push(['remove', key]);
      objects.delete(key);
    },
    async *listObjects() {
      for (const [name, o] of objects) yield { name, size: o.body.length, etag: `"${o.etag}"` };
    }
  };
}

function world({ backend = 'azure' } = {}) {
  return { docs: fakeContainer(), state: fakeContainer(), nrs: fakeNrs(), backend, enqueued: [] };
}

const versionsOf = container => new Map([...container.blobs].map(([name, b]) => [name, `${b.etag}|${b.versionId}`]));

/** `rows` as Cosmos answers `spec`: sealed and deleted rows drop out only where the query filters on them. */
function answer(rows, { query, parameters }) {
  const key = parameters.find(p => p.name === '@key');
  return rows.filter(row => (!key || row.s3Key === key.value) &&
    !(query.includes('c.read') && (row.read || []).includes(SEALED_TOKEN)) &&
    !(query.includes('c.isDeleted =') && row.isDeleted === true));
}

/**
 * One pass over the fakes. Every pass also checks that the documents container saw only content
 * copies and deletes, and that only the keys counted `toAzure` or `azureRemoved` changed etag or version.
 */
async function pass(run, w, { full = false, rows = [], ...deps } = {}) {
  const before = versionsOf(w.docs);
  const writesBefore = w.docs.writes.length;
  const summary = await run({ full }, {
    readRows: async spec => answer(rows, spec), docs: w.docs, state: w.state, nrs: w.nrs, backend: w.backend,
    enqueueExtraction: async (row) => { w.enqueued.push(row.id); return true; },
    now: () => NOW, sleep: async () => {}, timeoutMs: 50, copyTimeoutMs: 200, ...deps
  });
  const after = versionsOf(w.docs);
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(k => before.get(k) !== after.get(k));
  const ops = w.docs.writes.slice(writesBefore).map(([op]) => op);
  assert.deepStrictEqual(ops.filter(op => op !== 'commit' && op !== 'delete'), [], 'no metadata or record write on a document blob');
  assert.strictEqual(changed.length, summary.toAzure + summary.azureRemoved, `changed: ${changed.join(', ')}`);
  return summary;
}

const SETTLED = ['toAzure', 'toNrs', 'nrsRemoved', 'azureRemoved', 'conflict', 'held', 'noMd5', 'deferred', 'failed'];

/** A second, full pass finds nothing left to do. */
async function settles(run, w, rows) {
  const summary = await pass(run, w, { full: true, rows });
  for (const counter of SETTLED) assert.strictEqual(summary[counter], 0, `second pass ${counter}=${summary[counter]}`);
  return summary;
}

module.exports = { NOW, md5, world, pass, settles };
