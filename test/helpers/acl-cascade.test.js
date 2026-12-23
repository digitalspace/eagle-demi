'use strict';

/**
 * The row's own ACL is the raw `eagleRead`; the narrowed `read` alone would keep a period pushed
 * under a private project private forever. Wiring test: controllers/nosql/engagement-cascade.test.js.
 */

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const { logger } = require('../../src/utils/logger');
const { deriveAcls, patchInPasses } = require('../../src/helpers/acl-cascade');

// Spelled out, not built from readForLevel: an ACL derived from the same helper the code under
// test uses would agree with any value that helper ever returns.
const PUBLIC_PARENT = ['staff', 'idir', 'public'];
const STAFF_PARENT = ['staff'];
// What a project ACL looked like before the ladder — still on rows the seed wrote.
const LEGACY_PUBLIC_PARENT = ['public', 'sysadmin', 'staff', 'demi-admin'];

test('deriveAcls — the raw Eagle ACL is the row\'s own', async (t) => {
  await t.test('a period Eagle published but the mirror stored private goes public', () => {
    // The bug this exists for: the period was pushed while its project was private, so `read` says
    // staff. The engagement tab of a freshly published project rendered empty.
    assert.deepStrictEqual(
      deriveAcls([{ id: 'cp1', read: ['staff'], eagleRead: ['public'] }], PUBLIC_PARENT),
      [{ id: 'cp1', read: PUBLIC_PARENT, isPublished: true }]);
  });

  await t.test('and the same row goes private again on a takedown', () => {
    assert.deepStrictEqual(
      deriveAcls([{ id: 'cp1', read: PUBLIC_PARENT, eagleRead: ['public'] }], STAFF_PARENT),
      [{ id: 'cp1', read: STAFF_PARENT, isPublished: false }]);
  });

  await t.test('a round trip lands the row exactly where it started', () => {
    // One direction alone cannot show a ratchet — only re-deriving from what the last cascade wrote
    // does. `eagleRead` is untouched by a cascade, which is what makes the second pass recoverable.
    const [down] = deriveAcls([{ id: 'cp1', read: PUBLIC_PARENT, eagleRead: ['public'] }],
      STAFF_PARENT);
    assert.ok(!down.read.includes('public'), 'private in between');

    assert.deepStrictEqual(
      deriveAcls([{ id: 'cp1', read: down.read, eagleRead: ['public'] }], PUBLIC_PARENT),
      [{ id: 'cp1', read: PUBLIC_PARENT, isPublished: true }]);
  });

  await t.test('a publish never widens a row Eagle itself kept private', () => {
    // It narrows, it does not assign. Stamping the project's ACL over the row would publish a
    // period Eagle never published.
    assert.deepStrictEqual(
      deriveAcls([{ id: 'cp2', read: ['staff'], eagleRead: ['staff', 'sysadmin'] }], PUBLIC_PARENT),
      [{ id: 'cp2', read: STAFF_PARENT, isPublished: false }]);
  });

  await t.test('the live read is used only when there is no raw Eagle record', () => {
    assert.deepStrictEqual(
      deriveAcls([{ id: 'c1', read: PUBLIC_PARENT }], LEGACY_PUBLIC_PARENT),
      [{ id: 'c1', read: PUBLIC_PARENT, isPublished: true }]);
  });

  await t.test('a row with neither ACL fails closed instead of inheriting its parent', () => {
    // Level 2. Inheriting the parent's reach is exactly the widening this rule exists to stop.
    assert.deepStrictEqual(
      deriveAcls([{ id: 'c1' }, { id: 'c2', read: [], eagleRead: [] }], PUBLIC_PARENT),
      [{ id: 'c1', read: STAFF_PARENT, isPublished: false },
        { id: 'c2', read: STAFF_PARENT, isPublished: false }]);
  });

  await t.test('a row Eagle deleted is not republished by its project', () => {
    // The raw copy of a deleted period still says `public`; only the flag stops the next project
    // publish from reopening it.
    assert.deepStrictEqual(
      deriveAcls([{ id: 'cp1', read: STAFF_PARENT, eagleRead: ['public'], isDeleted: true }],
        PUBLIC_PARENT),
      [{ id: 'cp1', read: STAFF_PARENT, isPublished: false }]);
  });

  await t.test('and a takedown still narrows it past the deleted ceiling', () => {
    // The ceiling is a ceiling, not an assignment: a level-1 parent still wins.
    assert.deepStrictEqual(
      deriveAcls([{ id: 'cp1', read: STAFF_PARENT, eagleRead: ['public'], isDeleted: true }],
        ['team']),
      [{ id: 'cp1', read: ['team'], isPublished: false }]);
  });

  await t.test('isDeleted false is an ordinary row', () => {
    assert.deepStrictEqual(
      deriveAcls([{ id: 'cp1', read: STAFF_PARENT, eagleRead: ['public'], isDeleted: false }],
        PUBLIC_PARENT),
      [{ id: 'cp1', read: PUBLIC_PARENT, isPublished: true }]);
  });

  await t.test('every row is derived, in the order it arrived', () => {
    assert.deepStrictEqual(
      deriveAcls([
        { id: 'a', eagleRead: ['public'] },
        { id: 'b', eagleRead: ['sysadmin'] },
        { id: 'c', eagleRead: ['public'] }
      ], PUBLIC_PARENT).map(r => r.id),
      ['a', 'b', 'c']);
  });
});

test('deriveAcls — an Eagle row with no ladder token is never opened to team', async (t) => {
  const row = { id: 'x', read: ['sysadmin'], eagleRead: ['sysadmin'] };
  for (const parent of [['team'], ['sysadmin'], [], ['project-team'], STAFF_PARENT, ['staff', 'idir', 'public']]) {
    await t.test(`under parent ${JSON.stringify(parent)} it stays ['sysadmin']`, () => {
      assert.deepStrictEqual(deriveAcls([row], parent)[0].read, ['sysadmin']);
    });
  }

  await t.test('a deleted row under a level-1 parent stays privileged-only', () => {
    assert.deepStrictEqual(deriveAcls([{ ...row, isDeleted: true }], ['team'])[0].read, ['sysadmin']);
  });
});

// Races through the real repositories: domain/comment-acl-race.test.js. Here, what the loop hands its caller.
test('patchInPasses — rows that do not land', async (t) => {
  const setup = (t, refusals) => {
    for (const level of ['warn', 'error']) t.mock.method(logger, level, () => {});
    t.mock.method(cosmos, 'bulkVerified', async (_container, operations) => {
      const skippedIds = operations.map(op => op.id).filter(id => refusals[id]-- > 0);
      return { succeeded: operations.length - skippedIds.length, failed: 0, failedIds: [], skippedIds };
    });
  };
  const passes = (readRows) => patchInPasses('updates', {
    readRows, derive: row => ({ id: row.id, seen: row._etag }), patchOf: ({ id }) => ({ partitionKey: id, operations: [] })
  });

  await t.test('a row refused on every pass is failed, and keeps its last derived value in rows', async (t) => {
    setup(t, { a: 3 });
    let reads = 0;

    const result = await passes(async () => { reads++; return [{ id: 'a', _etag: `a${reads}` }, { id: 'b', _etag: `b${reads}` }]; });

    assert.deepStrictEqual({ ...result, rows: new Set(result.rows) }, {
      succeeded: 1, failed: 1, failedIds: ['a'], rows: new Set([{ id: 'a', seen: 'a3' }, { id: 'b', seen: 'b1' }])
    });
  });

  await t.test('a row gone on a later pass is neither failed nor in rows', async (t) => {
    setup(t, { a: 1 });
    const answers = [[{ id: 'a', _etag: 'a1' }, { id: 'b', _etag: 'b1' }], [{ id: 'b', _etag: 'b1' }]];

    const result = await passes(async () => answers.shift());

    assert.deepStrictEqual(result, { succeeded: 1, failed: 0, failedIds: [], rows: [{ id: 'b', seen: 'b1' }] });
  });

  await t.test('a later read that throws fails the rows it was for, and does not lose the ones that landed', async (t) => {
    setup(t, { a: 1 });
    let reads = 0;

    const result = await passes(async () => {
      if (++reads > 1) throw new Error('throttled');
      return [{ id: 'a', _etag: 'a1' }, { id: 'b', _etag: 'b1' }];
    });

    assert.deepStrictEqual(result, {
      succeeded: 1, failed: 1, failedIds: ['a'], rows: [{ id: 'a', seen: 'a1' }, { id: 'b', seen: 'b1' }]
    });
  });
});
