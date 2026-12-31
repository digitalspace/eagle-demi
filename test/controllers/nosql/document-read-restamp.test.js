'use strict';

// Chunk search filters on the chunk's own `read`, so a document whose `read` moves owes its chunks a
// re-stamp: without one a reopened document's text stays out of search.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../../src/db/cosmos-nosql');
const projects = require('../../../src/repositories/projects');
const documents = require('../../../src/repositories/documents');
const chunks = require('../../../src/repositories/chunks');
const aiSearch = require('../../../src/search/ai-search');
const restampChunks = require('../../../src/jobs/restamp-chunks');
const syncOut = require('../../../src/sync-out');
const documentController = require('../../../src/controllers/nosql/document');
const { readForLevel, systemAccess } = require('../../../src/helpers/access-sql');
const {
  mockRes, STAFF, storedProject, storedDocument, eagleDocument, DOCUMENT_EAGLE_ID
} = require('../../helpers/eagle-mirror-fixtures');

const PUBLIC = readForLevel(4);
const STAFF_ONLY = readForLevel(2);
const MESSAGE = { documentId: DOCUMENT_EAGLE_ID, projectId: '207' };

const rowAt = (read, overrides = {}) =>
  storedDocument({ read, isPublished: read.includes('public'), ...overrides });

/** The stored row behind every read, with the writes and the re-stamp messages recorded. */
function wire(t, stored) {
  const upserted = [];
  const messages = [];
  t.mock.method(projects, 'readByEagleId', async () => storedProject());
  t.mock.method(documents, 'readForWrite', async () => stored);
  t.mock.method(documents, 'getById', async () => stored);
  t.mock.method(documents, 'upsert', async (item) => { upserted.push(item); return item; });
  t.mock.method(chunks, 'setAclForDocument', async () => ({ succeeded: 1, failed: 0 }));
  t.mock.method(aiSearch, 'writeAcls', async () => 0);
  t.mock.method(syncOut, 'enqueueQuietly', async () => {});
  t.mock.method(restampChunks, 'enabled', () => true);
  t.mock.method(restampChunks, 'enqueue', async (message) => { messages.push(message); });
  return { upserted, messages };
}

async function push() {
  const res = mockRes();
  await documentController.upsertFromEagle({
    params: { eagleId: DOCUMENT_EAGLE_ID }, query: {}, user: STAFF, body: { doc: eagleDocument() }
  }, res);
  return res;
}

async function staffDelete() {
  const res = mockRes();
  await documentController.deleteDocument(
    { params: { id: DOCUMENT_EAGLE_ID }, query: {}, user: STAFF }, res);
  return res;
}

test('a re-stamp is owed when the ACL the chunks carry moved', async (t) => {
  await t.test('a read change alone is a change', () => {
    assert.strictEqual(chunks.parentFieldsChanged(rowAt(STAFF_ONLY), rowAt(PUBLIC)), true);
  });

  await t.test('the same roles in another order are not', () => {
    assert.strictEqual(
      chunks.parentFieldsChanged(rowAt(PUBLIC), rowAt([...PUBLIC].reverse())), false);
  });

  await t.test('an empty list and level 2 give chunks the same ACL', () => {
    assert.strictEqual(chunks.parentFieldsChanged(rowAt([]), rowAt(STAFF_ONLY)), false);
  });

  await t.test('a side with no read says nothing about it', () => {
    // A streamed ingest compares the document with its parent-field stamp, which has no `read`.
    const stamp = chunks.parentFieldsOf(rowAt(PUBLIC));
    assert.strictEqual(chunks.parentFieldsChanged(stamp, rowAt(PUBLIC)), false);
    assert.strictEqual(chunks.parentFieldsChanged(rowAt(PUBLIC), stamp), false);
  });
});

test('a re-stamp refuses a row with no read and patches none of its chunks', async (t) => {
  const { read: _dropped, ...row } = rowAt(PUBLIC);
  t.mock.method(cosmos, 'query', async () => ({ items: ['c0'], continuationToken: null }));
  const bulk = t.mock.method(cosmos, 'bulkVerified',
    async () => ({ succeeded: 1, failed: 0, skippedIds: [] }));
  const errors = [];

  const result = await chunks.reStampAfterWrite(systemAccess(), [row], [],
    { onError: (_doc, err) => errors.push(err.message) });

  assert.deepStrictEqual(result.failedDocumentIds, [DOCUMENT_EAGLE_ID]);
  assert.match(errors[0], /has no read\[\]/);
  assert.strictEqual(bulk.mock.callCount(), 0);
});

test('an Eagle push that moves read flags the row and queues its chunks', async (t) => {
  await t.test('published in Eagle', async (tt) => {
    const { upserted, messages } = wire(tt, rowAt(STAFF_ONLY));

    assert.strictEqual((await push()).statusCode, 200);

    assert.ok(upserted[0].read.includes('public'));
    assert.strictEqual(upserted[0].parentFieldsPending, true);
    assert.deepStrictEqual(messages, [MESSAGE]);
  });

  await t.test('a taken-over row keeps its read, so nothing is queued', async (tt) => {
    const { upserted, messages } = wire(tt, rowAt(STAFF_ONLY, { sourceSystem: 'demi' }));

    assert.strictEqual((await push()).statusCode, 200);

    assert.deepStrictEqual(upserted[0].read, STAFF_ONLY);
    assert.deepStrictEqual(messages, []);
  });
});

test('a staff delete queues a re-stamp only when it narrows the document', async (t) => {
  await t.test('a public document is flagged and queued once', async (tt) => {
    const { upserted, messages } = wire(tt, rowAt(PUBLIC));

    assert.strictEqual((await staffDelete()).statusCode, 200);

    assert.strictEqual(upserted[0].parentFieldsPending, true);
    assert.deepStrictEqual(messages, [MESSAGE]);
  });

  await t.test('a document already at level 2 queues none', async (tt) => {
    const { upserted, messages } = wire(tt, rowAt(STAFF_ONLY));

    assert.strictEqual((await staffDelete()).statusCode, 200);

    assert.strictEqual(upserted[0].isDeleted, true);
    assert.deepStrictEqual(messages, []);
  });
});
