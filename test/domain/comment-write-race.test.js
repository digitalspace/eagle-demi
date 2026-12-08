'use strict';

// Staff writes on comments and periods against a project that changes level at the same time. Only Cosmos, the search
// index and the sync-out queue are doubled; the staff writes and the project's cascade are real.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const commentPeriods = require('../../src/repositories/comment-periods');
const comment = require('../../src/domain/comments');
const period = require('../../src/domain/comment-periods');
const { ctxFor } = require('../helpers/domain-ctx');
const {
  writeRaceStore, projectRow, periodRow, commentRow, PUBLIC, STAFF_ONLY, OWN_PUBLIC
} = require('../helpers/engagement-race-store');

// A privileged session: `mirrorStore` refuses the role parameters a plain staff read binds.
const STAFF = ctxFor(['sysadmin']);
const OWN_STAFF = ['staff', 'sysadmin'];

const access = row => [row.read, row.isPublished];
const CLOSED = [[...STAFF_ONLY], false];

/** The project's close landed: its row and the period the store started with. */
function assertClosed(store) {
  assert.deepStrictEqual(access(store.row('projects', '207')), CLOSED);
  assert.deepStrictEqual(access(store.row('commentPeriods', 'cp1')), CLOSED);
}

test('staff publish a comment while its project closes', async (t) => {
  const pending = () => commentRow(STAFF_ONLY, { eaoStatus: 'Pending', sources: { demi: { read: OWN_STAFF } } });

  for (const [name, publish] of [
    ['setStatus', () => comment.setStatus(STAFF, 'c1', { status: 'Published' })],
    ['update', () => comment.update(STAFF, 'c1', { eaoStatus: 'Published' })]
  ]) {
    await t.test(`${name} stores it staff-only, with public as its own read`, async (t) => {
      const store = writeRaceStore(t, [projectRow(PUBLIC), periodRow(PUBLIC), pending()]);
      store.before('replace', 'comments', () => store.setProject(STAFF_ONLY));

      const written = await publish();

      assertClosed(store);
      assert.strictEqual(written.status, 'ok');
      const row = store.row('comments', 'c1');
      assert.strictEqual(row.eaoStatus, 'Published');
      assert.deepStrictEqual(access(row), CLOSED);
      assert.deepStrictEqual(row.sources.demi.read, OWN_PUBLIC);
    });
  }

  await t.test('its period is deleted between two tries: 409, and the comment keeps its status', async (t) => {
    const store = writeRaceStore(t, [projectRow(PUBLIC), periodRow(PUBLIC), pending()]);
    store.before('replace', 'comments', () => period.remove(STAFF, 'cp1'));

    const written = await comment.setStatus(STAFF, 'c1', { status: 'Published' });

    assert.strictEqual(store.row('commentPeriods', 'cp1'), undefined);
    assert.deepStrictEqual(written, { status: 'conflict', error: 'The comment has no comment period.' });
    assert.strictEqual(store.row('comments', 'c1').eaoStatus, 'Pending');
  });
});

test('staff publish a period while its project closes: 409, and it and its comments stay closed', async (t) => {
  const store = writeRaceStore(t, [
    projectRow(PUBLIC), periodRow(STAFF_ONLY, { sources: { demi: { read: OWN_STAFF } } }), commentRow(STAFF_ONLY)
  ]);
  store.before('replace', 'commentPeriods', () => store.setProject(STAFF_ONLY));

  const written = await period.publish(STAFF, 'cp1');

  assertClosed(store);
  assert.deepStrictEqual(written,
    { status: 'conflict', error: 'Cannot publish a comment period above the level of its project.' });
  assert.deepStrictEqual(access(store.row('comments', 'c1')), CLOSED);
  assert.deepStrictEqual(store.queued, []);
});

test('staff delete a period while its project opens', async (t) => {
  for (const [name, eagleId, write] of [['Eagle holds', 'e1', 'replace'], ['Eagle never got', null, 'remove']]) {
    await t.test(`a period ${name}: its comments end staff-only`, async (t) => {
      const store = writeRaceStore(t, [projectRow(STAFF_ONLY), periodRow(STAFF_ONLY, { eagleId }), commentRow(STAFF_ONLY)]);
      store.before(write, 'commentPeriods', async () => {
        await store.setProject(PUBLIC);
        assert.strictEqual(store.row('comments', 'c1').isPublished, true, 'the project opened the comment');
      });

      const written = await period.remove(STAFF, 'cp1');

      assert.strictEqual(written.status, 'ok');
      assert.strictEqual(store.row('projects', '207').isPublished, true);
      assert.deepStrictEqual(access(store.row('comments', 'c1')), CLOSED);
    });
  }

  await t.test('the second comment cascade fails: the deleted period is already queued for sync-out', async (t) => {
    const store = writeRaceStore(t, [projectRow(PUBLIC), periodRow(PUBLIC, { eagleId: 'e1' }), commentRow(PUBLIC)]);
    store.before('bulkVerified', 'comments', () => {});
    store.before('bulkVerified', 'comments', () => { throw new Error('throttled'); });

    await assert.rejects(() => period.remove(STAFF, 'cp1'), /throttled/);

    assert.deepStrictEqual(store.queued.map(row => [row.id, row.isDeleted]), [['cp1', true]]);
  });
});

test('staff create something published while the project closes', async (t) => {
  await t.test('a comment ends staff-only, with public as its own read', async (t) => {
    const store = writeRaceStore(t, [projectRow(PUBLIC), periodRow(PUBLIC)]);
    t.mock.method(commentPeriods, 'nextCommentId', async () => 1);
    store.before('create', 'comments', () => store.setProject(STAFF_ONLY));

    const written = await comment.create(STAFF, { periodId: 'cp1', eaoStatus: 'Published' });

    assertClosed(store);
    assert.deepStrictEqual([written.status, written.created, written.value.isPublished], ['ok', true, false]);
    const row = store.row('comments', written.value.id);
    assert.deepStrictEqual(access(row), CLOSED);
    assert.deepStrictEqual(row.sources.demi.read, OWN_PUBLIC);
  });

  await t.test('a comment whose period is deleted meanwhile ends staff-only', async (t) => {
    const store = writeRaceStore(t, [projectRow(PUBLIC), periodRow(PUBLIC)]);
    t.mock.method(commentPeriods, 'nextCommentId', async () => 1);
    store.before('create', 'comments', () => period.remove(STAFF, 'cp1'));

    const written = await comment.create(STAFF, { periodId: 'cp1', eaoStatus: 'Published' });

    assert.strictEqual(store.row('commentPeriods', 'cp1'), undefined);
    assert.deepStrictEqual(access(store.row('comments', written.value.id)), CLOSED);
  });

  await t.test('a period ends staff-only, with public as its own read', async (t) => {
    const store = writeRaceStore(t, [projectRow(PUBLIC), periodRow(PUBLIC)]);
    store.before('create', 'commentPeriods', () => store.setProject(STAFF_ONLY));

    const written = await period.create(STAFF, { projectId: '207', isPublished: true });

    assertClosed(store);
    assert.deepStrictEqual([written.status, written.created, written.value.isPublished], ['ok', true, false]);
    const row = store.row('commentPeriods', written.value.id);
    assert.deepStrictEqual(access(row), CLOSED);
    assert.deepStrictEqual(row.sources.demi.read, OWN_PUBLIC);
  });
});
