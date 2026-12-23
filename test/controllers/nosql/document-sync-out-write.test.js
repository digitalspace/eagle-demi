'use strict';

// Staff writes on a document must reach Eagle through sync-out: an Eagle row is taken over, and a user delete only
// flags the row. Each case drives the controller over one in-memory Cosmos, then the sync-out run.

process.env.NODE_ENV = 'test';
// Before src/config is first required: the audit writer is inert without the DCR pair, and a batch of 1 flushes at once.
process.env.AUDIT_DCR_ENDPOINT = 'https://dcr-test.canadacentral-1.ingest.monitor.azure.com';
process.env.AUDIT_DCR_IMMUTABLE_ID = 'dcr-testimmutableid';
process.env.AUDIT_MAX_BATCH = '1';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../../src/db/cosmos-nosql');
const audit = require('../../../src/utils/audit');
const documents = require('../../../src/repositories/documents');
const chunks = require('../../../src/repositories/chunks');
const aiSearch = require('../../../src/search/ai-search');
const syncOut = require('../../../src/sync-out');
const eagle = require('../../../src/sync-out/eagle');
const documentController = require('../../../src/controllers/nosql/document');
const { cascadeProjectVisibility } = require('../../../src/domain/project-cascade');
const { levelOfRead, readForLevel } = require('../../../src/helpers/access-sql');
const { NOT_DELETED } = require('../../../src/repositories/_sql');
const { logger } = require('../../../src/utils/logger');
const { mockRes } = require('../../helpers/mock-res');
const { evaluate } = require('../../helpers/updates-store');
const { API, useEnv, wireQueue, wireEagle, keys } = require('../../helpers/sync-out-eagle');

const ENV = {
  SYNC_OUT_EAGLE_ENABLED: 'true',
  SYNC_OUT_EAGLE_DOCUMENT_ENABLED: 'true',
  EAGLE_PROTECTED_API_BASE: API,
  EAGLE_KC_CLIENT_ID: 'demi-sync-out',
  EAGLE_KC_CLIENT_SECRET: 'not-a-real-value',
  EAGLE_ENGAGE_MILESTONE: '5cf00c03a266b7e1877504aa'
};

const EAGLE_ID = '5cf00c03a266b7e1877504dd';
const ROW_ID = '7d1e2f40-0000-4000-8000-0000000000d1';
const PUBLIC_ACL = ['public', 'staff', 'idir'];
const STAFF = { preferred_username: 'staff.user', realm_access: { roles: ['staff'] } };
const SYSADMIN = { preferred_username: 'admin.user', realm_access: { roles: ['sysadmin'] } };
const PUT = `PUT /document/${EAGLE_ID}`;
const UNPUBLISH = `PUT /document/${EAGLE_ID}/unpublish`;
const LIVE_ONLY = `FROM c WHERE ${NOT_DELETED.clause}`;
const HELD_AT = '2026-11-01T00:00:00.000Z';
const UNPUBLISHED = 'Unpublished in eagle-admin';
const INCIDENT = 'incident 42: wrong attachment';
const precondition = () => Object.assign(new Error('precondition failed'), { code: 412 });

let auditRows = [];
audit._setTransport(async (_stream, batch) => { auditRows.push(...batch); });

/** A DEMI row Eagle already holds as public, sent at version 0. */
const demiRow = (overrides = {}) => ({
  id: ROW_ID, projectId: '1234', sourceSystem: 'demi', eagleId: EAGLE_ID, displayName: 'Draft plan',
  read: PUBLIC_ACL, ownRead: PUBLIC_ACL, isPublished: true, syncVersion: 0,
  syncOut: { eagle: { status: 'sent', sentVersion: 0, published: true } },
  ...overrides
});

/** A row Eagle pushed: never sent, no version. */
const eagleRow = (overrides = {}) => demiRow({ sourceSystem: 'eagle', syncVersion: undefined, syncOut: undefined, ...overrides });

const project = read => ({ container: 'projects', id: '1234', read, isPublished: read.includes('public') });

/**
 * Cosmos over `rows` (`{ container, ...row }`): etag-guarded writes, live-only patches, `store.query` (none by default).
 * `store.race`, when set, runs once just before the next write or patch, as a concurrent writer would.
 */
function wireStore(t, rows) {
  const partitionOf = (container, row) => (container === 'documents' ? row.projectId : row.id);
  const key = (container, id, pk) => `${container}|${id}|${pk}`;
  const store = { rows: new Map(), writes: 0, race: null, query: () => [] };
  const race = () => { const run = store.race; store.race = null; if (run) run(); };
  for (const { container, ...row } of rows) store.rows.set(key(container, row.id, partitionOf(container, row)), { ...row, _etag: 'e0' });
  const write = (container, item, etag) => {
    const at = key(container, item.id, partitionOf(container, item));
    const current = store.rows.get(at);
    if (etag && (!current || current._etag !== etag)) throw precondition();
    store.writes += 1;
    store.rows.set(at, { ...structuredClone(item), _etag: `e${store.writes}` });
    return structuredClone(store.rows.get(at));
  };
  const patch = (container, id, pk, operations) => {
    const next = { ...store.rows.get(key(container, id, pk)) };
    for (const op of operations) {
      const field = op.path.slice(1);
      if (op.op === 'set') next[field] = op.value;
      else if (op.op === 'incr') next[field] = (next[field] ?? 0) + op.value;
      else throw new Error(`unknown patch op ${op.op}`);
    }
    return write(container, next);
  };
  t.mock.method(cosmos, 'readItem', async (container, id, pk) => structuredClone(store.rows.get(key(container, id, pk)) ?? null));
  t.mock.method(cosmos, 'upsert', async (container, item, { etag } = {}) => { race(); return write(container, item, etag); });
  t.mock.method(cosmos, 'replace', async (container, _id, _pk, item, etag) => { race(); return write(container, item, etag); });
  t.mock.method(cosmos, 'query', async (container, spec, options) => ({ items: store.query(container, spec, options) }));
  t.mock.method(cosmos, 'patch', async (container, id, pk, operations, condition) => {
    race();
    assert.ok(condition === undefined || condition === LIVE_ONLY, `unjudged patch condition ${condition}`);
    if (condition && store.rows.get(key(container, id, pk)).isDeleted === true) throw precondition();
    return patch(container, id, pk, operations);
  });
  t.mock.method(cosmos, 'bulkVerified', async (container, operations) => {
    for (const op of operations) patch(container, op.id, op.partitionKey, op.resourceBody.operations);
    return { succeeded: operations.length, failed: 0, statusCounts: {}, requestCharge: 0 };
  });
  store.doc = () => structuredClone(store.rows.get(key('documents', ROW_ID, '1234')));
  return store;
}

/** A concurrent delete: flags the stored row and moves its etag, as a landed write does. */
const flagDeletedUnder = store => () => {
  const row = store.rows.get(`documents|${ROW_ID}|1234`);
  Object.assign(row, { isDeleted: true, _etag: 'e-deleted' });
};

const call = async (handler, req) => {
  const res = mockRes();
  await documentController[handler]({ params: { id: ROW_ID }, query: { project: '1234' }, ...req }, res);
  return res;
};

const level = (user, body) => call('setLevel', { user, body });
const lastIndexEntry = () => aiSearch.writeAcls.mock.calls.flatMap(c => c.arguments[1]).filter(row => row.id === ROW_ID).at(-1);
const chunkReads = () => chunks.setAclForDocument.mock.calls.map(c => c.arguments[2]);

function quiet(tt) {
  useEnv(tt, ENV);
  eagle.clearToken();
  for (const name of ['info', 'warn', 'error']) tt.mock.method(logger, name, () => {});
  tt.mock.method(aiSearch, 'writeAcls', async (_index, rows) => rows.length);
  tt.mock.method(chunks, 'setAclForDocument', async () => ({ succeeded: 0, failed: 0 }));
}

test('DEMI-owned document writes and deletes', async (t) => {
  t.beforeEach(quiet);

  await t.test('a staff edit of a sent row raises its version, so the run PUTs the new name', async (tt) => {
    wireStore(tt, [{ container: 'documents', ...demiRow() }]);
    const queued = wireQueue(tt);
    const calls = wireEagle(tt, { [PUT]: { body: { read: PUBLIC_ACL } } });

    const res = await call('updateDocument', { user: STAFF, body: { displayName: 'Final plan' } });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(queued.length, 1);

    const result = await syncOut.run(queued[0].body);
    assert.deepStrictEqual(result, { status: 'sent', eagleId: EAGLE_ID });
    assert.deepStrictEqual(keys(calls), [PUT]);
    assert.strictEqual(calls[0].body.displayName, 'Final plan');
  });

  await t.test('a staff narrow to level 2 reaches Eagle as an unpublish', async (tt) => {
    wireStore(tt, [{ container: 'documents', ...demiRow() }]);
    const queued = wireQueue(tt);
    const calls = wireEagle(tt, { [PUT]: { body: { read: PUBLIC_ACL } }, [UNPUBLISH]: {} });

    const res = await level(STAFF, { level: 2, reason: 'withdrawn by the proponent' });
    assert.strictEqual(res.statusCode, 200);

    await syncOut.run(queued[0].body);
    assert.deepStrictEqual(keys(calls), [PUT, UNPUBLISH]);
  });

  await t.test('a level move of a flagged row answers 404 and writes nothing', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...demiRow({ isDeleted: true, read: ['staff'] }) }]);
    const queued = wireQueue(tt);

    const res = await level(STAFF, { level: 4, confirm: true, reason: 'release' });
    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(store.writes, 0);
    assert.strictEqual(queued.length, 0);
  });

  await t.test('a delete landing between the read and the level patch answers 404 and queues nothing', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...demiRow() }]);
    const queued = wireQueue(tt);
    store.race = flagDeletedUnder(store);

    const res = await level(STAFF, { level: 2, reason: 'withdrawn' });
    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(store.writes, 0);
    assert.strictEqual(queued.length, 0);
  });

  await t.test('a delete landing between the read and the edit answers 404 and queues nothing', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...demiRow() }]);
    const queued = wireQueue(tt);
    store.race = flagDeletedUnder(store);

    const res = await call('updateDocument', { user: STAFF, body: { displayName: 'Final plan' } });
    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(store.writes, 0);
    assert.strictEqual(queued.length, 0);
  });

  await t.test('a delete flags the row at level 2 and keeps it, its chunks and its file', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...demiRow() }]);
    const queued = wireQueue(tt);
    const removeChunks = tt.mock.method(chunks, 'removeForDocument', async () => ({ succeeded: 0, failed: 0 }));
    const deleteById = tt.mock.method(documents, 'deleteById', async () => true);

    const res = await call('deleteDocument', { user: STAFF });
    assert.strictEqual(res.statusCode, 200);
    const stored = store.doc();
    assert.strictEqual(stored.isDeleted, true);
    assert.strictEqual(levelOfRead(stored.read), 2);
    assert.strictEqual(stored.deletedBy, 'staff.user');
    assert.strictEqual(stored.syncVersion, 1);
    assert.strictEqual(removeChunks.mock.callCount(), 0);
    assert.strictEqual(deleteById.mock.callCount(), 0);
    assert.strictEqual(aiSearch.writeAcls.mock.calls[0].arguments[1][0].isDeleted, true);
    assert.strictEqual(queued.length, 1);

    assert.strictEqual((await call('getDocument', { user: STAFF })).statusCode, 404);
    assert.strictEqual((await call('deleteDocument', { user: STAFF })).statusCode, 404, 'a repeat finds nothing to delete');
  });

  await t.test('a purge needs sysadmin: staff get 403 and nothing is written', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...demiRow() }]);
    const deleteById = tt.mock.method(documents, 'deleteById', async () => true);

    const res = await call('deleteDocument', { user: STAFF, query: { project: '1234', purge: 'true' } });
    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(store.writes, 0);
    assert.strictEqual(deleteById.mock.callCount(), 0);
  });

  await t.test('a sysadmin delete without purge only flags', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...demiRow() }]);
    wireQueue(tt);
    const deleteById = tt.mock.method(documents, 'deleteById', async () => true);

    assert.strictEqual((await call('deleteDocument', { user: SYSADMIN })).statusCode, 200);
    assert.strictEqual(store.doc().isDeleted, true);
    assert.strictEqual(deleteById.mock.callCount(), 0);
  });
});

test('a staff write takes an Eagle row over', async (t) => {
  t.beforeEach(quiet);

  await t.test('an edit with sync-out off still takes it over, so the pending hook lists it', async (tt) => {
    useEnv(tt, { SYNC_OUT_EAGLE_ENABLED: 'false' });
    const store = wireStore(tt, [{ container: 'documents', ...eagleRow() }]);
    const queued = wireQueue(tt);

    assert.strictEqual((await call('updateDocument', { user: STAFF, body: { displayName: 'Renamed' } })).statusCode, 200);
    assert.strictEqual(store.doc().sourceSystem, 'demi');
    assert.strictEqual(store.doc().syncVersion, 1);
    assert.strictEqual(queued.length, 0);
    assert.strictEqual(logger.info.mock.calls.filter(c => /taken over from Eagle/.test(c.arguments[0])).length, 1);

    store.query = (_container, spec) => [store.doc()].filter(row => evaluate(/ WHERE (.+)$/s.exec(spec.query)[1], row, {}));
    assert.deepStrictEqual((await documents.listSyncPending()).map(row => row.id), [ROW_ID]);
  });

  await t.test('an edit with sync-out on takes it over and queues it once', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...eagleRow() }]);
    const queued = wireQueue(tt);

    assert.strictEqual((await call('updateDocument', { user: STAFF, body: { displayName: 'Renamed' } })).statusCode, 200);
    assert.strictEqual(store.doc().sourceSystem, 'demi');
    assert.strictEqual(store.doc().syncVersion, 1);
    assert.strictEqual(queued.length, 1);
  });

  await t.test('an edit of a row released at level 3 takes it over and drops the release mark', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...eagleRow({ levelThreeReleasedAt: HELD_AT }) }]);
    wireQueue(tt);

    assert.strictEqual((await call('updateDocument', { user: STAFF, body: { displayName: 'Renamed' } })).statusCode, 200);
    assert.strictEqual(store.doc().sourceSystem, 'demi');
    assert.strictEqual(store.doc().levelThreeReleasedAt, null);
  });

  await t.test('an edit carrying levelHeldReason is refused and leaves the stored reason', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...demiRow({ levelHeldAt: HELD_AT, levelHeldReason: INCIDENT }) }]);

    const res = await call('updateDocument', { user: SYSADMIN, body: { levelHeldReason: 'cleared' } });
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(store.doc().levelHeldReason, INCIDENT);
  });

  await t.test('a delete takes it over, flags it at staff and queues it; a new hold drops the old reason', async (tt) => {
    const held = { read: readForLevel(3), ownRead: readForLevel(3), levelHeldAt: HELD_AT, levelHeldReason: INCIDENT };
    const store = wireStore(tt, [{ container: 'documents', ...eagleRow(held) }]);
    const queued = wireQueue(tt);

    const res = await call('deleteDocument', { user: STAFF });
    assert.strictEqual(res.statusCode, 200);
    const stored = store.doc();
    assert.strictEqual(stored.isDeleted, true);
    assert.deepStrictEqual(stored.read, ['staff']);
    assert.strictEqual(stored.sourceSystem, 'demi');
    assert.strictEqual(stored.syncVersion, 1);
    assert.notStrictEqual(stored.levelHeldAt, HELD_AT);
    assert.strictEqual(stored.levelHeldReason, null);
    assert.strictEqual(queued.length, 1);
  });
});

test('a staff level move of a document', async (t) => {
  t.beforeEach((tt) => { quiet(tt); wireQueue(tt); auditRows = []; });

  await t.test('a reject of a pending attachment sets Rejected and keeps a read with no ladder token as stored', async (tt) => {
    const store = wireStore(tt, [
      { container: 'documents', ...eagleRow({ read: ['sysadmin'], ownRead: ['sysadmin'] }) }, project(PUBLIC_ACL)
    ]);

    assert.strictEqual((await level(SYSADMIN, { level: 2, reason: 'Comment attachment rejected' })).statusCode, 200);
    const stored = store.doc();
    assert.strictEqual(stored.eaoStatus, 'Rejected');
    assert.deepStrictEqual(stored.read, ['sysadmin']);
    assert.deepStrictEqual(stored.ownRead, ['sysadmin']);
  });

  await t.test('an eagle-admin unpublish keeps a read with no ladder token as stored', async (tt) => {
    const store = wireStore(tt, [
      { container: 'documents', ...eagleRow({ read: ['sysadmin'], ownRead: ['sysadmin'], isPublished: false }) }, project(PUBLIC_ACL)
    ]);

    assert.strictEqual((await level(SYSADMIN, { level: 2, reason: UNPUBLISHED })).statusCode, 200);
    const stored = store.doc();
    assert.strictEqual(stored.eaoStatus, 'Rejected');
    assert.deepStrictEqual(stored.read, ['sysadmin']);
    assert.deepStrictEqual(stored.ownRead, ['sysadmin']);
    assert.strictEqual(stored.sourceSystem, 'demi');
    assert.strictEqual(stored.syncVersion, 1);
    assert.deepStrictEqual(lastIndexEntry().read, ['sysadmin']);
    assert.deepStrictEqual(chunkReads(), [['sysadmin']]);
    assert.strictEqual(auditRows.length, 1);
    assert.deepStrictEqual([auditRows[0].Action, auditRows[0].Detail.from, auditRows[0].Detail.to], ['record.narrow', 1, 1]);
  });

  await t.test('a sysadmin level-2 move with its own reason widens a read with no ladder token', async (tt) => {
    const store = wireStore(tt, [
      { container: 'documents', ...demiRow({ read: ['sysadmin'], ownRead: ['sysadmin'], isPublished: false }) }, project(PUBLIC_ACL)
    ]);

    assert.strictEqual((await level(SYSADMIN, { level: 2, reason: INCIDENT })).statusCode, 200);
    assert.deepStrictEqual(store.doc().read, ['staff']);
    assert.deepStrictEqual([auditRows[0].Action, auditRows[0].Detail.from, auditRows[0].Detail.to], ['record.widen', 1, 2]);
  });

  await t.test('a publish sets Published', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...eagleRow({ read: ['staff'], ownRead: ['staff'] }) }, project(PUBLIC_ACL)]);

    assert.strictEqual((await level(STAFF, { level: 4, confirm: true, reason: 'release' })).statusCode, 200);
    assert.strictEqual(store.doc().eaoStatus, 'Published');
  });

  await t.test('a publish under a staff project is capped there until the project opens', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...eagleRow({ read: ['staff'], ownRead: ['staff'] }) }, project(['staff'])]);

    assert.strictEqual((await level(STAFF, { level: 4, confirm: true, reason: 'release' })).statusCode, 200);
    assert.deepStrictEqual(store.doc().ownRead, readForLevel(4));
    assert.deepStrictEqual(store.doc().read, ['staff']);
    assert.deepStrictEqual([lastIndexEntry().read, lastIndexEntry().isPublished], [['staff'], false]);
    assert.deepStrictEqual(chunkReads(), [['staff']]);

    store.rows.set('projects|1234|1234', { ...project(PUBLIC_ACL), _etag: 'e-open' });
    store.query = (container, spec, options) => (container === 'documents' && options?.partitionKey === '1234' && /c\.ownRead/.test(spec.query)
      ? [store.doc()] : []);
    await cascadeProjectVisibility('1234', { read: PUBLIC_ACL, isPublished: true }, undefined, { updates: false });
    assert.deepStrictEqual(store.doc().read, readForLevel(4));
    assert.strictEqual(lastIndexEntry().isPublished, true);
    assert.deepStrictEqual(chunkReads(), [['staff']], 'the cascade leaves the chunks to the re-stamp queue');
  });

  await t.test('a publish under a project the caller cannot read is capped, not refused', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...eagleRow({ read: ['staff'], ownRead: ['staff'] }) }, project(['sysadmin'])]);

    assert.strictEqual((await level(STAFF, { level: 4, confirm: true, reason: 'release' })).statusCode, 200);
    assert.deepStrictEqual(store.doc().ownRead, readForLevel(4));
    assert.deepStrictEqual(store.doc().read, ['sysadmin']);
  });

  await t.test('a publish under a staff-only notification is not capped', async (tt) => {
    const row = demiRow({ projectId: 'n1', read: ['staff'], ownRead: ['staff'], isPublished: false });
    const store = wireStore(tt, [{ container: 'documents', ...row }, { container: 'notifications', id: 'n1', read: ['staff'] }]);

    const res = await call('setLevel', { user: STAFF, query: { project: 'n1' }, body: { level: 4, confirm: true, reason: 'release' } });
    assert.strictEqual(res.statusCode, 200);
    const stored = store.rows.get(`documents|${ROW_ID}|n1`);
    assert.deepStrictEqual([stored.read, stored.ownRead, stored.isPublished], [readForLevel(4), readForLevel(4), true]);
  });

  await t.test('a capped row published again stays capped and keeps its hold', async (tt) => {
    const capped = { read: ['staff'], ownRead: readForLevel(4), isPublished: false, levelHeldAt: HELD_AT };
    const store = wireStore(tt, [{ container: 'documents', ...demiRow(capped) }, project(['staff'])]);

    assert.strictEqual((await level(STAFF, { level: 4, confirm: true, reason: 'release' })).statusCode, 200);
    assert.deepStrictEqual(store.doc().read, ['staff']);
    assert.deepStrictEqual(chunkReads(), [['staff']]);
    assert.strictEqual(store.doc().levelHeldAt, HELD_AT);
  });

  await t.test('a capped row narrowed to staff is held', async (tt) => {
    const capped = { read: ['staff'], ownRead: readForLevel(4), isPublished: false };
    const store = wireStore(tt, [{ container: 'documents', ...demiRow(capped) }, project(['staff'])]);

    assert.strictEqual((await level(STAFF, { level: 2, reason: UNPUBLISHED })).statusCode, 200);
    assert.ok(store.doc().levelHeldAt);
  });

  await t.test('a same-level retry after a chunk failure patches the chunks again', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...demiRow({ read: ['staff'], ownRead: ['staff'] }) }, project(PUBLIC_ACL)]);
    let failed = 0;
    tt.mock.method(chunks, 'setAclForDocument', async () => ({ succeeded: 0, failed: failed++ === 0 ? 1 : 0 }));

    assert.strictEqual((await level(STAFF, { level: 2, reason: 'withdrawn' })).statusCode, 500);
    assert.deepStrictEqual(store.doc().read, ['staff']);
    assert.strictEqual((await level(STAFF, { level: 2, reason: 'withdrawn' })).statusCode, 200);
    assert.deepStrictEqual(chunkReads(), [['staff'], ['staff']]);
  });

  await t.test('an eagle-admin unpublish stores its reason, and a publish clears hold and reason', async (tt) => {
    const store = wireStore(tt, [{ container: 'documents', ...demiRow() }, project(PUBLIC_ACL)]);

    assert.strictEqual((await level(STAFF, { level: 2, reason: UNPUBLISHED })).statusCode, 200);
    assert.strictEqual(store.doc().levelHeldReason, UNPUBLISHED);
    assert.strictEqual((await level(STAFF, { level: 4, confirm: true, reason: 'release' })).statusCode, 200);
    assert.deepStrictEqual([store.doc().levelHeldAt, store.doc().levelHeldReason], [null, null]);
  });

  await t.test('an incident reason at the same level replaces an eagle-admin reason and keeps the hold', async (tt) => {
    const held = { read: ['staff'], ownRead: ['staff'], isPublished: false, levelHeldAt: HELD_AT, levelHeldReason: UNPUBLISHED };
    const store = wireStore(tt, [{ container: 'documents', ...demiRow(held) }, project(PUBLIC_ACL)]);

    assert.strictEqual((await level(SYSADMIN, { level: 2, reason: INCIDENT })).statusCode, 200);
    assert.deepStrictEqual([store.doc().levelHeldReason, store.doc().levelHeldAt], [INCIDENT, HELD_AT]);
  });

  await t.test('an eagle-admin unpublish of a row held for an incident keeps the incident reason', async (tt) => {
    const held = { read: readForLevel(3), ownRead: readForLevel(3), isPublished: false, levelHeldAt: HELD_AT, levelHeldReason: INCIDENT };
    const store = wireStore(tt, [{ container: 'documents', ...demiRow(held) }, project(PUBLIC_ACL)]);

    assert.strictEqual((await level(STAFF, { level: 2, reason: UNPUBLISHED })).statusCode, 200);
    assert.strictEqual(store.doc().levelHeldReason, INCIDENT);
  });
});
