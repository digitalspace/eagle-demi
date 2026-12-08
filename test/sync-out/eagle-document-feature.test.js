'use strict';

// Which eagle-api calls a document send makes for DEMI's level, feature state and delete flag, against the record
// eagle-api's PUT answers. It moves `isFeatured` only through /feature, 403 at its per-project limit, and /unfeature.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { logger } = require('../../src/utils/logger');
const syncOut = require('../../src/sync-out');
const eagle = require('../../src/sync-out/eagle');
const consumer = require('../../src/sync-out/eagle-document');
const { DOCUMENT } = require('../../src/sync-out/kinds');
const { mirrorStore } = require('../helpers/mirror-store');
const { API, useEnv, wireQueue, wireEagle, wireNrs, keys } = require('../helpers/sync-out-eagle');

const EAGLE_ID = '5cf00c03a266b7e1877504dd';
const PARENT_EAGLE_ID = '5cf00c03a266b7e1877504db';
const ROW_ID = '7d1e2f40-0000-4000-8000-0000000000f1';
const PUBLIC_ACL = ['public', 'staff', 'sysadmin'];
const STAFF_ACL = ['staff', 'sysadmin'];

const ENV = {
  SYNC_OUT_EAGLE_ENABLED: 'true',
  SYNC_OUT_EAGLE_DOCUMENT_ENABLED: 'true',
  SYNC_OUT_EAGLE_NATIVE_ENABLED: 'true',
  EAGLE_PROTECTED_API_BASE: API,
  EAGLE_KC_CLIENT_ID: 'demi-sync-out',
  EAGLE_KC_CLIENT_SECRET: 'not-a-real-value'
};

const at = (path, id = EAGLE_ID) => `/document/${id}${path}`;
const PUT = `PUT ${at('')}`;
const FEATURE = `PUT ${at('/feature')}`;
const UNFEATURE = `PUT ${at('/unfeature')}`;
const PUBLISH = `PUT ${at('/publish')}`;
const UNPUBLISH = `PUT ${at('/unpublish')}`;
const POST = 'POST /document/stored';

const STAFF_ONLY = { read: STAFF_ACL, isPublished: false };
/** eagle-api's answer to a write: the record it saved. */
const saved = fields => ({ body: { _id: EAGLE_ID, read: PUBLIC_ACL, isFeatured: false, ...fields } });

/** eagle-api stores a new record staff-only and unfeatured, under the `_id` it was sent. */
const accept = body => saved({ _id: body._id, read: STAFF_ACL });

/** A DEMI row Eagle holds under EAGLE_ID, with Eagle's echo at `echo` when given. */
const sentRow = ({ echo, ...overrides } = {}) => ({
  id: ROW_ID,
  projectId: '1234',
  sourceSystem: 'demi',
  eagleId: EAGLE_ID,
  syncVersion: 2,
  displayName: 'Draft plan',
  s3Key: 'docs/draft-plan.pdf',
  read: PUBLIC_ACL,
  isPublished: true,
  ...(echo ? { sources: { eagle: { _id: EAGLE_ID, ...echo } } } : {}),
  ...overrides
});

/** A DEMI row Eagle does not hold yet. */
const newRow = (overrides = {}) => ({
  id: ROW_ID, projectId: '1234', sourceSystem: 'demi', displayName: 'Report', s3Key: 'p/abc.pdf',
  read: STAFF_ACL, isPublished: false, ...overrides
});

function wireRow(t, row) {
  const store = mirrorStore(t, [
    { container: 'projects', id: '1234', eagleId: PARENT_EAGLE_ID },
    { container: 'documents', ...row }
  ]);
  return () => store.rows('documents').find(r => r.id === ROW_ID);
}

const run = ({ attempt = 1, maxAttempts } = {}) =>
  syncOut.run({ kind: DOCUMENT, consumer: 'eagle', id: ROW_ID, projectId: '1234', attempt }, { maxAttempts });

test('document level, feature state and delete flag in Eagle', async (t) => {
  t.beforeEach((tt) => {
    useEnv(tt, ENV);
    eagle.clearToken();
    for (const level of ['info', 'warn', 'error']) tt.mock.method(logger, level, () => {});
    wireQueue(tt);
    wireNrs(tt).nrs.set('p/abc.pdf', Buffer.from('%PDF-1.7 report'));
  });

  await t.test('a staff-only row Eagle answers as public is unpublished, though the stored copy says staff-only', async (tt) => {
    wireRow(tt, sentRow({ ...STAFF_ONLY, echo: { read: STAFF_ACL } }));
    const calls = wireEagle(tt, { [PUT]: saved({ read: PUBLIC_ACL }), [UNPUBLISH]: {} });

    assert.strictEqual((await run()).status, 'sent');

    assert.deepStrictEqual(keys(calls), [PUT, UNPUBLISH]);
  });

  await t.test('an answer with no level is retried, with no level call and no version recorded as sent', async (tt) => {
    const rowOf = wireRow(tt, sentRow({ ...STAFF_ONLY, echo: { read: PUBLIC_ACL }, syncOut: { eagle: { sentVersion: 1 } } }));
    const calls = wireEagle(tt, { [PUT]: saved({ read: undefined }), [UNPUBLISH]: {} });

    assert.deepStrictEqual(await run({ maxAttempts: 3 }), { retryQueued: 2 });

    assert.deepStrictEqual(keys(calls), [PUT]);
    assert.strictEqual(rowOf().syncOut.eagle.sentVersion, 1);
    assert.match(logger.error.mock.calls[0].arguments[0], new RegExp(`no read list for document ${EAGLE_ID}`));
  });

  await t.test('an unpublish that fails after the PUT is made by the retry, though the stored copy says staff-only', async (tt) => {
    const rowOf = wireRow(tt, sentRow({ ...STAFF_ONLY, echo: { read: STAFF_ACL } }));
    const calls = wireEagle(tt, { [PUT]: saved({ read: PUBLIC_ACL }), [UNPUBLISH]: [{ status: 500 }, {}] });

    assert.deepStrictEqual(await run({ maxAttempts: 3 }), { retryQueued: 2 });
    assert.strictEqual(rowOf().syncOut.eagle.sentVersion, undefined);

    assert.strictEqual((await run({ attempt: 2, maxAttempts: 3 })).status, 'sent');
    assert.deepStrictEqual(keys(calls), [PUT, UNPUBLISH, PUT, UNPUBLISH]);
  });

  await t.test('a featured row Eagle holds unfeatured is featured, though the stored copy says featured', async (tt) => {
    wireRow(tt, sentRow({ isFeatured: true, echo: { read: PUBLIC_ACL, isFeatured: true } }));
    const calls = wireEagle(tt, { [PUT]: saved({ isFeatured: false }), [FEATURE]: {} });

    await run();

    assert.deepStrictEqual(keys(calls), [PUT, FEATURE]);
  });

  await t.test('an unfeatured row Eagle holds featured is unfeatured, though the stored copy says unfeatured', async (tt) => {
    wireRow(tt, sentRow({ isFeatured: false, echo: { read: PUBLIC_ACL, isFeatured: false } }));
    const calls = wireEagle(tt, { [PUT]: saved({ isFeatured: true }), [UNFEATURE]: {} });

    await run();

    assert.deepStrictEqual(keys(calls), [PUT, UNFEATURE]);
  });

  await t.test('a feature Eagle already holds is not set again, though the stored copy and the last send lack it', async (tt) => {
    const rowOf = wireRow(tt, sentRow({
      isFeatured: true, echo: { read: PUBLIC_ACL, isFeatured: false }, syncOut: { eagle: { sentVersion: 1, published: true } }
    }));
    const calls = wireEagle(tt, { [PUT]: saved({ isFeatured: true }), [FEATURE]: {} });

    await run();

    assert.deepStrictEqual(keys(calls), [PUT], 'no feature, which eagle-api would refuse with 403 at its limit');
    assert.strictEqual(rowOf().syncOut.eagle.featured, true, 'the state sent is recorded');
  });

  await t.test('Eagle\'s 403 at its featured limit fails the send and logs the limit', async (tt) => {
    const rowOf = wireRow(tt, sentRow({ isFeatured: true }));
    wireEagle(tt, { [PUT]: saved(), [FEATURE]: { status: 403, body: { status: 403, message: 'Feature document limit reached', limit: 5 } } });

    const result = await run();

    assert.match(result.failed, /feature: HTTP 403/);
    assert.strictEqual(rowOf().syncOut.eagle.status, 'failed');
    const lines = logger.error.mock.calls.filter(c => String(c.arguments[0]).includes('limit of 5 featured documents'));
    assert.strictEqual(lines.length, 1);
  });

  await t.test('a deleted row Eagle has never held is not wanted and not created', async (tt) => {
    const row = newRow({ isDeleted: true });
    wireRow(tt, row);
    const calls = wireEagle(tt, {});

    assert.strictEqual(consumer.wants(row), false);
    await run();

    assert.deepStrictEqual(keys(calls), []);
  });

  await t.test('a featured create is featured in Eagle after the POST', async (tt) => {
    const rowOf = wireRow(tt, newRow({ isFeatured: true }));
    const calls = wireEagle(tt, { [POST]: accept, 'PUT *': {} });

    await run();

    const id = rowOf().eagleId;
    assert.deepStrictEqual(keys(calls), [POST, `PUT ${at('/feature', id)}`]);
  });

  await t.test('a document under a notification is created under the notification\'s Eagle id', async (tt) => {
    const NOTIFICATION_ID = 'n-5f0e4a0c';
    const NOTIFICATION_EAGLE_ID = '5f0e4a0c3f4b1a0021a1b2c3';
    mirrorStore(tt, [
      { container: 'notifications', id: NOTIFICATION_ID, eagleId: NOTIFICATION_EAGLE_ID },
      { container: 'documents', ...newRow({ projectId: NOTIFICATION_ID }) }
    ]);
    const calls = wireEagle(tt, { [POST]: accept });

    await syncOut.run({ kind: DOCUMENT, consumer: 'eagle', id: ROW_ID, projectId: NOTIFICATION_ID, attempt: 1 });

    assert.strictEqual(calls.find(c => c.key === POST)?.body.project, NOTIFICATION_EAGLE_ID);
  });

  await t.test('a deleted row Eagle holds public and featured is unpublished and unfeatured, whatever its own state', async (tt) => {
    wireRow(tt, sentRow({ isDeleted: true, isFeatured: true, read: PUBLIC_ACL }));
    const calls = wireEagle(tt, { [PUT]: saved({ read: PUBLIC_ACL, isFeatured: true }), [UNPUBLISH]: {}, [UNFEATURE]: {} });

    await run();

    assert.deepStrictEqual(keys(calls), [PUT, UNPUBLISH, UNFEATURE], 'never deleted; DEMI\'s featured limit counts no deleted row');
  });

  // A create whose POST landed but whose worker died before the send was recorded: minted id, no sentVersion.
  const unrecordedCreate = { eagle: { mintedId: EAGLE_ID, status: 'creating', claim: 'lapsed', claimedAt: '2000-01-01T00:00:00Z' } };

  await t.test('a deleted row whose create landed unrecorded is unpublished in Eagle, not skipped', async (tt) => {
    const row = sentRow({ isDeleted: true, syncOut: unrecordedCreate });
    wireRow(tt, row);
    const calls = wireEagle(tt, { [PUT]: saved({ read: PUBLIC_ACL }), [UNPUBLISH]: {} });

    assert.strictEqual(consumer.wants(row), true);
    await run();

    assert.deepStrictEqual(keys(calls), [PUT, UNPUBLISH]);
  });

  await t.test('a deleted row whose minted create never reached Eagle is held unsent, not failed', async (tt) => {
    const rowOf = wireRow(tt, sentRow({ isDeleted: true, syncOut: unrecordedCreate }));
    const calls = wireEagle(tt, { [PUT]: { status: 404 } });

    const result = await run();

    assert.strictEqual(result.status, 'held');
    assert.deepStrictEqual(keys(calls), [PUT]);
    assert.strictEqual(rowOf().syncOut.eagle.sentVersion, undefined);
  });

  await t.test('a deleted row whose read still holds public is not published', async (tt) => {
    wireRow(tt, sentRow({ isDeleted: true, read: PUBLIC_ACL }));
    const calls = wireEagle(tt, { [PUT]: saved({ read: STAFF_ACL }), [PUBLISH]: {} });

    await run();

    assert.deepStrictEqual(keys(calls), [PUT]);
  });
});
