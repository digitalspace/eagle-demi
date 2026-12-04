'use strict';

// The in-memory object store keeps versions and honours copy-source If-Match like the NRS bucket,
// so "the original is still whole" is checked against real bytes.

const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const documents = require('../../src/repositories/documents');
const cosmos = require('../../src/db/cosmos-nosql');
const storage = require('../../src/storage');
const azureBlob = require('../../src/storage/azureBlob');
const backupCheck = require('../../src/helpers/backup-check');
const controller = require('../../src/controllers/nosql/pdf-title');
const { makeRes } = require('../../src/http/router');
const { readForLevel } = require('../../src/helpers/access-sql');

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'pdf-title');
const fixture = name => fs.readFileSync(path.join(FIXTURES, name));
const realGate = backupCheck.assertBackedUp;

const KEY = 'etl/p1/report.pdf';
const BACKUP = storage.backupKeyFor(KEY);
const ORIGINAL = fixture('classic-info.original.pdf');
const TITLED = fixture('classic-info.titled.pdf');
const RETITLED = fixture('classic-info.retitled.pdf');
const XMP_ORIGINAL = fixture('classic-xmp.original.pdf');
const XMP_TITLED = fixture('classic-xmp.titled.pdf');
/** The titles TITLED and RETITLED carry. */
const FIRST = 'Site C Report, Final (2026) é';
const SECOND = 'Site C Report';

// Mongo ObjectIds, as the seed and the Eagle push write `id`. No `eaglePushedAt`: the seed never sets it.
const ID = '5f1d7a3c9b2e4d6f8a0b1c2d';
const ID2 = '5f1d7a3c9b2e4d6f8a0b1c2e';

const DOC = {
  id: ID,
  projectId: 'p1',
  s3Key: KEY,
  displayName: FIRST,
  mimeType: 'application/pdf',
  fileExt: 'pdf',
  fileSize: ORIGINAL.length,
  read: readForLevel(4)
};

const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const md5Hex = b => crypto.createHash('md5').update(b).digest('hex');
const md5B64 = b => crypto.createHash('md5').update(b).digest('base64');
const clone = v => structuredClone(v);
const past = () => new Date(Date.now() - 1000).toISOString();

/** The last /Producer key turned into /AA, an action key the titler never writes. */
function withAction(bytes) {
  const text = bytes.toString('latin1');
  const at = text.lastIndexOf('/Producer');
  return Buffer.from(`${text.slice(0, at)}/AA      ${text.slice(at + 9)}`, 'latin1');
}

/** The real backup gate over an archive that holds `bytes` with Content-MD5, as the backup copy writes it. */
function archiveGate(bytes) {
  const props = { contentLength: bytes.length, contentMD5: crypto.createHash('md5').update(bytes).digest(), accessTier: 'Archive' };
  const containerClient = { getBlobClient: () => ({ getProperties: async () => props }) };
  return (key, stat) => realGate(key, stat, { account: 'eaglebaktest', container: 'originals', containerClient });
}

/**
 * Rows by id, objects by key with versions, and every call worth asserting on. `azure` gives every
 * write an opaque `0x…` ETag and keeps Content-MD5, and the PUT needs the facade's Azure headers.
 */
function world(t, { rows = [DOC], objects = { [KEY]: ORIGINAL }, gate = { ok: true }, azure = false } = {}) {
  const db = new Map(rows.map((row, i) => [row.id, { ...clone(row), _etag: `e${i}` }]));
  const store = new Map();
  let version = 0;
  const put = (key, bytes, contentType = 'application/pdf') => {
    version += 1;
    store.set(key, {
      bytes, etag: azure ? `0x8DE${version}` : md5Hex(bytes), contentMd5: azure ? md5Hex(bytes) : null, versionId: `v${version}`, contentType
    });
  };
  for (const [key, bytes] of Object.entries(objects)) put(key, bytes);

  const calls = { patches: [], removes: [], copies: [], uploads: [], gate: [], ranges: [] };

  t.mock.method(documents, 'readForWrite', async (id) => (db.has(id) ? clone(db.get(id)) : null));
  t.mock.method(cosmos, 'patch', async (container, id, pk, ops, condition, etag) => {
    const row = db.get(id);
    if (etag !== row._etag) throw Object.assign(new Error('precondition'), { code: 412 });
    calls.patches.push(ops);
    for (const op of ops) row[op.path.slice(1)] = clone(op.value);
    row._etag = `${row._etag}+`;
    return clone(row);
  });
  t.mock.method(cosmos, 'query', async (container, spec) => {
    const all = [...db.values()].map(clone);
    if (spec.query.includes('ARRAY_CONTAINS(@keys')) {
      const keys = spec.parameters[0].value;
      return { items: all.filter(r => keys.includes(r.s3Key)).map(r => ({ id: r.id, s3Key: r.s3Key })) };
    }
    if (spec.query.includes('lease.expiresAt <')) {
      const now = spec.parameters[0].value;
      return { items: all.filter(r => r.pdfTitle && r.pdfTitle.lease && r.pdfTitle.lease.expiresAt < now) };
    }
    return {
      items: all.filter(r => r.s3Key && (r.read.includes('public') || (r.pdfTitle && r.pdfTitle.status === 'titled'))),
      continuationToken: undefined
    };
  });

  t.mock.method(storage, 'statObject', async (key) => {
    const o = store.get(key);
    return o ? { size: o.bytes.length, contentType: o.contentType, etag: o.etag, contentMd5: o.contentMd5, versionId: o.versionId } : null;
  });
  t.mock.method(storage, 'copyObject', async (src, dest, { ifSourceEtag }) => {
    calls.copies.push({ src, dest, ifSourceEtag });
    const o = store.get(src);
    if (!o || o.etag !== ifSourceEtag) throw Object.assign(new Error('PreconditionFailed'), { code: 'PreconditionFailed' });
    if (dest === storage.backupKeyFor(src) && store.has(dest)) throw Object.assign(new Error('exists'), { code: 'BACKUP_EXISTS' });
    put(dest, o.bytes, o.contentType);
    return { etag: store.get(dest).etag, versionId: store.get(dest).versionId };
  });
  t.mock.method(storage, 'removeObject', async (key, opts) => {
    calls.removes.push({ key, versionId: opts && opts.versionId });
    if (opts && opts.versionId && store.get(key) && store.get(key).versionId === opts.versionId) store.delete(key);
  });
  t.mock.method(storage, 'getObjectStream', async (key) => {
    const bytes = store.get(key).bytes;
    // Several chunks, so prefix, tail and scan are exercised across chunk edges.
    return Readable.from([0, 100, 333, 700].map((at, i, all) => bytes.subarray(at, all[i + 1])).filter(b => b.length));
  });
  t.mock.method(storage, 'readRange', async (key, offset, length, { versionId } = {}) => {
    calls.ranges.push({ key, offset, length, versionId });
    const o = store.get(key);
    if (!o || o.versionId !== versionId) throw new Error('NoSuchVersion');
    return o.bytes.subarray(offset, offset + length);
  });
  t.mock.method(storage, 'getDownloadUrl', async (key) => `https://store.test/${key}?sig=get`);
  t.mock.method(storage, 'getUploadUrl', async (key, opts) => {
    calls.uploads.push({ key, ...opts });
    return `https://store.test/${key}?sig=put`;
  });
  if (azure) t.mock.method(storage, 'uploadHeaders', azureBlob.uploadHeaders);
  t.mock.method(storage, 'writerSetsContentMd5', () => azure);
  t.mock.method(backupCheck, 'assertBackedUp', async (key, stat) => {
    calls.gate.push({ key, ...stat });
    return typeof gate === 'function' ? gate(key, stat) : gate;
  });

  /** The worker's PUT, with the store's Content-MD5 check and, when sent, If-Match. */
  function workerPut(key, bytes, headers) {
    const current = store.get(key);
    const ifMatch = String(headers['If-Match'] || '').replace(/"/g, '');
    if (current && ifMatch && ifMatch !== current.etag) return 412;
    if (headers['Content-MD5'] !== md5B64(bytes)) return 400;
    if (azure && headers['x-ms-blob-type'] !== 'BlockBlob') return 400;
    put(key, bytes, headers['Content-Type']);
    return 200;
  }

  const row = (id = ID) => db.get(id);
  const closePutWindow = (id = ID) => { row(id).pdfTitle.inFlight.putExpiresAt = new Date(Date.now() - 60000).toISOString(); };
  const expireLease = (id = ID) => { row(id).pdfTitle.lease.expiresAt = past(); };
  return { db, store, calls, put, workerPut, row, closePutWindow, expireLease };
}

async function call(handler, { id = ID, body, query = {}, keyId = 'worker' } = {}) {
  const res = makeRes('test');
  await handler({ params: { id }, query, body, headers: {}, user: { keyId } }, res);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

const lease = (opts) => call(controller.lease, opts);
const commit = (body, opts = {}) => call(controller.commit, { ...opts, body });
const report = (body, opts = {}) => call(controller.report, { ...opts, body });
const pending = async () => (await call(controller.listPending)).body.items;

function commitBody(leaseId, bytes, { first = true, original = ORIGINAL } = {}) {
  const body = { leaseId, newLength: bytes.length, newSha256: sha256(bytes), newMd5: md5B64(bytes) };
  if (first) Object.assign(body, { originalLength: original.length, originalSha256: sha256(original) });
  return body;
}

/** Lease, commit and PUT `bytes` as the worker would. */
async function titleOnce(w, bytes, { id = ID, first = true, query = {}, original } = {}) {
  const leased = await lease({ id, query });
  assert.equal(leased.status, 201, JSON.stringify(leased.body));
  const committed = await commit(commitBody(leased.body.leaseId, bytes, { first, original }), { id });
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  const putStatus = w.workerPut(w.row(id).s3Key, bytes, committed.body.headers);
  return { leased, committed, putStatus, leaseId: leased.body.leaseId };
}

async function titled(w) {
  const { leaseId } = await titleOnce(w, TITLED);
  w.closePutWindow();
  assert.equal((await report({ leaseId })).body.outcome, 'titled');
}

module.exports = {
  KEY, BACKUP, ORIGINAL, TITLED, RETITLED, XMP_ORIGINAL, XMP_TITLED, FIRST, SECOND, ID, ID2, DOC,
  sha256, md5Hex, md5B64, clone, past, fixture, withAction, archiveGate, world, call, lease, commit, report, pending, commitBody, titleOnce, titled
};
