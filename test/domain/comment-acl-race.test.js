'use strict';

// A project's visibility cascade against another writer on the same rows. Only Cosmos, the search index and the
// sync-out queue are doubled; the cascade, the staff writes and the SQL projections are real.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const comment = require('../../src/domain/comments');
const period = require('../../src/domain/comment-periods');
const { runCascade } = require('../../src/domain/project-cascade');
const { ctxFor } = require('../helpers/domain-ctx');
const {
  writeRaceStore, projectRow, periodRow, commentRow, PUBLIC, STAFF_ONLY, OWN_PUBLIC
} = require('../helpers/engagement-race-store');

// A privileged session: `mirrorStore` refuses the role parameters a plain staff read binds.
const STAFF = ctxFor(['sysadmin']);

/** The cascade a level change runs after it stored `projectId` at its new level. */
const cascade = (store, projectId = '207') => runCascade({ ...store.row('projects', projectId) });

test('a project opens while staff close something under it', async (t) => {
  await t.test('a comment rejected between the cascade\'s read and its patch stays staff-only', async (t) => {
    const store = writeRaceStore(t, [projectRow(PUBLIC), periodRow(STAFF_ONLY), commentRow(STAFF_ONLY)]);
    store.before('bulkVerified', 'comments', () => comment.setStatus(STAFF, 'c1', { status: 'Rejected' }));

    assert.strictEqual(await cascade(store), null);

    const row = store.row('comments', 'c1');
    assert.strictEqual(row.eaoStatus, 'Rejected');
    assert.deepStrictEqual([row.read, row.isPublished], [STAFF_ONLY, false]);
  });

  await t.test('a period unpublished after the cascade opened it: it and its comments end staff-only', async (t) => {
    const store = writeRaceStore(t, [projectRow(PUBLIC), periodRow(STAFF_ONLY), commentRow(STAFF_ONLY)]);
    store.before('query', 'comments', () => period.unpublish(STAFF, 'cp1'));

    assert.strictEqual(await cascade(store), null);

    assert.deepStrictEqual(store.row('commentPeriods', 'cp1').read, STAFF_ONLY);
    const row = store.row('comments', 'c1');
    assert.deepStrictEqual([row.read, row.isPublished], [STAFF_ONLY, false]);
  });

  await t.test('a period unpublished between the cascade\'s read and its patch stays staff-only', async (t) => {
    const store = writeRaceStore(t, [projectRow(PUBLIC), periodRow(STAFF_ONLY)]);
    store.before('bulkVerified', 'commentPeriods', () => period.unpublish(STAFF, 'cp1'));

    assert.strictEqual(await cascade(store), null);

    const row = store.row('commentPeriods', 'cp1');
    assert.deepStrictEqual([row.read, row.isPublished], [STAFF_ONLY, false]);
  });
});

// Groups and inspections have no staff route that closes one, so the other writer is a mirror push.
test('a group or inspection row a push closes while its project opens stays closed', async (t) => {
  const chain = (id, kind, over) => ({
    container: 'inspections', id, kind, inspection: 'i1', projectId: '207', read: STAFF_ONLY,
    sources: { eagle: { read: OWN_PUBLIC } }, ...over
  });
  const rows = () => [
    projectRow(PUBLIC),
    { container: 'groups', id: 'g1', projectId: '207', read: STAFF_ONLY, sources: { eagle: { read: OWN_PUBLIC } } },
    chain('i1', 'Inspection'), chain('e1', 'InspectionElement'), chain('it1', 'InspectionItem', { element: 'e1' })
  ];
  // Patch `nth` of the container carries the row: the chain goes inspection, element, item.
  const cases = [['groups', 'g1', 1], ['inspections', 'i1', 1], ['inspections', 'e1', 2], ['inspections', 'it1', 3]];
  for (const [container, id, nth] of cases) {
    await t.test(`${container} ${id}`, async (t) => {
      const store = writeRaceStore(t, rows());
      for (let patch = 1; patch < nth; patch++) store.before('bulkVerified', container, () => {});
      store.before('bulkVerified', container, () =>
        cosmos.upsert(container, { ...store.row(container, id), sources: { eagle: { read: ['staff', 'sysadmin'] } } }));

      assert.strictEqual(await cascade(store), null);

      assert.deepStrictEqual(store.row(container, id).read, STAFF_ONLY);
    });
  }
});

test('a row other writers move on every pass', async (t) => {
  const PASSES = 3;
  /** Another writer touches the row ahead of every pass, without changing who may read it. */
  const keepMoving = (store, container, id) => {
    for (let pass = 1; pass <= PASSES; pass++) {
      store.before('bulkVerified', container, () => cosmos.upsert(container, { ...store.row(container, id), touched: pass }));
    }
  };

  await t.test('is given up after three passes; the project answers "not fully updated" and owes a cascade', async (t) => {
    const store = writeRaceStore(t, [projectRow(STAFF_ONLY), periodRow(PUBLIC), commentRow(PUBLIC)]);
    keepMoving(store, 'comments', 'c1');

    assert.strictEqual(await cascade(store),
      'Project visibility changed, but its comment periods were not fully updated.');

    assert.strictEqual(store.calls('bulkVerified', 'comments'), PASSES);
    assert.ok(store.row('projects', '207').cascadePendingAt);
  });

  await t.test('a period on a closing project: the comments under it are still closed', async (t) => {
    const store = writeRaceStore(t, [projectRow(STAFF_ONLY), periodRow(PUBLIC), commentRow(PUBLIC)]);
    keepMoving(store, 'commentPeriods', 'cp1');

    assert.match(await cascade(store), /comment periods were not fully updated/);

    assert.deepStrictEqual(store.row('comments', 'c1').read, STAFF_ONLY);
  });
});

// An ENGAGE period that changed project is written in its new partition, marked with the old one; the old copy
// stays when its delete fails, and is listed first here as the one a plain lookup would find.
test('a period stored twice', async (t) => {
  const ENGAGE = { sourceSystem: 'engage', sources: { engage: { read: OWN_PUBLIC } } };
  const copies = (oldRead, currentRead, marker = { movedFromProjectId: '100' }) => [
    periodRow(oldRead, { ...ENGAGE, projectId: '100' }), periodRow(currentRead, { ...ENGAGE, ...marker })
  ];

  await t.test('moved from a closed project to an open one: its comments open and stay open', async (t) => {
    const store = writeRaceStore(t, [projectRow(PUBLIC), ...copies(STAFF_ONLY, PUBLIC), commentRow(STAFF_ONLY)]);

    assert.strictEqual(await cascade(store), null);

    assert.deepStrictEqual(store.row('comments', 'c1').read, PUBLIC);
  });

  await t.test('moved from an open project to a closed one: the old project\'s cascade leaves its comments closed', async (t) => {
    const store = writeRaceStore(t, [projectRow(PUBLIC, { id: '100' }), ...copies(PUBLIC, STAFF_ONLY), commentRow(STAFF_ONLY)]);

    assert.strictEqual(await cascade(store, '100'), null);

    assert.deepStrictEqual(store.row('comments', 'c1').read, STAFF_ONLY);
  });

  await t.test('neither copy marked current: the narrower one decides', async (t) => {
    const store = writeRaceStore(t, [projectRow(PUBLIC, { id: '100' }), ...copies(PUBLIC, STAFF_ONLY, {}), commentRow(STAFF_ONLY)]);

    assert.strictEqual(await cascade(store, '100'), null);

    assert.deepStrictEqual(store.row('comments', 'c1').read, STAFF_ONLY);
  });
});

test('a period that cannot be read after its comments were patched counts them as failed', async (t) => {
  const store = writeRaceStore(t, [projectRow(PUBLIC), periodRow(STAFF_ONLY), commentRow(STAFF_ONLY)]);
  // The first read of the container lists the project's periods; the next is the check.
  store.before('query', 'commentPeriods', () => {});
  store.before('query', 'commentPeriods', () => { throw new Error('throttled'); });

  assert.match(await cascade(store), /comment periods were not fully updated/);
});

test('a period deleted after the cascade opened it leaves its comments staff-only', async (t) => {
  const store = writeRaceStore(t, [projectRow(PUBLIC), periodRow(STAFF_ONLY), commentRow(STAFF_ONLY)]);
  store.before('query', 'comments', () => cosmos.remove('commentPeriods', 'cp1', '207'));

  assert.strictEqual(await cascade(store), null);

  assert.deepStrictEqual(store.row('comments', 'c1').read, STAFF_ONLY);
});
