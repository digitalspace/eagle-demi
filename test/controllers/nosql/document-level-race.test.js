'use strict';

// A level move reads the document and its project, then patches the row, then its chunks. Another writer
// can land in either gap: the move is judged on the row it lands on, and the chunks end on the stored row.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const documents = require('../../../src/repositories/documents');
const chunks = require('../../../src/repositories/chunks');
const aiSearch = require('../../../src/search/ai-search');
const syncOut = require('../../../src/sync-out');
const restampChunks = require('../../../src/jobs/restamp-chunks');
const documentController = require('../../../src/controllers/nosql/document');
const { readForLevel, systemAccess } = require('../../../src/helpers/access-sql');
const { mockRes, storedDocument, storedProject, DOCUMENT_EAGLE_ID } = require('../../helpers/eagle-mirror-fixtures');
const { recordEvents } = require('../../helpers/record-events');
const { documentChunksStore, chunkOf } = require('../../helpers/document-chunks-store');

const PUBLIC = readForLevel(4);
const IDIR = readForLevel(3);
const STAFF_ONLY = readForLevel(2);
const TEAM = readForLevel(1);
const STAFF = { preferred_username: 'staff.user', realm_access: { roles: ['staff'] } };
const MESSAGE = { documentId: DOCUMENT_EAGLE_ID, projectId: '207' };
const PUBLISH = { level: 4, confirm: true, reason: 'approved for release' };

const at = read => ({ read, ownRead: read, isPublished: read.includes('public') });

/**
 * One public project, one document at `read` and its two chunks. `beforePatch(n, store)` runs after the
 * route's reads and before its nth patch, where another write lands.
 */
function etagStore(t, read, beforePatch) {
  const row = storedDocument(at(read));
  const store = documentChunksStore(t, row, [chunkOf(row), chunkOf(row, { id: 'c1' })], { project: storedProject(PUBLIC), beforePatch });
  t.mock.method(aiSearch, 'writeAcls', async () => 1);
  t.mock.method(chunks, 'setAclForDocument');
  t.mock.method(syncOut, 'enqueueQuietly', async () => {});
  return store;
}

const onFirstPatch = change => async (n, store) => { if (n === 1) await change(store); };

async function closeProject(store, read = STAFF_ONLY) {
  store.project = storedProject(read);
  await documents.setAclForProject(systemAccess(), store.project.id, read);
}

async function setLevel(body) {
  const res = mockRes();
  await documentController.setLevel(
    { params: { id: DOCUMENT_EAGLE_ID }, query: { project: '207' }, user: STAFF, body }, res);
  return res;
}

test('a document opened while its project closes never ends public', async (t) => {
  const store = etagStore(t, STAFF_ONLY, onFirstPatch(closeProject));

  const res = await setLevel(PUBLISH);

  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(store.document.read, STAFF_ONLY);
  assert.strictEqual(store.document.isPublished, false);
  assert.deepStrictEqual(store.document.ownRead, PUBLIC, 'the staff choice waits for the project to reopen');
  assert.deepStrictEqual(aiSearch.writeAcls.mock.calls.at(-1).arguments[1][0].read, STAFF_ONLY);
  assert.deepStrictEqual(chunks.setAclForDocument.mock.calls.at(-1).arguments[2], STAFF_ONLY);
});

const chunkReads = store => store.chunks.map(chunk => chunk.read);

/** The re-stamp queue, recorded. The project closes to `read`, re-stamp included, just before the route writes the chunks. */
function closesBeforeChunkWrite(t, store, read) {
  const messages = [];
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.method(restampChunks, 'enabled', () => true);
  t.mock.method(restampChunks, 'enqueue', async (message) => { messages.push(message); });
  aiSearch.writeAcls.mock.mockImplementationOnce(async () => {
    await closeProject(store, read);
    await restampChunks.run(MESSAGE);
    // The next mark has to be later than the stamp this walk left, or the repair skips the chunks.
    t.mock.timers.tick(1000);
    assert.deepStrictEqual([chunkReads(store), store.document.parentFieldsPending], [[read, read], false]);
  });
  return messages;
}

async function assertRepaired(store, messages, read) {
  assert.deepStrictEqual(store.document.read, read);
  assert.strictEqual(store.document.parentFieldsPending, true, 'the chunks are wider than the document and nothing says so');
  assert.deepStrictEqual(messages, [MESSAGE]);
  await restampChunks.run(messages[0]);
  assert.deepStrictEqual([chunkReads(store), store.document.parentFieldsPending], [[read, read], false]);
}

test('chunks written after the project closed are flagged, queued and closed again', async (t) => {
  await t.test('a level move', async (tt) => {
    const store = etagStore(tt, STAFF_ONLY);
    const messages = closesBeforeChunkWrite(tt, store, STAFF_ONLY);

    assert.strictEqual((await setLevel(PUBLISH)).statusCode, 200);

    await assertRepaired(store, messages, STAFF_ONLY);
  });

  await t.test('a delete that did not move the level', async (tt) => {
    const store = etagStore(tt, STAFF_ONLY);
    const messages = closesBeforeChunkWrite(tt, store, TEAM);

    const res = mockRes();
    await documentController.deleteDocument({ params: { id: DOCUMENT_EAGLE_ID }, query: { project: '207' }, user: STAFF }, res);

    assert.strictEqual(res.statusCode, 200);
    await assertRepaired(store, messages, TEAM);
  });

  await t.test('a check that fails still queues the re-stamp and keeps the answer', async (tt) => {
    const store = etagStore(tt, STAFF_ONLY);
    const messages = closesBeforeChunkWrite(tt, store, STAFF_ONLY);
    const rowsForDocument = chunks.parentFieldRowsForDocument;
    let checks = 0;
    tt.mock.method(chunks, 'parentFieldRowsForDocument', async (...args) => {
      if (++checks === 2) throw new Error('cosmos unavailable');
      return rowsForDocument(...args);
    });

    assert.strictEqual((await setLevel(PUBLISH)).statusCode, 200);

    assert.deepStrictEqual(messages, [MESSAGE]);
  });
});

test('a level move judges the row it lands on', async (t) => {
  await t.test('with no other writer it reads each record once before its one patch', async (tt) => {
    let reads;
    const store = etagStore(tt, STAFF_ONLY, async (_n, s) => { reads = [...s.reads]; });

    assert.strictEqual((await setLevel(PUBLISH)).statusCode, 200);

    assert.deepStrictEqual(store.document.read, PUBLIC);
    assert.strictEqual(store.patches, 1);
    assert.strictEqual(reads.length, new Set(reads).size, `read twice: ${reads}`);
  });

  await t.test('one lost race is retried and keeps the other change', async (tt) => {
    const store = etagStore(tt, STAFF_ONLY, onFirstPatch(s => s.write({ displayName: 'Renamed' })));

    assert.strictEqual((await setLevel(PUBLISH)).statusCode, 200);

    assert.strictEqual(store.patches, 2);
    assert.deepStrictEqual(store.document.read, PUBLIC);
    assert.strictEqual(store.document.displayName, 'Renamed');
  });

  await t.test('losing every race answers 409 and leaves no audit row', async (tt) => {
    const events = recordEvents(tt);
    const store = etagStore(tt, STAFF_ONLY, async (_n, s) => s.write({}));

    const res = await setLevel(PUBLISH);

    assert.strictEqual(res.statusCode, 409);
    assert.match(res.body.error, /changed while its level was being set/);
    assert.deepStrictEqual(store.document.read, STAFF_ONLY);
    assert.deepStrictEqual(await events('Custom-DemiAudit_CL'), []);
  });

  await t.test('a document made public meanwhile is not pulled back without a reason', async (tt) => {
    const store = etagStore(tt, IDIR, onFirstPatch(s => s.write(at(PUBLIC))));

    const res = await setLevel({ level: 2 });

    assert.strictEqual(res.statusCode, 400);
    assert.match(res.body.error, /requires a non-empty reason/);
    assert.deepStrictEqual(store.document.read, PUBLIC);
  });

  await t.test('with a reason it is pulled back and audited as a takedown from level 4', async (tt) => {
    const events = recordEvents(tt);
    const store = etagStore(tt, IDIR, onFirstPatch(s => s.write(at(PUBLIC))));

    assert.strictEqual((await setLevel({ level: 2, reason: 'wrong attachment' })).statusCode, 200);

    assert.deepStrictEqual(store.document.read, STAFF_ONLY);
    const [row, ...others] = await events('Custom-DemiAudit_CL');
    assert.deepStrictEqual(others, []);
    assert.strictEqual(row.Action, 'record.takedown');
    assert.strictEqual(row.Detail.from, 4);
  });
});
