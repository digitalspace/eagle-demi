'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');

const { useConfig } = require('../../helpers/use-config');
const controller = require('../../../src/controllers/nosql/pdf-title');
const { logger } = require('../../../src/utils/logger');
const {
  KEY, BACKUP, ORIGINAL, TITLED, RETITLED, SECOND, ID,
  md5Hex, withAction, archiveGate, world, call, lease, commit, report, pending, commitBody, titleOnce
} = require('../../helpers/pdf-title-world');

/** Same size as ORIGINAL, one byte different. */
const OTHER = Buffer.from(ORIGINAL);
OTHER[20] ^= 1;

test('Azure blobs: a copy gets a new opaque ETag and keeps Content-MD5', async (t) => {
  useConfig(t, { storageBackend: 'azure' });
  t.afterEach(() => t.mock.restoreAll());
  t.beforeEach((t) => {
    for (const level of ['info', 'warn', 'error']) t.mock.method(logger, level, () => {});
  });

  await t.test('lists, titles, then retitles past the backup gate, the PUT carrying the block blob header', async (t) => {
    const w = world(t, { azure: true, gate: archiveGate(ORIGINAL) });
    assert.deepEqual((await pending()).map(i => i.id), [ID]);
    const first = await titleOnce(w, TITLED);
    assert.equal(first.committed.body.headers['x-ms-blob-type'], 'BlockBlob');
    assert.equal(first.putStatus, 200);
    w.closePutWindow();
    assert.equal((await report({ leaseId: first.leaseId })).body.outcome, 'titled');
    assert.equal(w.row().pdfTitle.originalMd5, md5Hex(ORIGINAL));

    w.row().displayName = SECOND;
    const second = await titleOnce(w, RETITLED, { first: false });
    w.closePutWindow();
    assert.equal((await report({ leaseId: second.leaseId })).body.outcome, 'titled');
    assert.deepEqual(w.calls.gate.map(g => g.contentMd5), [md5Hex(ORIGINAL), md5Hex(ORIGINAL)]);
    assert.equal((await call(controller.sweep)).status, 200);
  });

  await t.test('a shape refused inside the PUT window is copied back, then is the source: skipped', async (t) => {
    const w = world(t, { azure: true });
    const leased = await lease();
    const hostile = withAction(TITLED);
    const committed = await commit(commitBody(leased.body.leaseId, hostile));
    assert.equal(w.workerPut(KEY, hostile, committed.body.headers), 200);
    assert.equal((await report({ leaseId: leased.body.leaseId })).body.reason, 'put-window-open');
    w.closePutWindow();
    const final = await report({ leaseId: leased.body.leaseId });
    assert.deepEqual(final.body, { outcome: 'skipped', status: 'skipped', reason: 'tail-forbidden:AA' });
    assert.ok(w.store.get(KEY).bytes.equals(ORIGINAL));
  });

  await t.test('other bytes under a forged source Content-MD5 are not the source: restored, backup kept', async (t) => {
    const w = world(t, { azure: true });
    const leased = await lease();
    await commit(commitBody(leased.body.leaseId, TITLED));
    w.put(KEY, OTHER);
    w.store.get(KEY).contentMd5 = md5Hex(ORIGINAL);
    w.closePutWindow();
    assert.equal((await report({ leaseId: leased.body.leaseId })).body.outcome, 'needs-review');
    assert.ok(w.store.get(KEY).bytes.equals(ORIGINAL));
    assert.ok(w.store.has(BACKUP));
  });

  await t.test('an orphan backup with the live bytes is replaced, deleted by its version', async (t) => {
    const w = world(t, { azure: true, objects: { [KEY]: ORIGINAL, [BACKUP]: ORIGINAL } });
    const orphan = w.store.get(BACKUP).versionId;
    assert.equal((await lease()).status, 201);
    assert.deepEqual(w.calls.removes[0], { key: BACKUP, versionId: orphan });
  });

  await t.test('an orphan backup of other bytes is kept for review, even with the live Content-MD5', async (t) => {
    const w = world(t, { azure: true, objects: { [KEY]: ORIGINAL, [BACKUP]: OTHER } });
    w.store.get(BACKUP).contentMd5 = md5Hex(ORIGINAL);
    assert.equal((await lease()).body.reason, 'orphan-backup-differs');
    assert.equal(w.calls.removes.length, 0);
  });
});
