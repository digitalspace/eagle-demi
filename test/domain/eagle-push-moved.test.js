'use strict';

// The two copies a move to another parent leaves when the old copy's delete fails: which one stays, and the mark.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const { logger } = require('../../src/utils/logger');
const comments = require('../../src/repositories/comments');
const commentPeriods = require('../../src/repositories/comment-periods');
const inspections = require('../../src/repositories/inspections');
const {
  pushedRow, readSettled, finishMove, finishWrite, upsertKeepingDemiRows
} = require('../../src/domain/eagle-push');
const { mirrorStore } = require('../helpers/mirror-store');

const ID = 'c1';
const comment = (periodId, fields = {}) =>
  ({ container: 'comments', id: ID, periodId, sourceSystem: 'eagle', read: ['staff'], ...fields });
const markedIn = (periodId, from, fields = {}) => comment(periodId, { movedFromPeriodId: from, ...fields });

/** The stored rows, and the marked one as a push would have read it (with its etag). */
function store(t, rows) {
  const mirror = mirrorStore(t, rows);
  const marked = () => mirror.rows('comments').find(row => row.movedFromPeriodId);
  return { ...mirror, marked, left: () => mirror.rows('comments').map(row => row.periodId).sort() };
}

test('finishMove', async (t) => {
  t.beforeEach(() => {
    for (const level of ['info', 'warn', 'error']) t.mock.method(logger, level, () => {});
  });
  t.afterEach(() => t.mock.restoreAll());

  await t.test('U1: an Eagle-owned old copy is deleted and the mark cleared', async () => {
    const s = store(t, [comment('pA'), markedIn('pB', 'pA')]);

    const { removed } = await finishMove(comments, s.marked());

    assert.deepStrictEqual(s.left(), ['pB']);
    assert.strictEqual(s.rows('comments')[0].movedFromPeriodId, null);
    assert.strictEqual(removed, true);
  });

  /** Each delete of the old copy first sees it patched by another writer, `times` times. */
  function patchedBeforeDelete(times) {
    const remove = cosmos.remove;
    let left = times;
    t.mock.method(cosmos, 'remove', async (container, id, pk, options) => {
      if (pk === 'pA' && left-- > 0) await cosmos.patch(container, id, pk, [{ op: 'set', path: '/note', value: 'x' }]);
      return remove(container, id, pk, options);
    });
  }

  await t.test('U2: an old copy patched before its delete is read again and deleted', async () => {
    const s = store(t, [comment('pA'), markedIn('pB', 'pA')]);
    patchedBeforeDelete(1);

    await finishMove(comments, s.marked());

    assert.deepStrictEqual(s.left(), ['pB']);
  });

  await t.test('U2: an old copy that keeps changing for 3 tries throws and leaves the marked row', async () => {
    const s = store(t, [comment('pA'), markedIn('pB', 'pA')]);
    patchedBeforeDelete(Infinity);

    await assert.rejects(finishMove(comments, s.marked()), /kept changing/);

    assert.deepStrictEqual(s.left(), ['pA', 'pB']);
    assert.strictEqual(s.marked().movedFromPeriodId, 'pA');
  });

  await t.test('U3: an Eagle-owned old copy with a newer push wins, and the marked row is deleted', async () => {
    const s = store(t, [comment('pA', { eaglePushedAt: 200 }), markedIn('pB', 'pA', { eaglePushedAt: 100 })]);

    const { row } = await finishMove(comments, s.marked());

    assert.deepStrictEqual(s.left(), ['pA']);
    assert.strictEqual(row.periodId, 'pA');
  });

  await t.test('U3: with equal push stamps the marked row wins', async () => {
    const s = store(t, [comment('pA', { eaglePushedAt: 100 }), markedIn('pB', 'pA', { eaglePushedAt: 100 })]);

    await finishMove(comments, s.marked());

    assert.deepStrictEqual(s.left(), ['pB']);
  });

  await t.test('U4: a DEMI-owned old copy wins over an Eagle-owned marked row and is returned unchanged', async () => {
    const s = store(t, [comment('pA', { sourceSystem: 'demi', eaglePushedAt: 100 }),
      markedIn('pB', 'pA', { eaglePushedAt: 200 })]);
    const old = s.rows('comments').find(row => row.periodId === 'pA');

    const { row } = await finishMove(comments, s.marked());

    assert.deepStrictEqual(row, old);
    assert.deepStrictEqual(s.rows('comments'), [old]);
  });

  await t.test('U5: two copies owned outside Eagle: nothing deleted, the log holds ids, partitions and owners', async () => {
    const s = store(t, [comment('pA', { sourceSystem: 'demi', comment: 'synthetic text' }),
      markedIn('pB', 'pA', { sourceSystem: 'demi', comment: 'synthetic text' })]);
    const logged = [];
    t.mock.method(logger, 'error', (message, meta) => { logged.push(meta); });

    await finishMove(comments, s.marked());

    assert.deepStrictEqual(s.left(), ['pA', 'pB']);
    assert.deepStrictEqual(logged,
      [{ container: 'comments', id: ID, from: 'pA', to: 'pB', sourceSystems: ['demi', 'demi'] }]);
  });
});

test('readSettled', async (t) => {
  t.beforeEach(() => t.mock.method(logger, 'warn', () => {}));
  t.afterEach(() => t.mock.restoreAll());

  await t.test('U6: a marked ENGAGE row is returned and nothing is deleted', async () => {
    const mirror = mirrorStore(t, [
      { container: 'commentPeriods', id: 'p1', projectId: '10', sourceSystem: 'eagle' },
      { container: 'commentPeriods', id: 'p1', projectId: '11', movedFromProjectId: '10', sourceSystem: 'engage' }
    ]);

    const row = await readSettled(commentPeriods, 'p1', '12');

    assert.strictEqual(row.projectId, '11');
    assert.strictEqual(mirror.rows('commentPeriods').length, 2);
  });

  await t.test('U7: of two unmarked copies, the one in the target partition is returned', async () => {
    store(t, [comment('pA'), comment('pB')]);

    const row = await readSettled(comments, ID, 'pB');

    assert.strictEqual(row.periodId, 'pB');
  });

  await t.test('U7: two unmarked copies and none in the target partition throw DUPLICATE_ID', async () => {
    store(t, [comment('pA'), comment('pB')]);
    t.mock.method(logger, 'error', () => {});

    await assert.rejects(readSettled(comments, ID, 'pC'), { code: 'DUPLICATE_ID' });
  });
});

test('U8: readForWrite with no partition returns the marked copy under each kind\'s mark', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test('comments, movedFromPeriodId', async () => {
    store(t, [comment('pA'), markedIn('pB', 'pA')]);

    assert.strictEqual((await comments.readForWrite(ID)).periodId, 'pB');
  });

  await t.test('inspections, movedFromInspection', async () => {
    mirrorStore(t, [
      { container: 'inspections', id: 'e1', inspection: 'i1' },
      { container: 'inspections', id: 'e1', inspection: 'i2', movedFromInspection: 'i1' }
    ]);

    assert.strictEqual((await inspections.readForWrite('e1')).inspection, 'i2');
  });
});

test('U9: pushedRow and the mark', async (t) => {
  const write = (current, periodId) => pushedRow(comments, async () => ({ id: ID, periodId }), current);

  await t.test('a partition change sets the mark to the partition left', async () => {
    assert.strictEqual((await write({ id: ID, periodId: 'pA' }, 'pB')).movedFromPeriodId, 'pA');
  });

  await t.test('a stored mark carries over', async () => {
    assert.strictEqual((await write({ id: ID, periodId: 'pB', movedFromPeriodId: 'pA' }, 'pB')).movedFromPeriodId, 'pA');
  });

  await t.test('a row that never moved gets no field', async () => {
    assert.ok(!('movedFromPeriodId' in await write({ id: ID, periodId: 'pA' }, 'pA')));
  });
});

test('a push to the marked row\'s own partition beside a DEMI-owned old copy answers 503, and the resend lands on it', async (t) => {
  for (const level of ['info', 'warn', 'error']) t.mock.method(logger, level, () => {});
  const s = store(t, [comment('pA', { sourceSystem: 'demi' }), markedIn('pB', 'pA')]);
  const build = async () => ({ id: ID, periodId: 'pB', sourceSystem: 'eagle', read: ['staff'] });
  const push = async () => {
    const written = await upsertKeepingDemiRows(comments, ID, {}, build,
      () => readSettled(comments, ID, 'pB'), { label: 'test' });
    return finishWrite(comments, written, async (row) => ({ saved: row }));
  };

  assert.deepStrictEqual(await push(), { status: 'conflict' });
  const resent = await push();

  assert.deepStrictEqual(s.rows('comments').map(row => [row.periodId, row.sourceSystem]), [['pA', 'demi']]);
  assert.strictEqual(resent.saved.periodId, 'pA');
});
