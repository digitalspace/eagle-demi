'use strict';

// What a document create does by seal: a sealed row is never created in Eagle.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const documents = require('../../src/repositories/documents');
const minio = require('../../src/storage/minio');
const aiSearch = require('../../src/search/ai-search');
const { logger } = require('../../src/utils/logger');
const syncOut = require('../../src/sync-out');
const eagle = require('../../src/sync-out/eagle');
const { DOCUMENT } = require('../../src/sync-out/kinds');
const sealedController = require('../../src/controllers/nosql/sealed');
const { mirrorStore } = require('../helpers/mirror-store');
const { evaluate } = require('../helpers/updates-store');
const { mockRes, SEALED_AT } = require('../helpers/eagle-mirror-fixtures');
const { API, useEnv, wireQueue, wireEagle, wireNrs, keys } = require('../helpers/sync-out-eagle');

const ROW_ID = '7d1e2f40-0000-4000-8000-0000000000e1';
const PROJECT_ID = '1234';
const EAGLE_ID = '5cf00c03a266b7e1877504dd';
const KEY = 'p/abc.pdf';
const STAFF_ACL = ['staff', 'sysadmin'];
const COMPLIANCE = { sub: 'kc-sub-c', preferred_username: 'ce.officer', realm_access: { roles: ['compliance'] } };
const POST = 'POST /document/stored';

const ENV = {
  SYNC_OUT_EAGLE_ENABLED: 'true',
  SYNC_OUT_EAGLE_DOCUMENT_ENABLED: 'true',
  SYNC_OUT_EAGLE_NATIVE_ENABLED: 'true',
  EAGLE_PROTECTED_API_BASE: API,
  EAGLE_KC_CLIENT_ID: 'demi-sync-out',
  EAGLE_KC_CLIENT_SECRET: 'not-a-real-value'
};

/** One DEMI document Eagle does not hold, beside a project Eagle does. */
function wireRow(t, overrides = {}) {
  return mirrorStore(t, [
    { container: 'projects', id: PROJECT_ID, eagleId: '5cf00c03a266b7e1877504db', read: STAFF_ACL },
    {
      container: 'documents', id: ROW_ID, projectId: PROJECT_ID, sourceSystem: 'demi', displayName: 'Report', s3Key: KEY,
      read: STAFF_ACL, isPublished: false, ...overrides
    }
  ]);
}

const run = (projectId = PROJECT_ID) =>
  syncOut.run({ kind: DOCUMENT, consumer: 'eagle', id: ROW_ID, projectId, attempt: 1 });

/** eagle-api storing the record staff-only under the `_id` it was sent. */
const accept = body => ({ body: { _id: body._id, read: STAFF_ACL } });

function wireWorld(t) {
  useEnv(t, ENV);
  eagle.clearToken();
  for (const level of ['info', 'warn', 'error']) t.mock.method(logger, level, () => {});
  t.mock.method(aiSearch, 'writeAcls', async (_index, rows) => rows.length);
  wireNrs(t).nrs.set(KEY, Buffer.from('%PDF-1.7 report bytes'));
}

test('a sealed document in sync-out', async (t) => {
  t.beforeEach(wireWorld);

  const SEAL = { read: ['compliance'], sealedAt: SEALED_AT };

  /** The ids `listSyncPending` finds in `store`, its SQL evaluated: `mirrorStore` runs no literal clause. */
  async function listedPending(tt, store) {
    const query = tt.mock.method(cosmos, 'query', async (container, spec) => ({
      items: store.rows(container).filter(row => evaluate(/ WHERE (.+)$/s.exec(spec.query)[1], row, {}))
    }));
    const rows = await documents.listSyncPending();
    query.mock.restore();
    return rows.map(row => row.id);
  }

  /** Run the row and assert it was held with nothing called, stored or queued. */
  async function assertHeld(tt, store) {
    const queued = wireQueue(tt);
    wireEagle(tt, {});

    assert.deepStrictEqual(await run(), { status: 'held' });

    assert.strictEqual(globalThis.fetch.mock.callCount(), 0, 'no call to Eagle');
    assert.strictEqual(minio.statObject.mock.callCount(), 0, 'no call to NRS');
    assert.deepStrictEqual(store.writes, [], 'no claim, sentVersion or failure stored');
    assert.deepStrictEqual(queued, [], 'no retry or poison message');
  }

  await t.test('is held with no Eagle copy, then listed pending and created once released', async (tt) => {
    const store = wireRow(tt, SEAL);
    await assertHeld(tt, store);

    const released = mockRes();
    await sealedController.releaseSealed({
      params: { id: ROW_ID }, query: { project: PROJECT_ID }, body: { caseNumber: 'C-1', decision: 'Released' }, user: COMPLIANCE
    }, released);
    assert.strictEqual(released.statusCode, 200);

    assert.deepStrictEqual(await listedPending(tt, store), [ROW_ID]);
    const calls = wireEagle(tt, { [POST]: accept });
    assert.strictEqual((await run()).status, 'sent');
    assert.strictEqual(keys(calls)[0], POST);
  });

  await t.test('is held when deleted too, not skipped', async (tt) => {
    await assertHeld(tt, wireRow(tt, { ...SEAL, isDeleted: true }));
  });

  await t.test('is held when a create under its minted id was never recorded, with a warning naming the row', async (tt) => {
    await assertHeld(tt, wireRow(tt, {
      ...SEAL, isDeleted: true, eagleId: EAGLE_ID, syncOut: { eagle: { mintedId: EAGLE_ID, status: 'failed' } }
    }));

    const warned = logger.warn.mock.calls.map(c => c.arguments[0]);
    assert.strictEqual(warned.length, 1);
    assert.match(warned[0], new RegExp(`sealed document ${ROW_ID} holds Eagle id ${EAGLE_ID}`));
  });

  await t.test('is sent when Eagle holds a confirmed copy, which that send narrows though it was last sent staff-only', async (tt) => {
    wireRow(tt, {
      ...SEAL, eagleId: EAGLE_ID, syncVersion: 2, syncOut: { eagle: { mintedId: EAGLE_ID, sentVersion: 1, published: false } }
    });
    const calls = wireEagle(tt, { 'PUT *': { body: { _id: EAGLE_ID, read: ['public', ...STAFF_ACL] } } });

    assert.strictEqual((await run()).status, 'sent');
    assert.deepStrictEqual(keys(calls), [`PUT /document/${EAGLE_ID}`, `PUT /document/${EAGLE_ID}/unpublish`]);
  });
});
