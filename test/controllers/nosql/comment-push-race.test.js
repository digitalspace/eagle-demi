'use strict';

// Eagle and ENGAGE pushes of a comment or period against a project that closes at the same time. Only Cosmos, the
// search index and the sync-out queue are doubled; the pushes and the project's cascade are real.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../../src/db/cosmos-nosql');
const comment = require('../../../src/domain/comments');
const commentController = require('../../../src/controllers/nosql/comment');
const periodController = require('../../../src/controllers/nosql/comment-period');
const { upsertFromEngage } = require('../../../src/controllers/nosql/engage-comment-period');
const { PROJECT_EAGLE_ID, PERIOD_EAGLE_ID, COMMENT_EAGLE_ID } = require('../../helpers/eagle-mirror-fixtures');
const { ctxFor } = require('../../helpers/domain-ctx');
const { mockRes } = require('../../helpers/mock-res');
const {
  writeRaceStore, projectRow, periodRow, commentRow, PUBLIC, STAFF_ONLY, OWN_PUBLIC
} = require('../../helpers/engagement-race-store');

const PUSHED_AT = 1765000000000;
const OLD_PERIOD = '5b8bcf0d0f5e9c0019a7a1ff';
const STAFF = ctxFor(['sysadmin']);

const access = row => [row.read, row.isPublished];
const CLOSED = [[...STAFF_ONLY], false];
const fromEagle = (id) => ({ id, eagleId: id, sourceSystem: 'eagle', sources: { eagle: { read: OWN_PUBLIC } } });

const project = () => projectRow(PUBLIC, { eagleId: PROJECT_EAGLE_ID });
const eaglePeriod = (read, over = {}) => periodRow(read, { ...fromEagle(PERIOD_EAGLE_ID), ...over });
const eagleComment = (read, over = {}) =>
  commentRow(read, { ...fromEagle(COMMENT_EAGLE_ID), periodId: PERIOD_EAGLE_ID, ...over });

async function push(upsert, params, body) {
  const res = mockRes();
  await upsert({ params, body, headers: {} }, res);
  return res;
}

const pushComment = () => push(commentController.upsertFromEagle, { eagleId: COMMENT_EAGLE_ID }, {
  pushedAt: PUSHED_AT,
  doc: { _id: COMMENT_EAGLE_ID, period: PERIOD_EAGLE_ID, eaoStatus: 'Published', read: OWN_PUBLIC }
});
const pushPeriod = () => push(periodController.upsertFromEagle, { eagleId: PERIOD_EAGLE_ID }, {
  pushedAt: PUSHED_AT, doc: { _id: PERIOD_EAGLE_ID, project: PROJECT_EAGLE_ID, read: OWN_PUBLIC }
});
const pushEngagement = (over = {}) => push(upsertFromEngage, { engagementId: '42' }, {
  pushedAt: new Date(PUSHED_AT).toISOString(),
  engagement: {
    id: 42, projectId: PROJECT_EAGLE_ID, trackingId: null, isPublished: true, isDeleted: false,
    start: '2026-10-01 07:00:00', end: '2026-10-31 06:59:00', metURL: 'https://engage.gov.bc.ca/example', ...over
  }
});
const engagePeriod = (read, over = {}) => periodRow(read, {
  id: 'engage-42', sourceSystem: 'engage', engagementId: '42', sources: { engage: { read: OWN_PUBLIC } }, ...over
});

/** The project closes just before the push's `call` on `container`, and the close has landed when this returns. */
async function pushWhileClosing(store, send, call, container) {
  store.before(call, container, () => store.setProject(STAFF_ONLY));
  const res = await send();
  assert.deepStrictEqual(access(store.row('projects', '207')), CLOSED, 'the close landed');
  return res;
}

// `readItem` is the push's first look at the stored row, so the close is over before it; `replace` is its write.
const ORDERS = [['before the stored row is read', 'readItem'], ['between that read and the write', 'replace']];

test('an Eagle push of a published comment while its project closes', async (t) => {
  for (const [order, call] of ORDERS) {
    await t.test(`the close finishes ${order}: the comment ends staff-only`, async (t) => {
      const store = writeRaceStore(t, [project(), eaglePeriod(PUBLIC), eagleComment(PUBLIC)]);

      const res = await pushWhileClosing(store, pushComment, call, 'comments');

      assert.strictEqual(res.statusCode, 200);
      const row = store.row('comments', COMMENT_EAGLE_ID);
      assert.strictEqual(row.eaglePushedAt, PUSHED_AT);
      assert.deepStrictEqual(access(row), CLOSED);
      assert.deepStrictEqual(row.sources.eagle.read, OWN_PUBLIC);
    });
  }

  for (const [name, call, stored] of [
    ['a first push', 'create', []],
    ['a push that moves it here from another period', 'upsert', [eagleComment(PUBLIC, { periodId: OLD_PERIOD })]]
  ]) {
    await t.test(`${name}: the comment ends staff-only and keeps its push time`, async (t) => {
      const store = writeRaceStore(t, [project(), eaglePeriod(PUBLIC), ...stored]);

      const res = await pushWhileClosing(store, pushComment, call, 'comments');

      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(store.rows('comments').length, 1);
      const row = store.row('comments', COMMENT_EAGLE_ID);
      assert.deepStrictEqual([row.periodId, row.eaglePushedAt], [PERIOD_EAGLE_ID, PUSHED_AT]);
      assert.deepStrictEqual(access(row), CLOSED);
      assert.deepStrictEqual(row.sources.eagle.read, OWN_PUBLIC);
      assert.deepStrictEqual(store.warned.filter(([message]) => message.includes('new public row')).map(([, fields]) => fields),
        [{ container: 'comments', id: COMMENT_EAGLE_ID, parentId: PERIOD_EAGLE_ID }]);
    });
  }

  await t.test('a newer push that lands before the second write is kept', async (t) => {
    const store = writeRaceStore(t, [project(), eaglePeriod(PUBLIC)]);
    store.before('replace', 'comments', () => cosmos.upsert('comments',
      { ...store.row('comments', COMMENT_EAGLE_ID), eaoStatus: 'Deferred', eaglePushedAt: PUSHED_AT + 1 }));

    await pushWhileClosing(store, pushComment, 'create', 'comments');

    const row = store.row('comments', COMMENT_EAGLE_ID);
    assert.deepStrictEqual([row.eaoStatus, row.eaglePushedAt], ['Deferred', PUSHED_AT + 1]);
  });

  await t.test('staff take the new comment over before the second write: it closes and keeps their edit', async (t) => {
    const store = writeRaceStore(t, [project(), eaglePeriod(PUBLIC)]);
    store.before('replace', 'comments', () => comment.update(STAFF, COMMENT_EAGLE_ID, { proponentStatus: 'Seen' }));

    await pushWhileClosing(store, pushComment, 'create', 'comments');

    const row = store.row('comments', COMMENT_EAGLE_ID);
    assert.deepStrictEqual([row.sourceSystem, row.proponentStatus], ['demi', 'Seen']);
    assert.deepStrictEqual(access(row), CLOSED);
    assert.deepStrictEqual(row.sources.demi.read, OWN_PUBLIC);
  });

  await t.test('a second write that loses every try answers 500', async (t) => {
    const store = writeRaceStore(t, [project(), eaglePeriod(PUBLIC)]);
    const touch = () => cosmos.upsert('comments', { ...store.row('comments', COMMENT_EAGLE_ID) });
    for (let lost = 0; lost < 3; lost++) store.before('replace', 'comments', touch);

    const res = await pushWhileClosing(store, pushComment, 'create', 'comments');

    assert.strictEqual(res.statusCode, 500);
  });
});

test('an Eagle push of a published period while its project closes', async (t) => {
  for (const [order, call] of ORDERS) {
    await t.test(`the close finishes ${order}: the period and its comments end staff-only`, async (t) => {
      const store = writeRaceStore(t, [project(), eaglePeriod(PUBLIC), eagleComment(PUBLIC)]);

      const res = await pushWhileClosing(store, pushPeriod, call, 'commentPeriods');

      assert.strictEqual(res.statusCode, 200);
      const row = store.row('commentPeriods', PERIOD_EAGLE_ID);
      assert.strictEqual(row.eaglePushedAt, PUSHED_AT);
      assert.deepStrictEqual(access(row), CLOSED);
      assert.deepStrictEqual(access(store.row('comments', COMMENT_EAGLE_ID)), CLOSED);
    });
  }

  for (const [name, call, stored] of [
    ['a first push', 'create', []],
    ['a push that moves it here from another project', 'upsert', [eaglePeriod(PUBLIC, { projectId: '100' })]]
  ]) {
    await t.test(`${name}: the period and its comments end staff-only, and it keeps its push time`, async (t) => {
      const store = writeRaceStore(t, [project(), ...stored, eagleComment(PUBLIC)]);

      const res = await pushWhileClosing(store, pushPeriod, call, 'commentPeriods');

      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(store.rows('commentPeriods').length, 1);
      const row = store.row('commentPeriods', PERIOD_EAGLE_ID);
      assert.deepStrictEqual([row.projectId, row.eaglePushedAt], ['207', PUSHED_AT]);
      assert.deepStrictEqual(access(row), CLOSED);
      assert.deepStrictEqual(access(store.row('comments', COMMENT_EAGLE_ID)), CLOSED);
    });
  }
});

test('an Eagle push whose parent goes while it runs ends staff-only', async (t) => {
  await t.test('a comment whose period is deleted', async (t) => {
    const store = writeRaceStore(t, [project(), eaglePeriod(PUBLIC), eagleComment(PUBLIC)]);
    store.before('readItem', 'comments', () => cosmos.remove('commentPeriods', PERIOD_EAGLE_ID, '207'));

    await pushComment();

    const row = store.row('comments', COMMENT_EAGLE_ID);
    assert.strictEqual(row.eaglePushedAt, PUSHED_AT);
    assert.deepStrictEqual(access(row), CLOSED);
  });

  await t.test('a period whose project ref now names a notification', async (t) => {
    const store = writeRaceStore(t, [project(), eaglePeriod(PUBLIC)]);
    store.before('readItem', 'commentPeriods', () => cosmos.create('notifications', { id: PROJECT_EAGLE_ID, read: PUBLIC }));

    await pushPeriod();

    const row = store.row('commentPeriods', PERIOD_EAGLE_ID);
    assert.deepStrictEqual([row.projectId, row.eaglePushedAt], ['207', PUSHED_AT]);
    assert.deepStrictEqual(access(row), CLOSED);
  });
});

test('an ENGAGE push of a published engagement while its project closes', async (t) => {
  const cases = [
    ['a stored row, the close over before it is read', 'query', 200, () => [engagePeriod(PUBLIC)]],
    ['a stored row, the close between that read and the write', 'replace', 200, () => [engagePeriod(PUBLIC)]],
    ['a new row', 'create', 201, () => []],
    ['a row moved here from another project', 'upsert', 200, () => [engagePeriod(PUBLIC, { projectId: '100' })]]
  ];
  for (const [name, call, status, stored] of cases) {
    await t.test(`${name}: it ends staff-only and is queued that way`, async (t) => {
      const store = writeRaceStore(t, [project(), ...stored()]);

      const res = await pushWhileClosing(store, pushEngagement, call, 'commentPeriods');

      assert.strictEqual(res.statusCode, status);
      assert.strictEqual(store.rows('commentPeriods').length, 1);
      const row = store.row('commentPeriods', 'engage-42');
      assert.deepStrictEqual([row.projectId, row.engagePushedAt], ['207', PUSHED_AT]);
      assert.deepStrictEqual(access(row), CLOSED);
      assert.deepStrictEqual(row.sources.engage.read, OWN_PUBLIC);
      assert.deepStrictEqual(store.queued.map(access), [CLOSED]);
    });
  }
});

test('the copy an ENGAGE project move leaves under the old project', async (t) => {
  const copies = store => store.rows('commentPeriods').map(row => [row.projectId, row.isPublished]);

  for (const [cause, breakCheck, openAfterRetry] of [
    ['cannot read the project', store => store.before('query', 'projects', () => { throw new Error('throttled'); }), true],
    ['loses every write', async (store) => {
      await store.setProject(STAFF_ONLY);
      const touch = () => cosmos.upsert('commentPeriods', { ...store.rows('commentPeriods').find(row => row.projectId === '207') });
      for (let lost = 0; lost < 3; lost++) store.before('replace', 'commentPeriods', touch);
    }, false]
  ]) {
    await t.test(`is removed, and the row queued, when the check after the write ${cause}`, async (t) => {
      const store = writeRaceStore(t, [project(), engagePeriod(PUBLIC, { projectId: '100' })]);
      store.before('upsert', 'commentPeriods', () => breakCheck(store));

      assert.strictEqual((await pushEngagement()).statusCode, 500);
      assert.deepStrictEqual(copies(store), [['207', true]]);
      assert.deepStrictEqual(store.queued.map(row => [row.id, row.projectId]), [['engage-42', '207']]);

      assert.strictEqual((await pushEngagement()).statusCode, 200);
      assert.deepStrictEqual(copies(store), [['207', openAfterRetry]]);

      assert.strictEqual((await pushEngagement({ isPublished: false })).statusCode, 200);
      assert.deepStrictEqual(copies(store), [['207', false]]);
    });
  }

  for (const [name, stored] of [
    ['by the next push', [engagePeriod(PUBLIC, { projectId: '100' }), engagePeriod(PUBLIC, { movedFromProjectId: '100' })]],
    ['by a push that moves the row again',
      [engagePeriod(PUBLIC, { projectId: '50' }), engagePeriod(PUBLIC, { projectId: '100', movedFromProjectId: '50' })]]
  ]) {
    await t.test(`is removed ${name} when an earlier one left it`, async (t) => {
      const store = writeRaceStore(t, [project(), ...stored]);

      assert.strictEqual((await pushEngagement({ isPublished: false })).statusCode, 200);

      assert.deepStrictEqual(copies(store), [['207', false]]);
    });
  }

  await t.test('a move back to the old project keeps the row it wrote there', async (t) => {
    const store = writeRaceStore(t, [project(), engagePeriod(PUBLIC, { projectId: '100', movedFromProjectId: '207' })]);

    assert.strictEqual((await pushEngagement()).statusCode, 200);

    assert.deepStrictEqual(copies(store), [['207', true]]);
  });
});

test('a comment published under a moved period just before its second write closes with it', async (t) => {
  for (const [name, send, owner] of [
    ['Eagle push', pushPeriod, {}],
    ['ENGAGE push', pushEngagement, { sourceSystem: 'engage', engagementId: '42' }]
  ]) {
    await t.test(name, async (t) => {
      const store = writeRaceStore(t, [
        project(), eaglePeriod(STAFF_ONLY, { projectId: '100', ...owner }), eagleComment(STAFF_ONLY, { eaoStatus: 'Pending' })
      ]);
      const published = [];
      store.before('replace', 'commentPeriods', async () => {
        const { value } = await comment.setStatus(STAFF, COMMENT_EAGLE_ID, { status: 'Published' });
        published.push(value.isPublished);
      });

      await pushWhileClosing(store, send, 'upsert', 'commentPeriods');

      assert.deepStrictEqual(published, [true], 'the comment opened under the period while that was public');
      assert.deepStrictEqual(access(store.row('comments', COMMENT_EAGLE_ID)), CLOSED);
    });
  }
});
