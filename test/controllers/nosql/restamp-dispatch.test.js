'use strict';

// `parentFieldsPending` is raised on the same upsert that moves the field and cleared only by a
// landed patch, so a poisoned re-stamp stays visible. Repair: backfill-chunk-parent-fields --pending.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const { Readable } = require('node:stream');

const { useConfig } = require('../../helpers/use-config');
const { documentChunksStore } = require('../../helpers/document-chunks-store');
const documents = require('../../../src/repositories/documents');
const chunks = require('../../../src/repositories/chunks');
const aiSearch = require('../../../src/search/ai-search');
const restampChunks = require('../../../src/jobs/restamp-chunks');
const cosmos = require('../../../src/db/cosmos-nosql');
const projects = require('../../../src/repositories/projects');
const { chunkProjectFilter, forgetParents } = require('../../../src/repositories/parent-gate');
const { cascadeProjectVisibility } = require('../../../src/domain/project-cascade');
const documentController = require('../../../src/controllers/nosql/document');
const { readForLevel } = require('../../../src/helpers/access-sql');
const { logger } = require('../../../src/utils/logger');
const {
  mockRes, STAFF, anonymous, storedDocument, DOCUMENT_EAGLE_ID
} = require('../../helpers/eagle-mirror-fixtures');

const DOC_ID = DOCUMENT_EAGLE_ID;
const NEW_TYPE_ID = 'cccccccccccccccccccccccc';
const ETAG = '"0x8DC1"';
/** What the repository answers a raise with, when the raise is a second write rather than a stamp
 *  riding the upsert. */
const RAISED_AT = '2026-09-01T00:00:00.000Z';

/** A staff re-type through PUT /documents/:id — the shortest write that moves a parent field. */
const retype = (controller, res = mockRes()) => controller.updateDocument({
  params: { id: DOC_ID }, query: {}, user: STAFF, body: { typeId: NEW_TYPE_ID }
}, res);

function withInline(t, on) {
  useConfig(t, { chunkRestampInline: on });
}

/** The write itself, mocked, plus recorders for both re-stamp paths and for the flag. */
function watchWrite(t) {
  t.mock.method(documents, 'getById', async () => storedDocument({ _etag: ETAG }));
  const upserted = [];
  t.mock.method(documents, 'upsert', async (item) => { upserted.push(item); return item; });
  t.mock.method(aiSearch, 'writeAcls', async () => 0);
  const patched = [];
  t.mock.method(chunks, 'setParentFieldsForDocument', async (access, id, document) => {
    patched.push({ id, document });
    return { succeeded: 1, failed: 0, statusCounts: {}, requestCharge: 1 };
  });
  const warnings = [];
  t.mock.method(logger, 'warn', (message, meta) => { warnings.push({ message, meta }); });
  const flagged = [];
  t.mock.method(documents, 'setParentFieldsPending', async (id, projectId, pending, guard) => {
    flagged.push({ id, projectId, pending, guard });
    return pending ? { status: 'raised', pendingAt: RAISED_AT } : { status: 'cleared', pendingAt: null };
  });
  return { upserted, patched, warnings, flagged };
}

/** Reads answer what `watchWrite` recorded: the chunks as walked, the row as written, plus `moved` once it was walked. */
function storeLanded(t, upserted, patched, moved = {}) {
  // Node restores a method mocked twice to its first mock, which would leak into later tests.
  documents.getById.mock.mockImplementation(async () =>
    (patched.length ? { ...upserted.at(-1), ...moved } : storedDocument({ _etag: ETAG })));
  t.mock.method(chunks, 'parentFieldRowsForDocument', async () => patched.map(p => chunks.walkFieldsOf(p.document)));
}

/** Just the flag recorder, for the paths that write no document row of their own. */
function watchPending(t) {
  const flagged = [];
  t.mock.method(documents, 'setParentFieldsPending', async (id, projectId, pending, guard) => {
    flagged.push({ id, projectId, pending, guard });
    return pending ? { status: 'raised', pendingAt: RAISED_AT } : { status: 'cleared', pendingAt: null };
  });
  return { flagged };
}

/**
 * An NDJSON ingest request, the streaming door. A real Readable, because the handler drives it with
 * readline and the batching is the whole point of the case below.
 */
const streamOf = (blocks) => ({
  stream: Readable.from([JSON.stringify({}), ...blocks.map(b => JSON.stringify(b))].map(l => `${l}\n`)),
  params: { id: DOC_ID }, query: {}, user: STAFF, is: (type) => type === 'application/x-ndjson'
});

/** Enough markdown to cross the streaming batch bound `n` times. */
const blocksFor = (batches) =>
  Array.from({ length: batches * 210 }, (_, i) => `Para ${i} ${'q'.repeat(2600)}`);

/** What the row carries when the write owes a re-stamp. */
function assertRaised(row, label) {
  assert.strictEqual(row.parentFieldsPending, true, label);
  assert.match(row.parentFieldsPendingAt, /^\d{4}-\d{2}-\d{2}T/,
    'the timestamp is how long the drift has stood, so the reconcile can age it');
}

// Resets the module-level warn-once flag. Only the controller and the module holding the flag
// leave the cache, so the mocks above still point at the objects they require.
function freshController(t) {
  const MODULES = ['../../../src/domain/documents', '../../../src/controllers/nosql/document']
    .map(m => require.resolve(m));
  const cached = MODULES.map(m => require.cache[m]);
  for (const m of MODULES) delete require.cache[m];
  t.after(() => { MODULES.forEach((m, i) => { require.cache[m] = cached[i]; }); });
  return require(MODULES[1]);
}

test('a queue name sends the work to the queue, on a row already flagged', async (t) => {
  // A sent message is no proof the walk happened, so the flag comes from the write itself and
  // stays until the handler clears it.
  t.afterEach(() => t.mock.restoreAll());
  t.mock.method(restampChunks, 'enabled', () => true);
  const messages = [];
  t.mock.method(restampChunks, 'enqueue', async (message) => { messages.push(message); });
  const { upserted, patched, flagged } = watchWrite(t);

  await retype(documentController);

  assert.deepStrictEqual(messages, [{ documentId: DOC_ID, projectId: '207' }]);
  assert.deepStrictEqual(patched, [], 'the walk is what the queue exists to keep off the request');
  assert.strictEqual(upserted.length, 1);
  assertRaised(upserted[0], 'an enqueued re-stamp that never lands has to leave a trace');
  assert.deepStrictEqual(flagged, [],
    'the flag rides the write, so there is no second round trip to raise it');
});

test('a re-stamp that could not be queued needs no second write', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  t.mock.method(restampChunks, 'enabled', () => true);
  t.mock.method(restampChunks, 'enqueue', async () => { throw new Error('queue unreachable'); });
  const { upserted, flagged } = watchWrite(t);
  const errors = [];
  t.mock.method(logger, 'error', (message, meta) => { errors.push({ message, meta }); });

  const res = mockRes();
  await retype(documentController, res);

  assert.strictEqual(res.statusCode, 200, 'the document write itself had already landed');
  assertRaised(upserted[0], 'a failed enqueue is the case the flag always covered');
  assert.deepStrictEqual(flagged, [],
    'the row went in flagged, so a failed enqueue is a log line and nothing more');
  assert.strictEqual(errors.length, 1);
  assert.match(errors[0].message, /could not be queued/);
});

test('a message that poisons leaves the flag standing', async (t) => {
  // End to end: enqueue succeeds, every attempt fails, the message poisons, the flag stays.
  t.afterEach(() => t.mock.restoreAll());
  t.mock.method(restampChunks, 'enabled', () => true);
  const messages = [];
  t.mock.method(restampChunks, 'enqueue', async (message) => { messages.push(message); });
  const { upserted, flagged } = watchWrite(t);
  t.mock.method(logger, 'error', () => {});

  await retype(documentController);
  assertRaised(upserted[0], 'nothing else in this sequence ever writes the flag');

  chunks.setParentFieldsForDocument.mock.mockImplementation(async () => {
    throw new Error('cosmos unavailable');
  });
  await assert.rejects(
    () => restampChunks.run(JSON.stringify(messages[0]), { attempt: 1, maxAttempts: 1 }),
    /cosmos unavailable/);

  assert.deepStrictEqual(flagged, [],
    'a poisoned job clears nothing, which is exactly what leaves the document countable');
});

test('CHUNK_RESTAMP_INLINE walks the chunks on the request and clears the flag it raised',
  async (t) => {
    t.afterEach(() => t.mock.restoreAll());
    withInline(t, true);
    const { upserted, patched, flagged } = watchWrite(t);
    storeLanded(t, upserted, patched);
    const messages = [];
    t.mock.method(restampChunks, 'enqueue', async (message) => { messages.push(message); });

    await retype(documentController);

    // `func start` has no storage account to send to, so the opt-in is the only way to see the
    // re-stamp happen at all without Azure.
    assert.strictEqual(patched.length, 1);
    assert.strictEqual(patched[0].document.typeId, NEW_TYPE_ID);
    assert.deepStrictEqual(messages, []);
    assertRaised(upserted[0], 'the flag goes up before the walk, on this path too');
    // Token guard, as in the queue handler: a newer change's flag survives the clear, and an
    // unrelated write in between does not refuse it (an etag guard would).
    assert.deepStrictEqual(flagged, [{
      id: DOC_ID,
      projectId: '207',
      pending: false,
      guard: { pendingAt: upserted[0].parentFieldsPendingAt }
    }]);
  });

test('an inline walk whose document closed under it leaves the flag raised', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  withInline(t, true);
  const { upserted, patched, flagged } = watchWrite(t);
  storeLanded(t, upserted, patched, { read: ['staff'] });

  const res = mockRes();
  await retype(documentController, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(patched.length, 1, 'no walk ran, so there was nothing to settle');
  assert.deepStrictEqual(flagged, [{ id: DOC_ID, projectId: '207', pending: true, guard: undefined }]);
});

test('an inline walk that fails leaves the flag raised', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  withInline(t, true);
  const { upserted, flagged } = watchWrite(t);
  chunks.setParentFieldsForDocument.mock.mockImplementation(async () => {
    throw new Error('cosmos unavailable');
  });
  t.mock.method(logger, 'error', () => {});

  await retype(documentController);

  assertRaised(upserted[0]);
  assert.deepStrictEqual(flagged, [], 'only a landed patch clears it');
});

test('an inline walk that lost a chunk leaves the flag raised too', async (t) => {
  // Part-stamped is still stale: some chunks answer the new value and some the old.
  t.afterEach(() => t.mock.restoreAll());
  withInline(t, true);
  const { flagged } = watchWrite(t);
  chunks.setParentFieldsForDocument.mock.mockImplementation(async () =>
    ({ succeeded: 12, failed: 7, statusCounts: {}, requestCharge: 1 }));
  t.mock.method(logger, 'error', () => {});

  await retype(documentController);

  assert.deepStrictEqual(flagged, []);
});

test('with neither set the re-stamp is skipped, warned about once, and the write still succeeds',
  async (t) => {
    t.afterEach(() => t.mock.restoreAll());
    withInline(t, false);
    const controller = freshController(t);
    const { upserted, patched, warnings, flagged } = watchWrite(t);
    const messages = [];
    t.mock.method(restampChunks, 'enqueue', async (message) => { messages.push(message); });

    assert.strictEqual(restampChunks.enabled(), false, 'the suite sets no queue name');

    const first = mockRes();
    await retype(controller, first);
    await retype(controller);

    assert.strictEqual(first.statusCode, 200,
      'a misconfigured re-stamp must never be the reason a document push fails');
    assert.deepStrictEqual(patched, [],
      'the inline walk is an opt-in — arriving at it by losing a setting is the timeout this ' +
      'change exists to prevent');
    assert.deepStrictEqual(messages, []);
    const skipped = warnings.filter(w => /CHUNK_RESTAMP_INLINE/.test(w.message));
    assert.strictEqual(skipped.length, 1,
      'one line per worker: this fires on every write that moves a field, and a line per request ' +
      'would bury the pushes themselves');
    assert.strictEqual(skipped[0].meta.documentId, DOC_ID);
    // The warning is once per WORKER, so it cannot say which documents were skipped. The flag is
    // per document, and it is what `--pending` and the nightly reconcile read.
    assert.strictEqual(upserted.length, 2);
    upserted.forEach(row => assertRaised(row));
    assert.deepStrictEqual(flagged, []);
  });

test('a project cascade queues one message for the documents it flagged', async (t) => {
  const PUBLIC = readForLevel(4);
  const CLOSED = { read: readForLevel(2), isPublished: false };
  const PARTLY = 'Project visibility changed, but its documents were not fully updated.';
  const landed = { succeeded: 2, failed: 0, failedIds: [], rows: [], flagged: 2 };

  /** The stored project at `acl`, every other child container empty, and `documentCascade` as the documents' result. */
  function cascade(tt, { acl = CLOSED, documentCascade = async () => landed, enqueue = async () => {} } = {}) {
    tt.mock.method(documents, 'setAclForProject', documentCascade);
    tt.mock.method(projects, 'readForWrite', async () => acl);
    tt.mock.method(aiSearch, 'writeAcls', async () => 0);
    tt.mock.method(restampChunks, 'enabled', () => true);
    const queued = tt.mock.method(restampChunks, 'enqueueProject', enqueue);
    for (const level of ['info', 'warn', 'error']) tt.mock.method(logger, level, () => {});
    return {
      messages: () => queued.mock.calls.map(call => call.arguments[0]),
      run: () => cascadeProjectVisibility('207', acl, undefined, { updates: false })
    };
  }

  /** The real document cascade over two rows whose own level is public, one of them deleted and so staff-only either way. */
  async function flagsOneOfTwo(tt, from, acl) {
    const { run, messages } = cascade(tt, { acl, documentCascade: documents.setAclForProject });
    const rows = [{ id: 'live', read: from }, { id: 'deleted', read: CLOSED.read, isDeleted: true }]
      .map(row => ({ ...row, projectId: '207', ownRead: PUBLIC }));
    tt.mock.method(cosmos, 'query', async container => ({ items: container === 'documents' ? rows : [] }));
    const bulk = tt.mock.method(cosmos, 'bulkVerified', async (_container, operations) =>
      ({ succeeded: operations.length, failed: 0, failedIds: [], skippedIds: [], statusCounts: {}, requestCharge: 0 }));

    assert.strictEqual(await run(), null);

    const flagged = bulk.mock.calls[0].arguments[1]
      .filter(({ resourceBody }) => resourceBody.operations.some(op => op.path === '/parentFieldsPending' && op.value === true));
    assert.deepStrictEqual(flagged.map(op => op.id), ['live']);
    assert.deepStrictEqual(messages(), [{ projectId: '207' }]);
  }

  await t.test('closing', tt => flagsOneOfTwo(tt, PUBLIC, CLOSED));
  await t.test('opening', tt => flagsOneOfTwo(tt, CLOSED.read, { read: PUBLIC, isPublished: true }));

  await t.test('none when no document moved', async (tt) => {
    const { run, messages } = cascade(tt, { documentCascade: async () => ({ ...landed, flagged: 0 }) });
    await run();
    assert.deepStrictEqual(messages(), []);
  });

  await t.test('also when some documents failed, with the same answer as before', async (tt) => {
    const { run, messages } = cascade(tt, { documentCascade: async () => ({ ...landed, failed: 1, failedIds: ['d3'] }) });
    assert.strictEqual(await run(), PARTLY);
    assert.deepStrictEqual(messages(), [{ projectId: '207' }]);
  });

  await t.test('also when the cascade threw, since a batch may have landed', async (tt) => {
    const { run, messages } = cascade(tt, { documentCascade: async () => { throw new Error('429'); } });
    assert.match(await run(), /its documents were not updated/);
    assert.deepStrictEqual(messages(), [{ projectId: '207' }]);
  });

  await t.test('a message that cannot be queued is logged and does not change the answer', async (tt) => {
    const { run } = cascade(tt, { enqueue: async () => { throw new Error('queue unreachable'); } });
    assert.strictEqual(await run(), null);
    assert.match(logger.error.mock.calls[0].arguments[0], /re-stamp for project 207 could not be queued: queue unreachable/);
  });
});

test('a closed project leaves anonymous text search on this instance at once', async (t) => {
  const open = { id: '207', read: readForLevel(4) };
  const closed = { id: '207', read: readForLevel(2), isPublished: false };
  let stored = open;
  t.mock.method(cosmos, 'query', async container => ({ items: container === 'projects' ? [stored] : [] }));
  t.mock.method(projects, 'readForWrite', async () => closed);
  t.mock.method(aiSearch, 'writeAcls', async () => 0);
  forgetParents();
  t.after(forgetParents);
  assert.strictEqual(await chunkProjectFilter(anonymous()), null);

  stored = closed;
  await cascadeProjectVisibility('207', closed, undefined, { updates: false });

  assert.match(await chunkProjectFilter(anonymous()), /207/);
});

test('a write that moves no parent field carries no flag', async (t) => {
  // The flag has to mean something. Stamping every write would put the whole corpus on the
  // reconcile line and `--pending` would re-walk 1.1M chunks a night.
  t.afterEach(() => t.mock.restoreAll());
  const { upserted, flagged } = watchWrite(t);

  const res = mockRes();
  await documentController.updateDocument({
    params: { id: DOC_ID }, query: {}, user: STAFF, body: { displayName: 'Application (revised)' }
  }, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(upserted.length, 1);
  assert.strictEqual(upserted[0].parentFieldsPending, undefined);
  assert.strictEqual(upserted[0].parentFieldsPendingAt, undefined);
  assert.deepStrictEqual(flagged, []);
});

test('the flag never reaches the caller', async (t) => {
  // It is DEMI bookkeeping about its own chunks, and PUT echoes the saved row back. The vis
  // catalog is an allow-list, so an uncatalogued key is dropped — this is the case that says so.
  t.afterEach(() => t.mock.restoreAll());
  watchWrite(t);

  const res = mockRes();
  await retype(documentController, res);

  assert.strictEqual(res.statusCode, 200);
  assert.ok(!Object.hasOwn(res.body, 'parentFieldsPending'));
  assert.ok(!Object.hasOwn(res.body, 'parentFieldsPendingAt'));
});

test('a second raise mints a token later than the one already on the row', async (t) => {
  // Two raises in one millisecond must get distinct `parentFieldsPendingAt` tokens, or the first
  // re-stamp's clear takes down the second raise's flag.
  t.afterEach(() => t.mock.restoreAll());
  t.mock.method(restampChunks, 'enabled', () => true);
  t.mock.method(restampChunks, 'enqueue', async () => {});
  // Stands in for "the clock has not moved since the last raise", with the skew made visible.
  const alreadyRaisedAt = new Date(Date.now() + 60000).toISOString();
  t.mock.method(documents, 'getById', async () => storedDocument({
    _etag: ETAG, parentFieldsPending: true, parentFieldsPendingAt: alreadyRaisedAt
  }));
  const upserted = [];
  t.mock.method(documents, 'upsert', async (item) => { upserted.push(item); return item; });
  t.mock.method(aiSearch, 'writeAcls', async () => 0);

  await retype(documentController);

  assert.ok(upserted[0].parentFieldsPendingAt > alreadyRaisedAt,
    'the new token must beat the one it replaces, or one clear takes down two raises: ' +
    `${upserted[0].parentFieldsPendingAt} is not later than ${alreadyRaisedAt}`);
});

test('a parent field that moved mid-ingest is raised again when the last batch has landed',
  async (t) => {
    // A mid-stream re-type's walk reaches only chunks written so far, then clears its flag; later
    // batches carry the old type, so the ingest closes the window from its own end.
    t.afterEach(() => t.mock.restoreAll());
    t.mock.method(restampChunks, 'enabled', () => true);
    const messages = [];
    t.mock.method(restampChunks, 'enqueue', async (message) => { messages.push(message); });

    // Read at the top of the request, and again once the last batch has landed. The re-type lands
    // in between.
    let reads = 0;
    t.mock.method(documents, 'getById', async () => {
      reads += 1;
      return reads === 1 ? storedDocument() : storedDocument({ typeId: NEW_TYPE_ID });
    });
    t.mock.method(documents, 'patchExtraction', async () => ({}));
    const batches = [];
    t.mock.method(chunks, 'upsertBatch', async (access, id, items) => {
      batches.push(items.length);
      return { succeeded: items.length, failed: 0, statusCounts: {} };
    });
    t.mock.method(chunks, 'deleteSurplus', async () => ({ succeeded: 0, failed: 0 }));
    const { flagged } = watchPending(t);

    const res = mockRes();
    await documentController.ingestChunks(streamOf(blocksFor(2)), res);

    assert.strictEqual(res.statusCode, 200, 'the chunks landed; the drift is a separate fact');
    assert.ok(batches.length > 1, `the window only exists across batches, got ${batches.length}`);
    assert.deepStrictEqual(flagged,
      [{ id: DOC_ID, projectId: '207', pending: true, guard: undefined }],
      'the document has to go back on the reconcile line, or the drift is invisible');
    assert.deepStrictEqual(messages, [{ documentId: DOC_ID, projectId: '207' }],
      'and a re-stamp has to be sent, now that the whole chunk set exists to walk');
  });

test('the JSON ingest path checks for the same drift', async (t) => {
  // Both doors, one rule. A 10 MB markdown is still seconds of chunking and one bulk write per 100
  // chunks, and this path stamps from a snapshot exactly as the streaming one does.
  t.afterEach(() => t.mock.restoreAll());
  t.mock.method(restampChunks, 'enabled', () => true);
  const messages = [];
  t.mock.method(restampChunks, 'enqueue', async (message) => { messages.push(message); });
  let reads = 0;
  t.mock.method(documents, 'getById', async () => {
    reads += 1;
    return reads === 1 ? storedDocument() : storedDocument({ typeId: NEW_TYPE_ID });
  });
  t.mock.method(documents, 'patchExtraction', async () => ({}));
  t.mock.method(chunks, 'replaceForDocument', async (access, id, items) =>
    ({ succeeded: items.length, failed: 0, statusCounts: {} }));
  const { flagged } = watchPending(t);

  await documentController.ingestChunks({
    params: { id: DOC_ID }, query: {}, user: STAFF, body: { markdown: 'x'.repeat(9000) }
  }, mockRes());

  assert.deepStrictEqual(flagged,
    [{ id: DOC_ID, projectId: '207', pending: true, guard: undefined }]);
  assert.deepStrictEqual(messages, [{ documentId: DOC_ID, projectId: '207' }]);
});

test('an ingest that fails after its document closed leaves the chunks it wrote flagged', async (t) => {
  const PUBLIC = readForLevel(4);
  const CLOSED = readForLevel(2);
  const MESSAGE = { documentId: DOC_ID, projectId: '207' };
  const SHORT = { succeeded: 1, failed: 1, statusCounts: { 429: 1 } };

  /** A public document in the store, with a queue that records what it is sent. */
  function publicDocument(tt) {
    tt.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    for (const level of ['info', 'warn', 'error']) tt.mock.method(logger, level, () => {});
    tt.mock.method(restampChunks, 'enabled', () => true);
    const queued = tt.mock.method(restampChunks, 'enqueue', async () => {});
    const store = documentChunksStore(tt, storedDocument({ read: PUBLIC }), []);
    return { store, queued };
  }

  /** The project's cascade and its whole re-stamp, which clears its own mark on the chunks there so far. */
  async function closeAndReStamp(tt, store) {
    // Every mark from here on has to be later than the stamp the ingest puts on its chunks.
    tt.mock.timers.tick(1000);
    store.write({ read: CLOSED, isPublished: false });
    await documents.setParentFieldsPending(DOC_ID, '207', true);
    await restampChunks.run(MESSAGE, { attempt: 1, maxAttempts: 3 });
    assert.strictEqual(store.document.parentFieldsPending, false, 'precondition: the re-stamp settled');
  }

  async function assertFlaggedThenRepaired({ store, queued }) {
    assert.ok(store.chunks.some(chunk => chunk.read.includes('public')), 'precondition: a chunk landed after the re-stamp');
    assert.strictEqual(store.document.parentFieldsPending, true);
    assert.deepStrictEqual(queued.mock.calls.map(call => call.arguments[0]), [MESSAGE]);

    await restampChunks.run(MESSAGE, { attempt: 1, maxAttempts: 3 });
    assert.deepStrictEqual(store.chunks.filter(chunk => chunk.read.includes('public')), []);
  }

  /** Streams two batches: the first lands, the document closes, one chunk of the second lands and `second` ends it. */
  async function streamClosedMidway(tt, second) {
    const world = publicDocument(tt);
    const { store } = world;
    const upsert = tt.mock.method(chunks, 'upsertBatch', async (_access, _id, items) => {
      if (upsert.mock.callCount() === 0) {
        store.chunks.push(...items);
        return { succeeded: items.length, failed: 0, statusCounts: {} };
      }
      await closeAndReStamp(tt, store);
      store.chunks.push(items[0]);
      return second();
    });
    const res = mockRes();
    await documentController.ingestChunks(streamOf(blocksFor(2)), res);
    return { ...world, res };
  }

  await t.test('a stream whose second batch falls short', async (tt) => {
    const { res, ...world } = await streamClosedMidway(tt, () => SHORT);

    assert.strictEqual(res.statusCode, 500);
    assert.match(res.body.error, /^chunk write incomplete: 1 of \d+ failed/);
    assert.strictEqual(world.store.document.contentExtractionError, res.body.error);
    await assertFlaggedThenRepaired(world);
  });

  await t.test('a stream whose second batch throws', async (tt) => {
    const { res, ...world } = await streamClosedMidway(tt, () => { throw new Error('socket hang up'); });

    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(world.store.document.contentExtractionError, 'chunk ingest failed: internal error');
    await assertFlaggedThenRepaired(world);
  });

  await t.test('a JSON ingest whose write falls short', async (tt) => {
    const world = publicDocument(tt);
    tt.mock.method(chunks, 'replaceForDocument', async (_access, _id, items) => {
      await closeAndReStamp(tt, world.store);
      world.store.chunks.push(items[0]);
      return SHORT;
    });
    const res = mockRes();
    await documentController.ingestChunks({
      params: { id: DOC_ID }, query: {}, user: STAFF, body: { markdown: 'x'.repeat(9000) }
    }, res);

    assert.strictEqual(res.statusCode, 500);
    assert.match(res.body.error, /^chunk write incomplete: 1 of \d+ failed/);
    await assertFlaggedThenRepaired(world);
  });
});

test('a long stream picks up a parent field that moved, without a read per batch', async (t) => {
  // The stream re-reads the row every 25 batches. That narrows the window, not closes it: the
  // end-of-ingest flag covers batches between reads.
  t.afterEach(() => t.mock.restoreAll());
  t.mock.method(restampChunks, 'enabled', () => true);
  t.mock.method(restampChunks, 'enqueue', async () => {});
  let reads = 0;
  t.mock.method(documents, 'getById', async () => {
    reads += 1;
    return reads === 1 ? storedDocument() : storedDocument({ typeId: NEW_TYPE_ID });
  });
  t.mock.method(documents, 'patchExtraction', async () => ({}));
  const stamped = [];
  t.mock.method(chunks, 'upsertBatch', async (access, id, items) => {
    stamped.push(items.map(chunk => chunk.typeId));
    return { succeeded: items.length, failed: 0, statusCounts: {} };
  });
  t.mock.method(chunks, 'deleteSurplus', async () => ({ succeeded: 0, failed: 0 }));
  watchPending(t);

  // One chunk per block, so the batch count is the block count over the streaming bound.
  await documentController.ingestChunks(streamOf(blocksFor(27)), mockRes());

  const firstFresh = stamped.findIndex(types => types.includes(NEW_TYPE_ID));
  assert.ok(firstFresh > 0,
    `the tail of the stream kept stamping the snapshot, over ${stamped.length} batches`);
  assert.ok(reads < stamped.length / 2,
    `a point read per batch is what the cadence avoids: ${reads} reads for ${stamped.length} batches`);
});

test('a value that moved and moved back during a stream is still raised', async (t) => {
  // The type moved and came back, so start and end agree, but batches after the mid-stream refresh
  // carry the other value. Only the stream itself can report that drift.
  t.afterEach(() => t.mock.restoreAll());
  t.mock.method(restampChunks, 'enabled', () => true);
  const messages = [];
  t.mock.method(restampChunks, 'enqueue', async (message) => { messages.push(message); });

  // Read 1 is the snapshot, read 2 the mid-stream refresh, read 3 the end-of-ingest check.
  let reads = 0;
  t.mock.method(documents, 'getById', async () => {
    reads += 1;
    return reads === 2 ? storedDocument({ typeId: NEW_TYPE_ID }) : storedDocument();
  });
  t.mock.method(documents, 'patchExtraction', async () => ({}));
  const stamped = [];
  t.mock.method(chunks, 'upsertBatch', async (access, id, items) => {
    stamped.push(items.map(chunk => chunk.typeId));
    return { succeeded: items.length, failed: 0, statusCounts: {} };
  });
  t.mock.method(chunks, 'deleteSurplus', async () => ({ succeeded: 0, failed: 0 }));
  const { flagged } = watchPending(t);

  const res = mockRes();
  await documentController.ingestChunks(streamOf(blocksFor(27)), res);

  assert.strictEqual(res.statusCode, 200, 'the chunks landed; the drift is a separate fact');
  assert.strictEqual(reads, 3, `the refresh has to have run for this to be the case, got ${reads}`);
  assert.ok(stamped.some(types => types.includes(NEW_TYPE_ID)),
    'no batch carried the middle value, so there is no drift here to find');
  assert.deepStrictEqual(flagged,
    [{ id: DOC_ID, projectId: '207', pending: true, guard: undefined }],
    'the chunks stamped mid-stream are wrong and nothing is on the reconcile line for them');
  assert.deepStrictEqual(messages, [{ documentId: DOC_ID, projectId: '207' }]);
});

test('a raise that loses every race at ingest end does not fail the ingest', async (t) => {
  // Chunks and extracted mark have landed; a throw here would 500 and make the extraction host
  // re-ingest, minutes of GPU per document.
  t.afterEach(() => t.mock.restoreAll());
  t.mock.method(restampChunks, 'enabled', () => true);
  t.mock.method(restampChunks, 'enqueue', async () => {});
  let reads = 0;
  t.mock.method(documents, 'getById', async () => {
    reads += 1;
    return reads === 1 ? storedDocument() : storedDocument({ typeId: NEW_TYPE_ID });
  });
  t.mock.method(documents, 'patchExtraction', async () => ({}));
  t.mock.method(chunks, 'replaceForDocument', async (access, id, items) =>
    ({ succeeded: items.length, failed: 0, statusCounts: {} }));
  t.mock.method(documents, 'setParentFieldsPending', async () => {
    throw new Error('parentFieldsPending raise lost 3 races');
  });
  const errors = [];
  t.mock.method(logger, 'error', (message, meta) => { errors.push({ message, meta }); });

  const res = mockRes();
  await documentController.ingestChunks({
    params: { id: DOC_ID }, query: {}, user: STAFF, body: { markdown: 'x'.repeat(9000) }
  }, res);

  assert.strictEqual(res.statusCode, 200);
  assert.ok(errors.some(e => /drift check/.test(e.message)),
    'a lost raise that nobody logs is drift nothing will ever look for');
});

test('an ingest nothing moved under raises nothing', async (t) => {
  // The check has to mean something. Raising on every ingest would put the whole corpus on the
  // reconcile line for the length of a re-extraction.
  t.afterEach(() => t.mock.restoreAll());
  t.mock.method(restampChunks, 'enabled', () => true);
  const messages = [];
  t.mock.method(restampChunks, 'enqueue', async (message) => { messages.push(message); });
  t.mock.method(documents, 'getById', async () => storedDocument());
  t.mock.method(documents, 'patchExtraction', async () => ({}));
  t.mock.method(chunks, 'upsertBatch', async (access, id, items) =>
    ({ succeeded: items.length, failed: 0, statusCounts: {} }));
  t.mock.method(chunks, 'deleteSurplus', async () => ({ succeeded: 0, failed: 0 }));
  const { flagged } = watchPending(t);

  await documentController.ingestChunks(streamOf(blocksFor(2)), mockRes());

  assert.deepStrictEqual(flagged, []);
  assert.deepStrictEqual(messages, []);
});
