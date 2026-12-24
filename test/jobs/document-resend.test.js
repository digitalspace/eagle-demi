'use strict';

// The re-send timer's job against the real document consumer and enqueue, with a stub list and queue.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const documents = require('../../src/repositories/documents');
const { run } = require('../../src/jobs/document-resend');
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

/** One run over `rows`: its counts, what it queued, and the lines logged. */
async function resend(t, rows) {
  useEnv(t, {
    SYNC_OUT_QUEUE: 'sync-out', SYNC_OUT_EAGLE_ENABLED: 'true', SYNC_OUT_EAGLE_DOCUMENT_ENABLED: 'true',
    SYNC_OUT_EAGLE_NATIVE_ENABLED: 'true'
  });
  const sent = wireQueue(t);
  t.mock.method(documents, 'listSyncPending', async () => rows);
  const info = t.mock.method(logger, 'info', () => {});
  const counts = await run();
  return { counts, sent, ids: sent.map(m => m.body.id), lines: info.mock.calls.map(c => c.arguments[0]) };
}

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
