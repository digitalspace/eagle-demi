'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');

const cosmos = require('../../src/db/cosmos-nosql');
const documents = require('../../src/repositories/documents');
const storage = require('../../src/storage');
const { logger } = require('../../src/utils/logger');
const { run, main } = require('../../src/scripts/clear-parked-title');
const { KEY, BACKUP, ORIGINAL, TITLED, ID, ID2, clone, world, titleOnce } = require('../helpers/pdf-title-world');

const ARGS = ['--project', 'p1', '--ids', ID];

/**
 * A row parked as the worker's `park()` leaves it after a titled PUT it could not verify: no lease,
 * the in-flight record kept, PUT window closed. Calls made while getting there are cleared.
 */
async function parkedWorld(t) {
  for (const level of ['info', 'warn', 'error']) t.mock.method(logger, level, () => {});
  const w = world(t);
  await titleOnce(w, TITLED);
  const { lease: _lease, ...record } = w.row().pdfTitle;
  w.row().pdfTitle = { ...record, status: 'needs-review', reason: 'check-failed; restore-unverified', overwritten: null };
  w.closePutWindow();
  for (const list of Object.values(w.calls)) list.length = 0;
  documents.readForWrite.mock.resetCalls();
  return w;
}

test('live run sets a parked titled row to titled and drops its backup version', async (t) => {
  const w = await parkedWorld(t);
  const { inFlight } = clone(w.row().pdfTitle);

  assert.deepEqual(await run({ project: 'p1', ids: [ID], live: true }), { [ID]: 'cleared' });

  const record = w.row().pdfTitle;
  assert.equal(record.status, 'titled');
  assert.equal(record.titledSha256, inFlight.newSha256);
  assert.equal(record.inFlight, undefined);
  assert.deepEqual(w.calls.removes, [{ key: BACKUP, versionId: inFlight.backupVersionId }]);
  assert.equal(w.store.has(BACKUP), false);
  assert.deepEqual(w.calls.copies, []);
  assert.deepEqual(w.calls.uploads, []);
});

test('dry run reports would clear and writes nothing', async (t) => {
  const w = await parkedWorld(t);

  assert.deepEqual(await run({ project: 'p1', ids: [ID] }), { [ID]: 'would clear' });
  assert.equal(w.row().pdfTitle.status, 'needs-review');
  assert.deepEqual(w.calls.patches, []);
  assert.deepEqual(w.calls.removes, []);
});

const REFUSALS = [
  ['the original bytes are live', 'refused: store-holds-source', w => w.put(KEY, ORIGINAL)],
  ['the display name changed since the write', 'refused: tail-info-title',
    w => { w.row().displayName = 'Another title'; }],
  ['the row holds a lease', 'refused: lease-held',
    w => { w.row().pdfTitle.lease = { leaseId: 'l2', expiresAt: new Date(Date.now() + 60000).toISOString() }; }],
  ['the row is not needs-review', 'refused: not-parked', w => { w.row().pdfTitle.status = 'titled'; }],
  ['the PUT window is open', 'refused: put-window-open',
    w => { w.row().pdfTitle.inFlight.putExpiresAt = new Date().toISOString(); }]
];

for (const [when, outcome, arrange] of REFUSALS) {
  test(`live run refuses when ${when}, with no patch and no remove`, async (t) => {
    const w = await parkedWorld(t);
    arrange(w);

    assert.deepEqual(await run({ project: 'p1', ids: [ID], live: true }), { [ID]: outcome });
    assert.deepEqual(w.calls.patches, []);
    assert.deepEqual(w.calls.removes, []);
  });
}

test('a row changed between read and save is refused as row-changed and its backup kept', async (t) => {
  const w = await parkedWorld(t);
  documents.readForWrite.mock.mockImplementation(async (id) => {
    const read = clone(w.row(id));
    w.row(id)._etag = 'moved';
    return read;
  });

  assert.deepEqual(await run({ project: 'p1', ids: [ID], live: true }), { [ID]: 'refused: row-changed' });
  assert.equal(w.row().pdfTitle.status, 'needs-review');
  assert.deepEqual(w.calls.removes, []);
});

test('a refusal recorded inside the PUT window does not stop a verified titled file, as in settle', async (t) => {
  const w = await parkedWorld(t);
  w.row().pdfTitle.inFlight.refusal = {
    reason: 'check-failed', shape: true, retry: true, restored: false, overwritten: null, at: new Date().toISOString()
  };

  assert.deepEqual(await run({ project: 'p1', ids: [ID], live: true }), { [ID]: 'cleared' });
  assert.equal(w.row().pdfTitle.status, 'titled');
});

test('a batch with one clearable and one refused id reports both and exits 1', async (t) => {
  await parkedWorld(t);
  t.mock.method(cosmos, 'initCosmosClient', () => {});
  const lines = () => [...logger.info.mock.calls, ...logger.warn.mock.calls].map(call => call.arguments[0]);

  assert.equal(await main(['--project', 'p1', '--ids', `${ID},${ID2}`], { STORAGE_BACKEND: 'minio' }), 1);
  assert.ok(lines().some(line => line.endsWith(`${ID} would clear`)));
  assert.ok(lines().some(line => line.endsWith(`${ID2} refused: not-found`)));
});

test('a backup delete that fails reports backup-left and exits 1', async (t) => {
  const w = await parkedWorld(t);
  t.mock.method(cosmos, 'initCosmosClient', () => {});
  storage.removeObject.mock.mockImplementation(async () => { throw new Error('store down'); });
  const warned = logger.warn.mock;

  assert.equal(await main([...ARGS, '--live'], { STORAGE_BACKEND: 'minio' }), 1);
  assert.equal(w.row().pdfTitle.status, 'titled');
  assert.match(warned.calls.at(-1).arguments[0], new RegExp(`${ID} backup-left$`));
});

test('without STORAGE_BACKEND the run exits 2 and reads nothing', async (t) => {
  await parkedWorld(t);
  const init = t.mock.method(cosmos, 'initCosmosClient', () => {});

  assert.equal(await main([...ARGS, '--live'], {}), 2);
  assert.equal(init.mock.callCount(), 0);
  assert.equal(documents.readForWrite.mock.callCount(), 0);
});
