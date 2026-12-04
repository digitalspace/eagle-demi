'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

// Job first: once the logger loads, its exception handler turns a failed require into a pass.
const { run } = require('../../src/jobs/store-sync');
const { logger } = require('../../src/utils/logger');
const { NOW, md5, world, pass: passWith, settles: settlesWith } = require('./store-sync-harness');

const KEY = 'p1/a.pdf';
const BACKUP = `pdf-title-backup/${KEY}`;
const ROW = { id: 'doc1', projectId: 'p1', s3Key: KEY };
const TITLED_ROW = { ...ROW, pdfTitle: { status: 'titled', sourceKey: KEY } };
const ORIGINAL = Buffer.from('%PDF-1.7 original bytes');
const TITLED = Buffer.from('%PDF-1.7 titled bytes, longer');
const OTHER = Buffer.from('%PDF-1.7 other bytes');

const pass = (w, opts) => passWith(run, w, opts);
const settles = (w, rows) => settlesWith(run, w, rows);
const body = (store, key) => (store.blobs || store.objects).get(key).body;
const record = (w, key) => w.state.blobs.get(key) && w.state.blobs.get(key).metadata;

function logs(t) {
  const lines = { info: [], error: [] };
  for (const level of ['info', 'warn', 'error']) {
    t.mock.method(logger, level, (message) => { (lines[level] || []).push(message); });
  }
  return lines;
}

/** NRS holds `bytes` at KEY and one pass has copied it to Azure with its record. */
async function synced(w, bytes = ORIGINAL) {
  w.nrs.set(KEY, bytes);
  assert.strictEqual((await pass(w, { rows: [ROW] })).toAzure, 1);
}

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

test('an origin=demi key or a backup key gone from Azure is removed from NRS after its record', async (t) => {
  logs(t);
  const w = world();
  const demiRow = { id: 'doc2', projectId: 'p1', s3Key: 'p1/intake.pdf' };
  const rows = [TITLED_ROW, demiRow];
  await synced(w);
  w.docs.copy(KEY, BACKUP);
  w.docs.put(demiRow.s3Key, OTHER);
  assert.strictEqual((await pass(w, { rows })).toNrs, 2);
  w.docs.blobs.delete(BACKUP);
  w.docs.blobs.delete(demiRow.s3Key);
  const summary = await pass(w, { rows });

  assert.strictEqual(summary.nrsRemoved, 2);
  assert.deepStrictEqual(w.nrs.writes.slice(-2), [['remove', BACKUP], ['remove', demiRow.s3Key]]);
  for (const key of [BACKUP, demiRow.s3Key]) {
    assert.strictEqual(w.nrs.objects.has(key), false);
    assert.strictEqual(w.state.blobs.has(key), false);
    assert.strictEqual(w.docs.blobs.has(key), false, 'never copied back to Azure');
  }
  await settles(w, rows);
});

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
    'nrsDeleted', 'nrsRemoved', 'azureRemoved', 'conflict', 'held', 'noMd5', 'deferred', 'failed']) {
    assert.match(line, new RegExp(` ${name}=\\d+`), name);
  }
  assert.match(line, / failed=0$/);
});
