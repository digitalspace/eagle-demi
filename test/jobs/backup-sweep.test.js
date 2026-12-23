'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { Readable } = require('stream');

// Job first: once the logger loads, its exception handler turns a failed require into a pass.
const { run } = require('../../src/jobs/backup-sweep');
const { logger } = require('../../src/utils/logger');
const config = require('../../src/config');
const azureBlob = require('../../src/storage/azureBlob');
const { systemAccess, visibilityFor } = require('../../src/helpers/access-sql');

const BUCKET = 'zdspnb';
const NOW = new Date('2026-12-02T12:00:00Z');
const md5 = buf => crypto.createHash('md5').update(buf).digest('hex');
const PDF = Buffer.from('%PDF-1.7 original bytes');

/** Objects are `{ body, statSize? }`; `statSize` is a stat that disagrees with the bytes. */
function fakeSource(objects) {
  return {
    async statObject(bucket, key) {
      const o = objects[key];
      if (!o) throw Object.assign(new Error('Not Found'), { code: 'NotFound' });
      return { size: o.statSize ?? o.body.length, etag: md5(o.body), metaData: { 'content-type': 'application/pdf' } };
    },
    async getObject(bucket, key) {
      return Readable.from([objects[key].body]);
    }
  };
}

/** The `originals` container. `onCommit` runs inside a commit, before it lands. */
function fakeOriginals(names = [], { onCommit } = {}) {
  const blobs = new Map(names.map(name => [name, { listed: true }]));
  const staged = new Map();
  const existsAsked = [];
  return {
    blobs, existsAsked,
    async *listBlobsFlat() {
      for (const name of blobs.keys()) yield { name };
    },
    getBlockBlobClient(name) {
      return {
        async exists() { existsAsked.push(name); return blobs.has(name); },
        async stageBlock(id, body) {
          if (!staged.has(name)) staged.set(name, new Map());
          staged.get(name).set(id, Buffer.from(body));
        },
        async commitBlockList(ids, opts) {
          if (onCommit) await onCommit(name);
          if (blobs.has(name) && opts.conditions.ifNoneMatch === '*') {
            throw Object.assign(new Error('BlobAlreadyExists'), { statusCode: 409 });
          }
          blobs.set(name, {
            body: Buffer.concat(ids.map(id => staged.get(name).get(id))),
            tier: opts.tier, conditions: opts.conditions, metadata: opts.metadata
          });
        }
      };
    }
  };
}

function logs(t) {
  const lines = { info: [], error: [] };
  for (const level of ['info', 'warn', 'error']) {
    t.mock.method(logger, level, (message) => { (lines[level] || []).push(message); });
  }
  return lines;
}

/** Runs one pass over `rows`; `specs` collects every query the pass sent. */
function sweep({ full = false, rows, objects = {}, originals = fakeOriginals(), ...rest }) {
  const specs = [];
  const result = run({ full }, {
    readRows: async (spec) => { specs.push(spec); return rows; },
    source: fakeSource(objects), originals, bucket: BUCKET,
    now: () => NOW, sleep: async () => {}, ...rest
  });
  return { result, specs, originals };
}

test('a row with no archive blob is committed to Archive, create-only, with the source ETag', async (t) => {
  const log = logs(t);
  const { result, originals } = sweep({ rows: [{ id: 'd1', s3Key: 'p1/a.pdf' }], objects: { 'p1/a.pdf': { body: PDF } } });
  await result;

  const blob = originals.blobs.get('p1/a.pdf');
  assert.ok(blob.body.equals(PDF));
  assert.strictEqual(blob.tier, 'Archive');
  assert.deepStrictEqual(blob.conditions, { ifNoneMatch: '*' });
  assert.strictEqual(blob.metadata.sourceetag, md5(PDF));
  // The alert parses `failed=` at the end of this one line.
  assert.deepStrictEqual(log.info, ['[backup-sweep] pass=recent rows=1 keys=1 deferred=0 ' +
    'copied=1 present=0 held=0 missingInSource=0 mismatch=0 failed=0']);
});

/** The Azure documents container, as the primary store, with Content-MD5 set and an opaque etag. */
function fakeDocuments(objects) {
  return {
    getBlockBlobClient(key) {
      const body = objects[key];
      return {
        async getProperties() {
          if (!body) throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
          return { contentLength: body.length, etag: '"0x8DE1"', contentMD5: Buffer.from(md5(body), 'hex') };
        },
        async download() { return { readableStreamBody: Readable.from([body]) }; }
      };
    }
  };
}

/** One pass with STORAGE_BACKEND=azure, reading `documents` as the primary store. */
function azureSweep(t, rows, documents) {
  logs(t);
  const prev = { storageBackend: config.storageBackend, azureStorageContainer: config.azureStorageContainer };
  Object.assign(config, { storageBackend: 'azure', azureStorageContainer: 'documents-test' });
  t.after(() => Object.assign(config, prev));
  t.mock.method(azureBlob, 'getContainerClient', () => fakeDocuments(documents));
  return sweep({ rows, source: undefined, bucket: undefined });
}

test('with STORAGE_BACKEND=azure a new row is archived from the documents container', async (t) => {
  const { result, originals } = azureSweep(t, [{ id: 'd1', s3Key: 'p1/a.pdf' }], { 'p1/a.pdf': PDF });
  await result;

  const blob = originals.blobs.get('p1/a.pdf');
  assert.strictEqual(blob?.metadata.md5, md5(PDF));
  assert.strictEqual(blob.metadata.sourcebucket, 'documents-test');
});

test('with STORAGE_BACKEND=azure a row with no blob is counted missing, not failed', async (t) => {
  const { result, originals } = azureSweep(t, [{ id: 'd1', s3Key: 'p1/gone.pdf' }], {});
  const summary = await result;

  assert.deepStrictEqual([summary.missingInSource, summary.failed], [1, 0]);
  assert.strictEqual(originals.blobs.size, 0);
});

test('a row whose blob is already archived writes nothing', async (t) => {
  const log = logs(t);
  const originals = fakeOriginals(['p1/a.pdf']);
  const { result } = sweep({ rows: [{ id: 'd1', s3Key: 'p1/a.pdf' }], objects: { 'p1/a.pdf': { body: PDF } }, originals });

  assert.strictEqual((await result).present, 1);
  assert.deepStrictEqual(originals.blobs.get('p1/a.pdf'), { listed: true });
  // A run that copies nothing still logs the line the alert waits for.
  assert.match(log.info[0], / copied=0 present=1 .*failed=0$/);
});

const HELD = {
  titled: { status: 'titled', sourceKey: 'p1/a.pdf' },
  'needs-review': { status: 'needs-review', sourceKey: 'p1/a.pdf' },
  'in flight': { sourceKey: 'p1/a.pdf', inFlight: { backupKey: 'x' } }
};

for (const [state, pdfTitle] of Object.entries(HELD)) {
  test(`a ${state} row with no archive blob is held, not copied, and logged as an error`, async (t) => {
    const log = logs(t);
    const { result, originals } = sweep({
      rows: [{ id: 'd1', s3Key: 'p1/a.pdf', pdfTitle }], objects: { 'p1/a.pdf': { body: PDF } }
    });

    assert.strictEqual((await result).held, 1);
    assert.strictEqual(originals.blobs.size, 0);
    assert.match(log.error.join('\n'), /\[backup-sweep\] held.*p1\/a\.pdf/);
  });
}

// Held forever, the new file would never be archived and its leases would be refused with no-backup.
test('a titled record made for a replaced file does not hold the current file', async (t) => {
  logs(t);
  const { result, originals } = sweep({
    rows: [{ id: 'd1', s3Key: 'p1/a.pdf', pdfTitle: { status: 'titled', sourceKey: 'p1/old.pdf' } }],
    objects: { 'p1/a.pdf': { body: PDF } }
  });

  assert.strictEqual((await result).copied, 1);
  assert.ok(originals.blobs.get('p1/a.pdf').body.equals(PDF));
});

test('the recent pass reads only rows whose _ts is within the last 2 hours', async (t) => {
  logs(t);
  const { result, specs } = sweep({ rows: [] });
  await result;

  assert.match(specs[0].query, /c\._ts >= @since/);
  assert.deepStrictEqual(specs[0].parameters.find(p => p.name === '@since'),
    { name: '@since', value: NOW.getTime() / 1000 - 2 * 60 * 60 });
});

test('both passes read under system access', async (t) => {
  logs(t);
  const recent = sweep({ rows: [] });
  const full = sweep({ full: true, rows: [] });
  await Promise.all([recent.result, full.result]);

  const clause = `(${visibilityFor(systemAccess(), 'projectId').clause})`;
  assert.ok(recent.specs[0].query.includes(clause), recent.specs[0].query);
  assert.ok(full.specs[0].query.includes(clause), full.specs[0].query);
});

test('the full pass reads every row and copies only names the archive listing lacks', async (t) => {
  logs(t);
  const originals = fakeOriginals(['p1/old.pdf']);
  const { result, specs } = sweep({
    full: true, originals,
    rows: [{ id: 'd1', s3Key: 'p1/old.pdf' }, { id: 'd2', s3Key: 'p1/new.pdf' }],
    objects: { 'p1/old.pdf': { body: PDF }, 'p1/new.pdf': { body: PDF } }
  });
  const summary = await result;

  assert.doesNotMatch(specs[0].query, /_ts/);
  assert.deepStrictEqual([summary.present, summary.copied], [1, 1]);
  assert.ok(!originals.existsAsked.includes('p1/old.pdf'), 'a listed name needs no HEAD');
  assert.ok(originals.blobs.get('p1/new.pdf').body.equals(PDF));
});

test('the time budget stops new copies but lets the copy in progress finish', async (t) => {
  logs(t);
  let clock = NOW.getTime();
  // The first commit runs past the budget.
  const originals = fakeOriginals([], { onCommit: async () => { clock += 10 * 60 * 1000; } });
  const { result } = sweep({
    originals, now: () => new Date(clock), concurrency: 1,
    rows: [{ id: 'd1', s3Key: 'p1/a.pdf' }, { id: 'd2', s3Key: 'p1/b.pdf' }],
    objects: { 'p1/a.pdf': { body: PDF }, 'p1/b.pdf': { body: PDF } }
  });
  const summary = await result;

  assert.deepStrictEqual([summary.copied, summary.deferred], [1, 1]);
  assert.ok(originals.blobs.get('p1/a.pdf').body.equals(PDF));
  assert.ok(!originals.blobs.has('p1/b.pdf'));
});

test('a failed copy is counted and the rest of the run goes on', async (t) => {
  const log = logs(t);
  const { result, originals } = sweep({
    rows: [{ id: 'd1', s3Key: 'p1/bad.pdf' }, { id: 'd2', s3Key: 'p1/good.pdf' }],
    objects: { 'p1/bad.pdf': { body: PDF, statSize: PDF.length + 1 }, 'p1/good.pdf': { body: PDF } }
  });
  const summary = await result;

  assert.deepStrictEqual([summary.mismatch, summary.failed, summary.copied], [1, 1, 1]);
  assert.ok(originals.blobs.has('p1/good.pdf'));
  assert.match(log.error.join('\n'), /p1\/bad\.pdf: size mismatch/);
});
