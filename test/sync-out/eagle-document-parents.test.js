'use strict';

// What a document create does by seal and by parent: a sealed row is never created in Eagle, and only a
// notification's document carries its author and echoes back through the notification's Eagle id.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const documents = require('../../src/repositories/documents');
const notifications = require('../../src/repositories/notifications');
const minio = require('../../src/storage/minio');
const aiSearch = require('../../src/search/ai-search');
const { logger } = require('../../src/utils/logger');
const syncOut = require('../../src/sync-out');
const eagle = require('../../src/sync-out/eagle');
const consumer = require('../../src/sync-out/eagle-document');
const { DOCUMENT, kindOf } = require('../../src/sync-out/kinds');
const documentController = require('../../src/controllers/nosql/document');
const sealedController = require('../../src/controllers/nosql/sealed');
const { mirrorStore } = require('../helpers/mirror-store');
const { evaluate } = require('../helpers/updates-store');
const { mockRes, STAFF, SEALED_AT, NOTIFICATION_EAGLE_ID } = require('../helpers/eagle-mirror-fixtures');
const { API, useEnv, wireQueue, wireEagle, wireNrs, keys } = require('../helpers/sync-out-eagle');

const ROW_ID = '7d1e2f40-0000-4000-8000-0000000000e1';
const PROJECT_ID = '1234';
const NOTIFICATION_ID = '7d1e2f40-0000-4000-8000-0000000000e2';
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

/** One DEMI document Eagle does not hold, beside a project and a DEMI-created notification Eagle does. */
function wireRow(t, overrides = {}) {
  return mirrorStore(t, [
    { container: 'projects', id: PROJECT_ID, eagleId: '5cf00c03a266b7e1877504db', read: STAFF_ACL },
    { container: 'notifications', id: NOTIFICATION_ID, eagleId: NOTIFICATION_EAGLE_ID, sourceSystem: 'demi', read: STAFF_ACL },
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

test('a document create by parent', async (t) => {
  t.beforeEach(wireWorld);

  /** The body POSTed for a row that has an author. */
  async function postedBody(tt, overrides) {
    wireRow(tt, { documentAuthor: 'A. Writer', ...overrides });
    const calls = wireEagle(tt, { [POST]: accept });
    await run(overrides.projectId);
    return calls.find(c => c.key === POST).body;
  }

  await t.test('under a notification POSTs its author', async (tt) => {
    const body = await postedBody(tt, { projectId: NOTIFICATION_ID, documentSource: 'PROJECT-NOTIFICATION' });

    assert.strictEqual(body.project, NOTIFICATION_EAGLE_ID);
    assert.strictEqual(body.documentAuthor, 'A. Writer');
  });

  for (const [name, overrides] of Object.entries({
    'under a project': { projectId: PROJECT_ID, documentSource: 'PROJECT' },
    'attached to a comment under a project': { projectId: PROJECT_ID, documentSource: 'COMMENT' },
    'attached to a comment under a notification': { projectId: NOTIFICATION_ID, documentSource: 'COMMENT' }
  })) {
    await t.test(`${name} POSTs no author`, async (tt) => {
      assert.ok(!Object.hasOwn(await postedBody(tt, overrides), 'documentAuthor'));
    });
  }

  for (const [name, overrides] of Object.entries({
    'attached to a comment under a notification': { projectId: NOTIFICATION_ID, documentSource: 'COMMENT' },
    'under a notification': { projectId: NOTIFICATION_ID, documentSource: 'PROJECT-NOTIFICATION' },
    'that is an Update image under a project': { projectId: PROJECT_ID, documentSource: 'UPDATE' }
  })) {
    await t.test(`${name} POSTs its documentSource`, async (tt) => {
      assert.strictEqual((await postedBody(tt, overrides)).documentSource, overrides.documentSource);
    });
  }

  for (const [name, overrides] of Object.entries({
    'a blank source': { projectId: PROJECT_ID, documentSource: '' },
    'a null source': { projectId: PROJECT_ID, documentSource: null },
    'no source field': { projectId: PROJECT_ID }
  })) {
    await t.test(`with ${name} POSTs no documentSource`, async (tt) => {
      assert.ok(!Object.hasOwn(await postedBody(tt, overrides), 'documentSource'));
    });
  }

  await t.test('under a DEMI-created notification takes its echo on the same row', async (tt) => {
    const store = wireRow(tt, { projectId: NOTIFICATION_ID });
    wireQueue(tt);
    const echo = mockRes();
    const calls = wireEagle(tt, {
      // eagle-api awaits its push to DEMI before it answers the POST.
      [POST]: async (body) => {
        await documentController.upsertFromEagle({
          params: { eagleId: body._id }, query: {}, user: STAFF,
          body: { doc: { ...body, read: STAFF_ACL }, pushedAt: Date.now() }
        }, echo);
        return accept(body);
      }
    });

    assert.strictEqual((await run(NOTIFICATION_ID)).status, 'sent');

    assert.strictEqual(echo.statusCode, 200);
    assert.deepStrictEqual(store.rows('documents').map(row => [row.id, row.sources?.eagle?._id]), [[ROW_ID, calls[0].body._id]]);
  });

  for (const [name, sourceSystem, refusal] of [
    ['DEMI created and has not sent yet', 'demi', /parent notification \S+ of document \S+ not yet in Eagle$/],
    ['Eagle sent with no Eagle id', 'eagle', /names records Eagle cannot hold: notification \S+ has no eagleId$/]
  ]) {
    await t.test(`under a notification ${name} sends nothing`, async (tt) => {
      const store = wireRow(tt, { projectId: NOTIFICATION_ID });
      tt.mock.method(notifications, 'readForWrite', async () => ({ id: NOTIFICATION_ID, sourceSystem, read: STAFF_ACL }));
      const calls = wireEagle(tt, {});

      await assert.rejects(consumer.send(store.rows('documents')[0], {
        update: mutate => syncOut.updateRow(kindOf(DOCUMENT).repo, ROW_ID, NOTIFICATION_ID, mutate)
      }), refusal);

      assert.deepStrictEqual(calls, []);
    });
  }

  await t.test('puts the file in NRS through the copyToNrs option when one is given', async (tt) => {
    const store = wireRow(tt);
    const calls = wireEagle(tt, { [POST]: accept });
    const copied = [];

    await consumer.send(store.rows('documents')[0], {
      update: mutate => syncOut.updateRow(kindOf(DOCUMENT).repo, ROW_ID, PROJECT_ID, mutate),
      copyToNrs: async (key) => { copied.push(key); }
    });

    assert.strictEqual(keys(calls)[0], POST);
    assert.deepStrictEqual(copied, [KEY]);
    assert.strictEqual(minio.statObject.mock.callCount(), 0);
  });
});
