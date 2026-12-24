'use strict';

// The re-send timer's job against the real document consumer and enqueue, with a stub list and queue.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cache = require('../../src/repositories/cache');
const documents = require('../../src/repositories/documents');
const { run } = require('../../src/jobs/document-resend');
const queues = require('../../src/jobs/queue-client');
const { logger } = require('../../src/utils/logger');
const { useEnv, wireQueue } = require('../helpers/sync-out-eagle');

const EAGLE_ID = '6720b3c0a1b2c3d4e5f60718';
const minutesAgo = n => new Date(Date.now() - n * 60000).toISOString();

/** A released upload Eagle never got, last changed `minutes` ago. */
const upload = (id, minutes, over = {}) => ({
  id, projectId: 'p-207', sourceSystem: 'demi', eagleId: null, scanStatus: 'clean', read: ['staff', 'public'],
  scannedAt: minutesAgo(minutes), updatedAt: minutesAgo(minutes), ...over
});
const entry = eagle => ({ syncOut: { eagle } });
const minted = eagle => ({ eagleId: EAGLE_ID, ...entry({ mintedId: EAGLE_ID, ...eagle }) });
const sealed = { read: ['compliance'], sealedAt: minutesAgo(200) };

/** Wires the job to `rows` and an in-memory marker; each call of the result is one run and the ids it queued. */
function wireRuns(t, rows) {
  useEnv(t, {
    SYNC_OUT_QUEUE: 'sync-out', SYNC_OUT_EAGLE_ENABLED: 'true', SYNC_OUT_EAGLE_DOCUMENT_ENABLED: 'true',
    SYNC_OUT_EAGLE_NATIVE_ENABLED: 'true'
  });
  const sent = wireQueue(t);
  t.mock.method(documents, 'listSyncPending', async () => rows);
  const stored = new Map();
  t.mock.method(cache, 'get', async id => stored.get(id) ?? null);
  t.mock.method(cache, 'put', async (id, doc) => { stored.set(id, structuredClone(doc)); });
  const info = t.mock.method(logger, 'info', () => {});
  return async () => {
    const before = sent.length;
    const counts = await run();
    const own = sent.slice(before);
    return { counts, sent: own, ids: own.map(m => m.body.id), lines: info.mock.calls.map(c => c.arguments[0]) };
  };
}

/** One run over `rows`: its counts, what it queued, and the lines logged. */
const resend = (t, rows) => wireRuns(t, rows)();

const HOUR_MS = 60 * 60000;

test('a document whose queue message was lost is queued once, as a repair', async (t) => {
  const { sent, counts, lines } = await resend(t, [upload('lost', 20)]);

  assert.deepStrictEqual(sent, [{
    queue: 'sync-out',
    body: { kind: 'document', consumer: 'eagle', id: 'lost', projectId: 'p-207', attempt: 1, repair: true }
  }]);
  assert.deepStrictEqual(counts, { pending: 1, overdue: 0, queued: 1, stray: 0, held: 0 });
  // The alert's query reads this exact text.
  assert.ok(lines.includes('[document-resend] pending=1 overdue=0 queued=1 stray=0 held=0'));
});

test('a document one run queued is not queued again until 4 hours have passed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const again = wireRuns(t, [upload('lost', 20)]);

  assert.deepStrictEqual((await again()).ids, ['lost']);
  const second = await again();
  assert.deepStrictEqual(second.ids, []);
  assert.deepStrictEqual(second.counts, { pending: 1, overdue: 0, queued: 0, stray: 0, held: 0 });
  t.mock.timers.tick(4 * HOUR_MS - 1);
  assert.deepStrictEqual((await again()).ids, []);
  t.mock.timers.tick(1);
  assert.deepStrictEqual((await again()).ids, ['lost']);
  assert.deepStrictEqual((await again()).ids, [], 'the window starts over');
});

test('a document that failed after it was queued still waits out the 4 hours', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const row = upload('failing', 20);
  const again = wireRuns(t, [row]);
  await again();
  Object.assign(row, minted({ status: 'failed', failedAt: new Date().toISOString() }));

  t.mock.timers.tick(HOUR_MS);

  assert.deepStrictEqual((await again()).ids, []);
});

test('a document changed after it was queued does not wait out the 4 hours', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const row = upload('sealed-later', 20, { syncVersion: 1, ...minted({ status: 'failed', sentVersion: 0 }) });
  const again = wireRuns(t, [row]);
  await again();
  t.mock.timers.tick(60000);
  Object.assign(row, { read: ['compliance'], updatedAt: new Date().toISOString(), syncVersion: 2 });

  t.mock.timers.tick(15 * 60000);

  assert.deepStrictEqual((await again()).ids, ['sealed-later']);
});

test('a document the queue refused is tried again by the next run', async (t) => {
  const again = wireRuns(t, [upload('refused', 20)]);
  const warn = t.mock.method(logger, 'warn', () => {});
  const down = t.mock.method(queues, 'queueClientFor', () => { throw new Error('queue down'); });
  assert.strictEqual((await again()).counts.queued, 0);
  assert.strictEqual(warn.mock.callCount(), 1);
  down.mock.restore();
  const sent = wireQueue(t);

  await again();

  assert.deepStrictEqual(sent.map(m => m.body.id), ['refused']);
});

test('a document a delivery is sending now is left alone', async (t) => {
  const { ids, counts } = await resend(t, [upload('sending', 90, minted({ status: 'creating', claimedAt: minutesAgo(1) }))]);

  assert.deepStrictEqual(ids, []);
  assert.strictEqual(counts.overdue, 0);
});

test('a document changed, claimed or failed in the last 15 minutes waits for a later run', async (t) => {
  const { ids, counts } = await resend(t, [
    upload('just-released', 14),
    upload('edited', 90, { updatedAt: minutesAgo(5) }),
    upload('claim-lapsed', 30, minted({ status: 'creating', claimedAt: minutesAgo(10) })),
    upload('just-failed', 30, minted({ status: 'failed', failedAt: minutesAgo(10) }))
  ]);

  assert.deepStrictEqual(ids, []);
  assert.strictEqual(counts.pending, 4);
});

test('a document that keeps failing is overdue an hour after its last change, however recent the last try', async (t) => {
  const { counts } = await resend(t, [upload('failing', 61, minted({ status: 'failed', failedAt: minutesAgo(1) }))]);

  assert.strictEqual(counts.overdue, 1);
});

test('a document sealed before Eagle had it is held: not queued, not overdue', async (t) => {
  const { ids, counts } = await resend(t, [
    upload('sealed', 200, sealed),
    upload('sealed-mid-create', 200, { ...sealed, ...minted({ status: 'failed' }) })
  ]);

  assert.deepStrictEqual(ids, []);
  assert.deepStrictEqual(counts, { pending: 2, overdue: 0, queued: 0, stray: 0, held: 2 });
});

test('a document sealed after Eagle got it is queued, so its Eagle copy is narrowed', async (t) => {
  const { ids } = await resend(t, [
    upload('sealed-sent', 200, { ...sealed, syncVersion: 2, ...minted({ status: 'sent', sentVersion: 1 }) }),
    upload('sealed-tied', 200, { ...sealed, syncVersion: 1, eagleId: EAGLE_ID })
  ]);

  assert.deepStrictEqual(ids.sort(), ['sealed-sent', 'sealed-tied']);
});

test('a deleted document Eagle was found to hold nothing of is held, not queued every run', async (t) => {
  const { ids, counts } = await resend(t, [
    upload('checked', 200, { isDeleted: true, ...minted({ status: 'held' }) }),
    upload('unchecked', 200, { isDeleted: true, ...minted({ status: 'failed' }) })
  ]);

  assert.deepStrictEqual(ids, ['unchecked']);
  assert.strictEqual(counts.held, 1);
});

test('a stray document is counted, not queued', async (t) => {
  const { ids, counts } = await resend(t, [upload('stray', 200, entry({ status: 'failed', strayEagleId: EAGLE_ID }))]);

  assert.deepStrictEqual(ids, []);
  assert.deepStrictEqual(counts, { pending: 0, overdue: 0, queued: 0, stray: 1, held: 0 });
});

test('a run queues 100 at most, those left alone longest first', async (t) => {
  const failed = Array.from({ length: 100 }, (_, i) =>
    upload(`failed-${i}`, 300, minted({ status: 'failed', failedAt: minutesAgo(30) })));
  const { ids, counts } = await resend(t, [...failed, upload('lost', 100)]);

  assert.strictEqual(ids.length, 100);
  assert.ok(ids.includes('lost'), 'listed last, but left alone longest');
  assert.strictEqual(counts.pending, 101);
});
