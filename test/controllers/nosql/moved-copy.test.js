'use strict';

// Eagle pushes that move a comment or a comment period to another parent, when the copy under the old parent is
// not removed at once. Only Cosmos, the search index and the sync-out queue are doubled.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const comment = require('../../../src/domain/comments');
const commentController = require('../../../src/controllers/nosql/comment');
const periodController = require('../../../src/controllers/nosql/comment-period');
const { PROJECT_EAGLE_ID, PERIOD_EAGLE_ID, COMMENT_EAGLE_ID } = require('../../helpers/eagle-mirror-fixtures');
const { ctxFor } = require('../../helpers/domain-ctx');
const { mockRes } = require('../../helpers/mock-res');
const {
  writeRaceStore, projectRow, periodRow, commentRow, PUBLIC, STAFF_ONLY, OWN_PUBLIC
} = require('../../helpers/engagement-race-store');

const PUSHED_AT = 1765000000000;
const UNPUBLISHED = Object.freeze(['staff', 'sysadmin']);
const STAFF = ctxFor(['sysadmin']);

const PERIODS = ['5b8bcf0d0f5e9c0019a7a1a1', '5b8bcf0d0f5e9c0019a7a1b1', '5b8bcf0d0f5e9c0019a7a1d1'];
const PROJECTS = ['100', '207', '50'];
const PROJECT_EAGLE_IDS = {
  100: '588511d0aaecd9001b825601', 207: PROJECT_EAGLE_ID, 50: '588511d0aaecd9001b825602'
};

const fromEagle = (id, at = PUSHED_AT - 10) =>
  ({ id, eagleId: id, sourceSystem: 'eagle', eaglePushedAt: at, sources: { eagle: { read: OWN_PUBLIC } } });
const project = (id, read = PUBLIC) => projectRow(read, { id, eagleId: PROJECT_EAGLE_IDS[id] });
const eaglePeriod = (id, projectId, read = PUBLIC, over = {}) =>
  periodRow(read, { ...fromEagle(id), projectId, ...over });
const eagleComment = (periodId, read = PUBLIC, over = {}) =>
  commentRow(read, { ...fromEagle(COMMENT_EAGLE_ID), periodId, ...over });

async function push(upsert, eagleId, doc, at) {
  const res = mockRes();
  await upsert({ params: { eagleId }, body: { pushedAt: at, doc: { _id: eagleId, ...doc } }, headers: {} }, res);
  return res;
}

const pushComment = (periodId, { at = PUSHED_AT, read = OWN_PUBLIC } = {}) =>
  push(commentController.upsertFromEagle, COMMENT_EAGLE_ID, { period: periodId, eaoStatus: 'Published', read }, at);
const pushPeriod = (projectId, { at = PUSHED_AT, read = OWN_PUBLIC } = {}) =>
  push(periodController.upsertFromEagle, PERIOD_EAGLE_ID, { project: PROJECT_EAGLE_IDS[projectId], read }, at);

/** One kind's container, its three parents, and a store holding them with the record under the first. */
const KINDS = {
  comment: {
    container: 'comments', field: 'periodId', parents: PERIODS, push: pushComment,
    stored: (record) => [project('207'), ...PERIODS.map(id => eaglePeriod(id, '207')), record || eagleComment(PERIODS[0])]
  },
  period: {
    container: 'commentPeriods', field: 'projectId', parents: PROJECTS, push: pushPeriod,
    stored: (record) => [...PROJECTS.map(id => project(id)), record || eaglePeriod(PERIOD_EAGLE_ID, PROJECTS[0])]
  }
};

/** Every stored copy of the record as `[parent, isPublished]`. */
const copies = (store, kind) => store.rows(kind.container).map(row => [row[kind.field], row.isPublished]).sort();
const access = row => [row.read, row.isPublished];
const CLOSED = [[...STAFF_ONLY], false];

/** The next delete in `container` fails, as a throttled or dropped call does. */
function failNextRemove(store, container) {
  store.before('remove', container, () => { throw Object.assign(new Error('service unavailable'), { code: 503 }); });
}

/** A move from the first parent to the second whose old-copy delete failed: answered 500, both copies stored. */
async function failedMove(store, kind) {
  failNextRemove(store, kind.container);
  const res = await kind.push(kind.parents[1]);
  assert.strictEqual(res.statusCode, 500);
  assert.strictEqual(store.rows(kind.container).length, 2, 'the old copy is still stored');
}

for (const [name, kind] of Object.entries(KINDS)) {
  test(`a ${name} moved to another parent whose old copy was not removed`, async (t) => {
    await t.test('a next push that unpublishes it leaves one row', async (t) => {
      const store = writeRaceStore(t, kind.stored());
      await failedMove(store, kind);

      const res = await kind.push(kind.parents[1], { at: PUSHED_AT + 1, read: UNPUBLISHED });

      assert.strictEqual(res.statusCode, 200);
      assert.deepStrictEqual(copies(store, kind), [[kind.parents[1], false]]);
    });

    await t.test('a next push that moves it back leaves one row, under the first parent', async (t) => {
      const store = writeRaceStore(t, kind.stored());
      await failedMove(store, kind);

      const res = await kind.push(kind.parents[0], { at: PUSHED_AT + 1 });

      assert.strictEqual(res.statusCode, 200);
      assert.deepStrictEqual(copies(store, kind), [[kind.parents[0], true]]);
    });
  });
}

test('a comment moved to a third period while an earlier move left its old copy', async (t) => {
  const kind = KINDS.comment;

  await t.test('leaves one row, under the third period', async (t) => {
    const store = writeRaceStore(t, kind.stored());
    await failedMove(store, kind);

    const res = await pushComment(PERIODS[2], { at: PUSHED_AT + 1 });

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(copies(store, kind), [[PERIODS[2], true]]);
  });

  await t.test('answers 500 and writes nothing while the old copy still cannot be removed', async (t) => {
    const store = writeRaceStore(t, kind.stored());
    await failedMove(store, kind);
    failNextRemove(store, kind.container);

    const res = await pushComment(PERIODS[2], { at: PUSHED_AT + 1 });

    assert.strictEqual(res.statusCode, 500);
    assert.deepStrictEqual(copies(store, kind), [[PERIODS[0], true], [PERIODS[1], true]]);
  });
});

test('a period moved under a closed project closes its comments even when its old copy is not removed', async (t) => {
  const store = writeRaceStore(t, [
    project('100'), project('207', STAFF_ONLY), eaglePeriod(PERIOD_EAGLE_ID, '100'), eagleComment(PERIOD_EAGLE_ID)
  ]);
  failNextRemove(store, 'commentPeriods');

  const res = await pushPeriod('207');

  assert.strictEqual(res.statusCode, 500);
  assert.deepStrictEqual(access(store.row('comments', COMMENT_EAGLE_ID)), CLOSED);
});

test('an older move that lands after a newer push to the old parent answers stale and leaves the newer row', async (t) => {
  const store = writeRaceStore(t, [
    project('100'), project('207'), eaglePeriod(PERIOD_EAGLE_ID, '207'), eagleComment(PERIOD_EAGLE_ID)
  ]);
  store.before('upsert', 'commentPeriods', () => pushPeriod('207', { at: PUSHED_AT + 1, read: UNPUBLISHED }));

  const res = await pushPeriod('100');

  assert.strictEqual(res.body.ignored, 'stale');
  assert.deepStrictEqual(copies(store, KINDS.period), [['207', false]]);
  assert.deepStrictEqual(access(store.row('comments', COMMENT_EAGLE_ID)), CLOSED, 'its comments as the newer push left them');
});

test('staff took over the old copy of a moved record', async (t) => {
  const demiComment = () => eagleComment(PERIODS[0], STAFF_ONLY, { sourceSystem: 'demi', proponentStatus: 'Seen' });
  const markedComment = () => eagleComment(PERIODS[1], PUBLIC, { movedFromPeriodId: PERIODS[0] });

  for (const [name, to] of [['moves it back', PERIODS[0]], ['moves it to a third period', PERIODS[2]]]) {
    await t.test(`a comment push that ${name} keeps the staff copy where it is, unchanged`, async (t) => {
      const store = writeRaceStore(t, [...KINDS.comment.stored(demiComment()), markedComment()]);

      const res = await pushComment(to, { at: PUSHED_AT + 1 });

      assert.strictEqual(res.statusCode, 200);
      const rows = store.rows('comments');
      assert.deepStrictEqual(rows.map(row => [row.periodId, row.sourceSystem, row.proponentStatus]),
        [[PERIODS[0], 'demi', 'Seen']]);
      assert.deepStrictEqual(access(rows[0]), CLOSED);
    });
  }

  await t.test('a period push that moves it back keeps the staff copy, and closes comments the Eagle copy let open', async (t) => {
    const demiPeriod = eaglePeriod(PERIOD_EAGLE_ID, '100', STAFF_ONLY, { sourceSystem: 'demi', milestone: 'kept' });
    const store = writeRaceStore(t, [...KINDS.period.stored(demiPeriod),
      eaglePeriod(PERIOD_EAGLE_ID, '207', PUBLIC, { movedFromProjectId: '100' }), eagleComment(PERIOD_EAGLE_ID)]);

    const res = await pushPeriod('100', { at: PUSHED_AT + 1 });

    assert.strictEqual(res.statusCode, 200);
    const rows = store.rows('commentPeriods');
    assert.deepStrictEqual(rows.map(row => [row.projectId, row.sourceSystem, row.milestone]), [['100', 'demi', 'kept']]);
    assert.deepStrictEqual(access(rows[0]), CLOSED);
    assert.deepStrictEqual(access(store.row('comments', COMMENT_EAGLE_ID)), CLOSED);
  });

  await t.test('during the move: answers 503, the Eagle copy goes and the staff copy is kept', async (t) => {
    const store = writeRaceStore(t, KINDS.comment.stored());
    store.before('readItem', 'comments', () => comment.update(STAFF, COMMENT_EAGLE_ID, { proponentStatus: 'Seen' }));

    const res = await pushComment(PERIODS[1]);

    assert.strictEqual(res.statusCode, 503);
    assert.deepStrictEqual(store.rows('comments').map(row => [row.periodId, row.sourceSystem, row.proponentStatus]),
      [[PERIODS[0], 'demi', 'Seen']]);
  });
});

test('a comment admitted under the old open copy of a moved period closes when that copy goes', async (t) => {
  const store = writeRaceStore(t, [project('100'), project('207', STAFF_ONLY), eaglePeriod(PERIOD_EAGLE_ID, '100')]);
  failNextRemove(store, 'commentPeriods');
  assert.strictEqual((await pushPeriod('207')).statusCode, 500);

  assert.strictEqual((await pushComment(PERIOD_EAGLE_ID)).statusCode, 200);
  assert.strictEqual(store.row('comments', COMMENT_EAGLE_ID).isPublished, true, 'admitted under the open old copy');

  assert.strictEqual((await pushPeriod('207', { at: PUSHED_AT + 1 })).statusCode, 200);
  assert.deepStrictEqual(copies(store, KINDS.period), [['207', false]]);
  assert.deepStrictEqual(access(store.row('comments', COMMENT_EAGLE_ID)), CLOSED);
});
