'use strict';

// The pending mark comes down only on chunks that hold what the stored row says. A mark cleared on
// anything else leaves closed text in search with nothing left to find it.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const documents = require('../../src/repositories/documents');
const chunks = require('../../src/repositories/chunks');
const queue = require('../../src/jobs/queue-client');
const { useConfig } = require('../helpers/use-config');
const { readForLevel, systemAccess } = require('../../src/helpers/access-sql');
const { documentChunksStore, chunkOf } = require('../helpers/document-chunks-store');
const { storedDocument, DOCUMENT_EAGLE_ID } = require('../helpers/eagle-mirror-fixtures');

const PUBLIC = readForLevel(4);
const STAFF_ONLY = readForLevel(2);
const TOKEN = '2026-09-01T00:00:00.000Z';
const NEWER = '2026-09-02T00:00:00.000Z';
const MESSAGE = { documentId: DOCUMENT_EAGLE_ID, projectId: '207' };

const rowAt = (read, overrides) => storedDocument({ read, isPublished: read.includes('public'), ...overrides });
const flagged = { parentFieldsPending: true, parentFieldsPendingAt: TOKEN };

// `queueClientFor` is bound when the worker loads, so it is replaced before that.
const sent = [];
queue.queueClientFor = () => ({
  sendMessage: async (body, options) => { sent.push({ ...JSON.parse(body), hidden: options?.visibilityTimeout }); }
});
const { settleChunks } = require('../../src/jobs/settle-chunks');
const restamp = require('../../src/jobs/restamp-chunks');

const settle = walked => settleChunks({ documents, chunks }, systemAccess(), walked);

test('a walk that ends on chunks the row disagrees with stays flagged and runs again', async (t) => {
  t.beforeEach((tt) => { sent.length = 0; useConfig(tt, { chunkRestampQueue: 'chunk-restamp' }); });

  /** First delivery: flagged and re-queued. Then the retry it sent puts the chunks right. */
  async function assertRunsAgain(store, read) {
    await restamp.run(MESSAGE, { attempt: 1, maxAttempts: 3 });

    assert.strictEqual(store.document.parentFieldsPending, true);
    assert.ok(store.document.parentFieldsPendingAt > TOKEN, 'the retry has to outrank every stamp already on the chunks');
    assert.deepStrictEqual(sent, [{ ...MESSAGE, attempt: 2, hidden: 30 }]);

    await restamp.run(sent[0], { attempt: 1, maxAttempts: 3 });
    assert.deepStrictEqual([store.chunks[0].read, store.document.parentFieldsPending], [read, false]);
  }

  await t.test('the row closed while the worker was patching', async (tt) => {
    const store = documentChunksStore(tt, rowAt(PUBLIC, flagged), [chunkOf(rowAt(STAFF_ONLY))]);
    const patchChunks = cosmos.bulkVerified;
    tt.mock.method(cosmos, 'bulkVerified', async (...args) => {
      const result = await patchChunks(...args);
      if (store.patches === 0) store.write({ read: STAFF_ONLY, isPublished: false });
      return result;
    });

    await assertRunsAgain(store, STAFF_ONLY);
  });

  await t.test('a chunk with a newer stamp holds another read', async (tt) => {
    const store = documentChunksStore(tt, rowAt(STAFF_ONLY, flagged), [chunkOf(rowAt(PUBLIC), { parentStampedAt: NEWER })]);

    await assertRunsAgain(store, STAFF_ONLY);
  });

  await t.test('on the last delivery it fails, with the mark still up', async (tt) => {
    const store = documentChunksStore(tt, rowAt(STAFF_ONLY, flagged), [chunkOf(rowAt(PUBLIC), { parentStampedAt: NEWER })]);

    await assert.rejects(restamp.run(MESSAGE, { attempt: 3, maxAttempts: 3 }), /1 chunks do not match/);

    assert.strictEqual(store.document.parentFieldsPending, true);
    assert.deepStrictEqual(sent, []);
  });
});

test('what a caller is told about the mark', async (t) => {
  await t.test('agreeing chunks clear the mark the walk served', async (tt) => {
    const store = documentChunksStore(tt, rowAt(PUBLIC, flagged), [chunkOf(rowAt([...PUBLIC].reverse()))]);

    assert.strictEqual((await settle(store.document)).status, 'cleared');
    assert.strictEqual(store.document.parentFieldsPending, false);
  });

  await t.test('a stale filter field alone raises it, on a document that had none', async (tt) => {
    const store = documentChunksStore(tt, rowAt(PUBLIC), [chunkOf(rowAt(PUBLIC)), chunkOf(rowAt(PUBLIC), { id: 'c1', typeId: 'old' })]);

    const settled = await settle(store.document);

    assert.deepStrictEqual([settled.status, settled.reraised, settled.mismatched], ['conflict', true, 1]);
    assert.strictEqual(store.document.parentFieldsPending, true);
    assert.strictEqual(settled.row.parentFieldsPendingAt, store.document.parentFieldsPendingAt,
      'the caller re-stamps from the row as it is now stored');
  });

  await t.test('agreeing chunks of an unmarked document write nothing', async (tt) => {
    const store = documentChunksStore(tt, rowAt(PUBLIC), [chunkOf(rowAt(PUBLIC))]);

    assert.deepStrictEqual(await settle(store.document), { status: 'unflagged' });
    assert.strictEqual(store.patches, 0);
  });

  await t.test('a mark raised during the walk is left for the change that raised it', async (tt) => {
    const store = documentChunksStore(tt, rowAt(PUBLIC, flagged), [chunkOf(rowAt(PUBLIC))]);

    assert.deepStrictEqual(await settle(rowAt(PUBLIC)), { status: 'conflict', pendingAt: TOKEN });
    assert.strictEqual(store.document.parentFieldsPending, true);
  });

  await t.test('a mark stored with no token is cleared', async (tt) => {
    const store = documentChunksStore(tt, rowAt(PUBLIC, { parentFieldsPending: true }), [chunkOf(rowAt(PUBLIC))]);

    assert.strictEqual((await settle(store.document)).status, 'cleared');
    assert.strictEqual(store.document.parentFieldsPending, false);
  });

  await t.test('a document that is gone is missing, not settled', async (tt) => {
    documentChunksStore(tt, null, []);

    assert.deepStrictEqual(await settle(rowAt(PUBLIC, flagged)), { status: 'missing', reason: 'lookup' });
  });
});
