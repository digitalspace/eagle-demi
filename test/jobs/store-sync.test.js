'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const { Readable } = require('stream');

// Job first: once the logger loads, its exception handler turns a failed require into a pass.
const { run, configured } = require('../../src/jobs/store-sync');
const config = require('../../src/config');
const { SEALED_TOKEN } = require('../../src/helpers/access-sql');
const { logger } = require('../../src/utils/logger');
const { NOW, md5, world, pass: passWith, settles: settlesWith } = require('./store-sync-harness');

const KEY = 'p1/a.pdf';
const BACKUP = `pdf-title-backup/${KEY}`;
const ROW = { id: 'doc1', projectId: 'p1', s3Key: KEY };
const TITLED_ROW = { ...ROW, pdfTitle: { status: 'titled', sourceKey: KEY } };
const ORIGINAL = Buffer.from('%PDF-1.7 original bytes');
const TITLED = Buffer.from('%PDF-1.7 titled bytes, longer');
const OTHER = Buffer.from('%PDF-1.7 other bytes');
const SAME_SIZE = Buffer.from('%PDF-1.7 ORIGINAL BYTES');

const pass = (w, opts) => passWith(run, w, opts);
const settles = (w, rows) => settlesWith(run, w, rows);
const body = (store, key) => (store.blobs || store.objects).get(key).body;
const record = (w, key) => w.state.blobs.get(key) && w.state.blobs.get(key).metadata;

function logs(t) {
  const lines = { info: [], warn: [], error: [] };
  for (const level of Object.keys(lines)) {
    t.mock.method(logger, level, (message) => { lines[level].push(message); });
  }
  return lines;
}

/** NRS holds `bytes` at KEY and one pass has copied it to Azure with its record. */
async function synced(w, bytes = ORIGINAL) {
  w.nrs.set(KEY, bytes);
  assert.strictEqual((await pass(w, { rows: [ROW] })).toAzure, 1);
}

/** `rows` uploaded through Azure and in step (origin demi), then every document blob gone. */
async function emptied(w, rows) {
  for (const row of rows) w.docs.put(row.s3Key, ORIGINAL);
  assert.strictEqual((await pass(w, { full: true, rows })).toNrs, rows.length);
  w.docs.blobs.clear();
}

const uploads = (count, fields = {}) => Array.from({ length: count }, (_, i) => (
  { id: `up${i}`, projectId: 'p1', s3Key: `p1/up${i}.pdf`, contentExtracted: true, ...fields }));
const removes = w => w.nrs.writes.filter(([op]) => op === 'remove').map(([, key]) => key);

test('a key only in NRS with no record is copied to Azure at Hot and recorded as origin nrs', async (t) => {
  logs(t);
  const w = world();
  w.nrs.set(KEY, ORIGINAL);
  const summary = await pass(w, { rows: [ROW] });

  assert.strictEqual(summary.toAzure, 1);
  const blob = w.docs.blobs.get(KEY);
  assert.ok(blob.body.equals(ORIGINAL));
  assert.strictEqual(Buffer.from(blob.md5).toString('hex'), md5(ORIGINAL));
  assert.strictEqual(blob.tier, 'Hot');
  assert.deepStrictEqual(blob.metadata, {}, 'no metadata on the document blob');
  assert.deepStrictEqual(record(w, KEY), { azuremd5: md5(ORIGINAL), nrsetag: md5(ORIGINAL), origin: 'nrs' });
  await settles(w, [ROW]);
});

test('a key only in Azure with no record is copied to NRS and recorded as origin demi', async (t) => {
  logs(t);
  const w = world();
  w.docs.put(KEY, ORIGINAL);
  const summary = await pass(w, { rows: [ROW] });

  assert.strictEqual(summary.toNrs, 1);
  assert.ok(body(w.nrs, KEY).equals(ORIGINAL));
  assert.deepStrictEqual(record(w, KEY), { azuremd5: md5(ORIGINAL), nrsetag: md5(ORIGINAL), origin: 'demi' });
  await settles(w, [ROW]);
});

test('a key both stores held with no record is recorded as origin nrs and, once gone from Azure, stays in NRS', async (t) => {
  logs(t);
  const w = world();
  w.docs.put(KEY, ORIGINAL);
  w.nrs.set(KEY, ORIGINAL);
  assert.strictEqual((await pass(w, { rows: [ROW] })).present, 1);
  assert.deepStrictEqual(record(w, KEY), { azuremd5: md5(ORIGINAL), nrsetag: md5(ORIGINAL), origin: 'nrs' });
  w.docs.blobs.delete(KEY);
  const summary = await pass(w, { rows: [ROW] });

  assert.deepStrictEqual([summary.nrsRemoved, summary.toAzure], [0, 1]);
  assert.ok(body(w.nrs, KEY).equals(ORIGINAL));
  assert.ok(body(w.docs, KEY).equals(ORIGINAL), 'copied back to Azure');
  await settles(w, [ROW]);
});

test('NRS bytes changed while Azure is in step with the record reach Azure', async (t) => {
  logs(t);
  const w = world();
  await synced(w);
  w.nrs.set(KEY, OTHER);
  const summary = await pass(w, { rows: [ROW] });

  assert.strictEqual(summary.toAzure, 1);
  assert.ok(body(w.docs, KEY).equals(OTHER));
  await settles(w, [ROW]);
});

test('a Put Blob rewrite on Azure reaches NRS', async (t) => {
  logs(t);
  const w = world();
  await synced(w);
  w.docs.put(KEY, TITLED);
  const summary = await pass(w, { rows: [ROW] });

  assert.strictEqual(summary.toNrs, 1);
  assert.ok(body(w.nrs, KEY).equals(TITLED));
  await settles(w, [ROW]);
});

test('a copy to NRS whose stored etag differs from the bytes sent writes no record', async (t) => {
  logs(t);
  const w = world();
  await synced(w);
  w.docs.put(KEY, TITLED);
  const put = w.nrs.putObjectStream;
  // Same length, one byte changed on the way in: only the etag shows it.
  w.nrs.putObjectStream = async (key, stream) => {
    await put(key, stream);
    const stored = Buffer.from(w.nrs.objects.get(key).body);
    stored[0] ^= 1;
    w.nrs.set(key, stored);
  };
  const recordBefore = record(w, KEY);
  const summary = await pass(w, { rows: [ROW] });

  assert.deepStrictEqual([summary.toNrs, summary.failed], [0, 1]);
  assert.deepStrictEqual(record(w, KEY), recordBefore);
});

test('a copy to NRS of Azure bytes that differ from their Content-MD5 writes no record', async (t) => {
  logs(t);
  const w = world();
  await synced(w);
  w.docs.put(KEY, TITLED).md5 = Buffer.from(md5(OTHER), 'hex');
  const recordBefore = record(w, KEY);
  const summary = await pass(w, { rows: [ROW] });

  assert.deepStrictEqual([summary.toNrs, summary.failed], [0, 1]);
  assert.deepStrictEqual(record(w, KEY), recordBefore);
});

/** Title on azure: backup by Copy Blob, then the worker's Put Blob of the titled bytes. */
function title(w) {
  w.docs.copy(KEY, BACKUP);
  w.docs.put(KEY, TITLED);
}

test('a restore after a title sends the restored bytes to NRS and Azure keeps them', async (t) => {
  logs(t);
  const w = world();
  await synced(w);
  title(w);
  assert.strictEqual((await pass(w, { rows: [TITLED_ROW] })).toNrs, 2);
  w.docs.copy(BACKUP, KEY);
  const summary = await pass(w, { rows: [TITLED_ROW] });

  assert.strictEqual(summary.toNrs, 1);
  assert.ok(body(w.nrs, KEY).equals(ORIGINAL));
  assert.ok(body(w.docs, KEY).equals(ORIGINAL));
  await settles(w, [TITLED_ROW]);
});

test('the same restore, with the backup key deferred in the pass before, ends the same', async (t) => {
  logs(t);
  const w = world();
  await synced(w);
  title(w);
  let calls = 0;
  // The pass start and the original's budget check fall inside the budget; the backup's does not.
  const now = () => new Date(NOW.getTime() + (calls++ >= 2 ? 1000 : 0));
  const before = await pass(w, { rows: [TITLED_ROW], concurrency: 1, budgetMs: 1000, now });
  assert.deepStrictEqual([before.toNrs, before.deferred], [1, 1]);
  w.docs.copy(BACKUP, KEY);
  await pass(w, { rows: [TITLED_ROW] });

  assert.ok(body(w.nrs, KEY).equals(ORIGINAL));
  assert.ok(body(w.docs, KEY).equals(ORIGINAL));
  await settles(w, [TITLED_ROW]);
});

test('both sides changed since the record: no write, counted and named as a conflict', async (t) => {
  const lines = logs(t);
  const w = world();
  await synced(w);
  w.nrs.set(KEY, OTHER);
  w.docs.put(KEY, TITLED);
  const writes = [w.nrs.writes.length, w.state.writes.length];
  const summary = await pass(w, { rows: [ROW] });

  assert.strictEqual(summary.conflict, 1);
  assert.deepStrictEqual([w.nrs.writes.length, w.state.writes.length], writes);
  assert.ok(body(w.nrs, KEY).equals(OTHER));
  assert.ok(body(w.docs, KEY).equals(TITLED));
  assert.ok(lines.error.some(line => line.includes(KEY)));
});

test('backend minio: an Azure blob with no record gets the rewritten NRS bytes, NRS untouched', async (t) => {
  logs(t);
  const w = world({ backend: 'minio' });
  w.docs.put(KEY, ORIGINAL);
  w.nrs.set(KEY, OTHER);
  const summary = await pass(w, { rows: [ROW] });

  assert.strictEqual(summary.toAzure, 1);
  assert.ok(body(w.docs, KEY).equals(OTHER));
  assert.deepStrictEqual(w.nrs.writes, []);
  await settles(w, [ROW]);
});

test('backend minio: an Azure blob with no record and the same size but other bytes gets the NRS bytes', async (t) => {
  logs(t);
  const w = world({ backend: 'minio' });
  w.docs.put(KEY, ORIGINAL);
  w.nrs.set(KEY, SAME_SIZE);
  const summary = await pass(w, { rows: [ROW] });

  assert.strictEqual(summary.toAzure, 1);
  assert.ok(body(w.docs, KEY).equals(SAME_SIZE));
  assert.strictEqual(record(w, KEY).azuremd5, md5(SAME_SIZE));
});

test('backend minio: same bytes on a multipart NRS object write only the record', async (t) => {
  logs(t);
  const w = world({ backend: 'minio' });
  w.docs.put(KEY, ORIGINAL);
  w.nrs.set(KEY, ORIGINAL, { multipart: true });
  const summary = await pass(w, { rows: [ROW] });

  assert.deepStrictEqual([summary.toAzure, summary.toNrs], [0, 0]);
  assert.deepStrictEqual([w.docs.writes, w.nrs.writes], [[], []]);
  assert.deepStrictEqual(record(w, KEY),
    { azuremd5: md5(ORIGINAL), nrsetag: w.nrs.objects.get(KEY).etag, origin: 'nrs' });
  await settles(w, [ROW]);
});

test('a backup key made by Copy Blob is copied to NRS', async (t) => {
  logs(t);
  const w = world();
  await synced(w);
  w.docs.copy(KEY, BACKUP);
  const summary = await pass(w, { rows: [TITLED_ROW] });

  assert.strictEqual(summary.toNrs, 1);
  assert.ok(body(w.nrs, BACKUP).equals(ORIGINAL));
  await settles(w, [TITLED_ROW]);
});

test('a recorded key gone from NRS is counted nrsDeleted and nothing is written', async (t) => {
  logs(t);
  const w = world();
  await synced(w);
  w.nrs.objects.delete(KEY);
  const writes = [w.docs.writes.length, w.nrs.writes.length, w.state.writes.length];
  const summary = await pass(w, { rows: [ROW] });

  assert.strictEqual(summary.nrsDeleted, 1);
  assert.deepStrictEqual([w.docs.writes.length, w.nrs.writes.length, w.state.writes.length], writes);
  assert.ok(body(w.docs, KEY).equals(ORIGINAL));
  await settles(w, [ROW]);
});

test('a recorded backup key gone from NRS is deleted in Azure with its record', async (t) => {
  logs(t);
  const w = world();
  await synced(w);
  w.docs.copy(KEY, BACKUP);
  await pass(w, { rows: [TITLED_ROW] });
  w.nrs.objects.delete(BACKUP);
  const summary = await pass(w, { rows: [TITLED_ROW] });

  assert.strictEqual(summary.azureRemoved, 1);
  assert.strictEqual(w.docs.blobs.has(BACKUP), false);
  assert.strictEqual(w.state.blobs.has(BACKUP), false);
  await settles(w, [TITLED_ROW]);
});

test('a backup made again after the full pass listing survives the delete', async (t) => {
  logs(t);
  const w = world();
  await synced(w);
  w.docs.copy(KEY, BACKUP);
  await pass(w, { rows: [TITLED_ROW] });
  w.nrs.objects.delete(BACKUP);
  // The records are listed after the documents, so this rewrite lands between listing and delete.
  const listRecords = w.state.listBlobsFlat;
  w.state.listBlobsFlat = (opts) => { w.docs.copy(KEY, BACKUP); return listRecords(opts); };
  const summary = await run({ full: true }, {
    readRows: async () => [TITLED_ROW], docs: w.docs, state: w.state, nrs: w.nrs, backend: w.backend,
    now: () => NOW, sleep: async () => {}, timeoutMs: 50
  });

  assert.deepStrictEqual([summary.azureRemoved, summary.failed], [0, 1]);
  assert.ok(w.docs.blobs.has(BACKUP));
  assert.ok(w.state.blobs.has(BACKUP), 'the record stays for the next pass');
});

test('a backup key gone from Azure is removed from NRS with its record, an origin=demi original is copied back', async (t) => {
  const lines = logs(t);
  const w = world();
  const demiRow = { id: 'doc2', projectId: 'p1', s3Key: 'p1/intake.pdf' };
  const rows = [TITLED_ROW, demiRow];
  await synced(w);
  // A backup written in minio mode: its record says origin=nrs, so only the backup-key rule removes it.
  w.nrs.set(BACKUP, ORIGINAL);
  w.docs.put(demiRow.s3Key, OTHER);
  const first = await pass(w, { rows });
  assert.deepStrictEqual([first.toAzure, first.toNrs], [1, 1]);
  assert.strictEqual(record(w, BACKUP).origin, 'nrs');
  w.docs.blobs.delete(BACKUP);
  w.docs.blobs.delete(demiRow.s3Key);
  const summary = await pass(w, { rows });

  assert.deepStrictEqual([summary.nrsRemoved, summary.originalsRemoved, summary.toAzure], [1, 0, 1]);
  assert.deepStrictEqual(removes(w), [BACKUP]);
  for (const store of [w.nrs.objects, w.state.blobs, w.docs.blobs]) assert.strictEqual(store.has(BACKUP), false);
  assert.ok(body(w.docs, demiRow.s3Key).equals(OTHER));
  assert.strictEqual(record(w, demiRow.s3Key).origin, 'demi');
  assert.ok(lines.warn.some(line => line.includes(demiRow.s3Key)));
  await settles(w, rows);
});

for (const [name, fields] of [
  ['read by the pass', {}], ['flagged as deleted', { isDeleted: true }], ['sealed', { read: [SEALED_TOKEN] }]
]) {
  test(`an emptied container is filled again from NRS when its keys are named by rows ${name}`, async (t) => {
    logs(t);
    const w = world();
    const rows = uploads(50, fields);
    await emptied(w, rows);
    const summary = await pass(w, { full: true, rows });

    assert.deepStrictEqual([summary.toAzure, summary.originalsRemoved, summary.nrsRemoved, summary.failed], [50, 0, 0, 0]);
    assert.deepStrictEqual(removes(w), []);
    await settles(w, rows);
  });
}

test('an original is not deleted from NRS when the read for a row naming it fails', async (t) => {
  logs(t);
  const w = world();
  await emptied(w, uploads(1));
  const readRows = async ({ parameters }) => {
    if (parameters.some(p => p.name === '@key')) throw new Error('Cosmos is away');
    return [];
  };
  const summary = await pass(w, { full: true, readRows });

  assert.deepStrictEqual([summary.failed, summary.originalsRemoved], [1, 0]);
  assert.deepStrictEqual(removes(w), []);
});

test('a pass deletes at most 5 originals no row names and leaves the rest as failed', async (t) => {
  logs(t);
  const w = world();
  await emptied(w, uploads(50));
  const summary = await pass(w, { full: true, rows: [] });

  assert.deepStrictEqual([summary.originalsRemoved, summary.nrsRemoved, summary.failed], [5, 5, 45]);
  assert.strictEqual(removes(w).length, 5);
  assert.strictEqual(w.nrs.objects.size, 45);
});

test('a pass with a container missing ends as failed and deletes nothing', async (t) => {
  logs(t);
  for (const store of ['docs', 'state']) {
    for (const full of [false, true]) {
      const w = world();
      await synced(w);
      w.docs.copy(KEY, BACKUP);
      await pass(w, { rows: [TITLED_ROW] });
      w.docs.blobs.clear();
      w[store].exists = async () => false;
      const summary = await pass(w, { full, rows: [TITLED_ROW] });

      assert.deepStrictEqual([summary.failed, summary.keys], [1, 0], `${store} full=${full}`);
      assert.deepStrictEqual(removes(w), []);
    }
  }
});

/** The Azure read of KEY replaced by `chunks()`. */
function readsAs(w, chunks) {
  const clientFor = w.docs.getBlockBlobClient;
  w.docs.getBlockBlobClient = name => ({
    ...clientFor(name), download: async () => ({ readableStreamBody: Readable.from(chunks()) })
  });
}

const BAD_READS = {
  'breaks half way': async function* () { yield TITLED.subarray(0, 5); throw new Error('connection reset'); },
  'ends early': async function* () { yield TITLED.subarray(0, 5); },
  'stalls': async function* () { yield TITLED.subarray(0, 5); await new Promise(() => {}); }
};
for (const [name, chunks] of Object.entries(BAD_READS)) {
  test(`an Azure read that ${name} fails the copy and NRS keeps the whole file it had`, async (t) => {
    logs(t);
    const w = world();
    await synced(w);
    w.docs.put(KEY, TITLED);
    const recordBefore = record(w, KEY);
    const { getBlockBlobClient } = w.docs;
    readsAs(w, chunks);
    const summary = await pass(w, { rows: [ROW] });

    assert.deepStrictEqual([summary.toNrs, summary.failed], [0, 1]);
    assert.ok(body(w.nrs, KEY).equals(ORIGINAL));
    assert.deepStrictEqual(record(w, KEY), recordBefore);
    w.docs.getBlockBlobClient = getBlockBlobClient;
    assert.strictEqual((await pass(w, { rows: [ROW] })).toNrs, 1, 'the next pass sends it');
  });
}

test('an origin=nrs key gone from Azure is copied back to Azure', async (t) => {
  logs(t);
  const w = world();
  await synced(w);
  w.docs.blobs.delete(KEY);
  const summary = await pass(w, { rows: [ROW] });

  assert.strictEqual(summary.toAzure, 1);
  assert.ok(body(w.docs, KEY).equals(ORIGINAL));
  await settles(w, [ROW]);
});

test('a row holding a lease or a write in flight holds its key and backup key', async (t) => {
  logs(t);
  for (const hold of [{ lease: { expiresAt: NOW.toISOString() } }, { inFlight: { startedAt: NOW.toISOString() } }]) {
    const w = world();
    await synced(w);
    title(w);
    const writes = [w.docs.writes.length, w.nrs.writes.length, w.state.writes.length];
    const summary = await pass(w, { rows: [{ ...ROW, pdfTitle: { ...TITLED_ROW.pdfTitle, ...hold } }] });

    assert.strictEqual(summary.held, 2);
    assert.deepStrictEqual([w.docs.writes.length, w.nrs.writes.length, w.state.writes.length], writes);
  }
});

test('a pass that copies to NRS and writes records leaves every document etag and version as it was', async (t) => {
  logs(t);
  const w = world();
  await synced(w);
  title(w);
  const before = [KEY, BACKUP].map(key => [w.docs.blobs.get(key).etag, w.docs.blobs.get(key).versionId]);
  const recordWrites = w.state.writes.length;
  const summary = await pass(w, { rows: [TITLED_ROW] });

  assert.strictEqual(summary.toNrs, 2);
  assert.strictEqual(w.state.writes.length, recordWrites + 2, 'the records went to sync-state');
  assert.deepStrictEqual([KEY, BACKUP].map(key => [w.docs.blobs.get(key).etag, w.docs.blobs.get(key).versionId]), before);
});

test('the recent pass syncs a titled row\'s key and its backup key', async (t) => {
  logs(t);
  const w = world();
  w.nrs.set(KEY, TITLED);
  w.nrs.set(BACKUP, ORIGINAL);
  const summary = await pass(w, { rows: [TITLED_ROW] });

  assert.strictEqual(summary.toAzure, 2);
  assert.ok(body(w.docs, BACKUP).equals(ORIGINAL));
});

test('an NRS stat that times out counts failed and the pass still returns', async (t) => {
  logs(t);
  const w = world();
  w.nrs.statObject = () => new Promise(() => {});
  const summary = await pass(w, { rows: [ROW], timeoutMs: 20 });

  assert.strictEqual(summary.failed, 1);
});

test('the full pass skips zips/ keys', async (t) => {
  logs(t);
  const w = world();
  w.nrs.set(KEY, ORIGINAL);
  w.nrs.set('zips/bulk-1/part-1.zip', OTHER);
  const summary = await pass(w, { full: true, rows: [ROW] });

  assert.strictEqual(summary.toAzure, 1);
  assert.strictEqual(summary.nrsObjects, 1);
  assert.strictEqual(w.docs.blobs.has('zips/bulk-1/part-1.zip'), false);
});

test('a copy to Azure queues extraction once for the key\'s unextracted row', async (t) => {
  logs(t);
  const w = world();
  const rows = [{ ...ROW, contentExtracted: false }, { id: 'doc2', projectId: 'p1', s3Key: KEY, contentExtracted: true }];
  w.nrs.set(KEY, ORIGINAL);
  await pass(w, { rows });
  await settles(w, rows);

  assert.deepStrictEqual(w.enqueued, ['doc1']);
});

test('the full pass summary line carries every reconciliation counter and ends in failed', async (t) => {
  const lines = logs(t);
  const w = world();
  w.nrs.set(KEY, ORIGINAL);
  await pass(w, { full: true, rows: [ROW] });

  const line = lines.info.find(l => l.startsWith('[store-sync] pass=full'));
  for (const name of ['nrsObjects', 'nrsBytes', 'azureObjects', 'azureBytes', 'present', 'toAzure', 'toNrs',
    'nrsDeleted', 'nrsRemoved', 'originalsRemoved', 'azureRemoved', 'conflict', 'held', 'noMd5', 'deferred', 'failed']) {
    assert.match(line, new RegExp(` ${name}=\\d+`), name);
  }
  assert.match(line, / failed=0$/);
});

test('the recent pass reads only rows changed in the last 2 hours, the full pass every row', async (t) => {
  logs(t);
  const specs = {};
  for (const full of [false, true]) {
    await pass(world(), { full, readRows: async (spec) => { specs[full ? 'full' : 'recent'] = spec; return []; } });
  }

  assert.match(specs.recent.query, /c\._ts >= @since/);
  assert.deepStrictEqual(specs.recent.parameters.find(p => p.name === '@since'),
    { name: '@since', value: Math.floor(NOW.getTime() / 1000) - 2 * 60 * 60 });
  assert.doesNotMatch(specs.full.query, /_ts/);
});

test('configured needs the account, both containers and no NRS key prefix', (t) => {
  const SET = {
    azureStorageAccount: 'acct', azureStorageContainer: 'documents', storeSyncStateContainer: 'sync-state',
    minioKeyPrefix: ''
  };
  const before = Object.fromEntries(Object.keys(SET).map(k => [k, config[k]]));
  t.after(() => Object.assign(config, before));

  Object.assign(config, SET);
  assert.strictEqual(configured(), true);
  for (const [name, value] of [['azureStorageAccount', ''], ['azureStorageContainer', ''],
    ['storeSyncStateContainer', ''], ['minioKeyPrefix', 'eagle/']]) {
    Object.assign(config, SET, { [name]: value });
    assert.strictEqual(configured(), false, name);
  }
});
