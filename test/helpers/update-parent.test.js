'use strict';

/**
 * `updateRead`: Eagle's own read under the parent's ceiling, except a non-archived row with an
 * empty read, or a status-less active row with none, takes the parent's read.
 */

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const audit = require('../../src/utils/audit');
const updateDomain = require('../../src/domain/updates');
const { readParent, updateRead, inheritsParentRead, readUnder } = require('../../src/helpers/update-parent');
const { PUBLIC_ACL, PRIVATE_ACL, PROJECT_EAGLE_ID, storedProject } = require('./eagle-mirror-fixtures');
const { ctxFor } = require('./domain-ctx');
const { mirrorStore } = require('./mirror-store');

audit._setTransport(async () => {});

// Spelled out, not built from readForLevel, so the assertion cannot agree with any helper output.
const PUBLIC_PARENT = { id: '207', read: ['staff', 'idir', 'public'] };
const PRIVATE_PARENT = { id: '207', read: PRIVATE_ACL };

/** An Eagle `RecentActivity` as the pre-2025 migration left it: no `read` field at all. */
const legacy = (extra = {}) => ({ status: null, active: true, ...extra });

test('an Update saved under the DEMI id of a project with no Eagle id', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const PROJECT_ID = '7d1e2f40-0000-4000-8000-0000000000aa';
  const native = fields => ({ container: 'projects', id: PROJECT_ID, name: 'Sunny Ridge', sourceSystem: 'demi', ...fields });
  const publish = () => updateDomain.create(ctxFor(['sysadmin']),
    { projectId: PROJECT_ID, headline: 'Open house', status: 'published' });

  for (const [what, project, isPublic] of [
    ['public', { read: PUBLIC_ACL }, true],
    ['private', { read: PRIVATE_ACL }, false],
    ['sealed', { read: ['compliance'], sealedAt: '2026-01-01T00:00:00.000Z' }, false]
  ]) {
    await t.test(`a ${what} project is accepted and its read is the ceiling`, async () => {
      const store = mirrorStore(t, [native(project)]);

      const result = await publish();

      assert.strictEqual(result.status, 'ok', JSON.stringify(result));
      const [row] = store.rows('updates');
      assert.strictEqual(row.projectId, PROJECT_ID);
      assert.strictEqual(row.isPublished, isPublic);
      assert.strictEqual(row.read.includes('public'), isPublic);
      assert.strictEqual(row.read.includes('staff'), what !== 'sealed');
    });
  }

  await t.test('an id no project or notification holds is refused', async () => {
    mirrorStore(t, []);
    assert.deepStrictEqual((await publish()).fields, { projectId: 'must name a project or notification' });
  });
});

test('readParent — which record an id names', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const project = { container: 'projects', ...storedProject() };

  await t.test('a project by either of its ids', async () => {
    mirrorStore(t, [project]);
    for (const id of [PROJECT_EAGLE_ID, '207']) assert.strictEqual((await readParent(id)).id, '207');
  });

  await t.test('a notification over a project that shares its id', async () => {
    mirrorStore(t, [project, { container: 'notifications', id: PROJECT_EAGLE_ID, read: PRIVATE_ACL }]);
    const parent = await readParent(PROJECT_EAGLE_ID);
    assert.deepStrictEqual([parent.kind, parent.read], ['notification', PRIVATE_ACL]);
  });
});

test('updateRead — a legacy open update takes its parent\'s read', async (t) => {
  await t.test('missing read, null status, active: the parent\'s read', () => {
    assert.deepStrictEqual(updateRead(legacy(), PUBLIC_PARENT), ['staff', 'idir', 'public']);
    assert.deepStrictEqual(updateRead(legacy(), PRIVATE_PARENT), PRIVATE_ACL);
  });

  await t.test('a null read and a missing status count as missing', () => {
    assert.deepStrictEqual(updateRead({ active: true }, PUBLIC_PARENT), ['staff', 'idir', 'public']);
    assert.deepStrictEqual(updateRead(legacy({ read: null, status: undefined }), PUBLIC_PARENT),
      ['staff', 'idir', 'public']);
  });

  await t.test('under a parent an Eagle push sealed, the read that parent\'s next push lands', () => {
    const parent = {
      id: '207', read: ['compliance'], doc: { read: ['compliance'], sources: { eagle: { read: ['compliance', 'public'] } } }
    };
    assert.deepStrictEqual(updateRead(legacy(), parent), ['public']);
  });

  await t.test('no parent, nothing to inherit', () => {
    assert.deepStrictEqual(updateRead(legacy(), null), []);
  });
});

test('updateRead — a missing read with a status takes its parent\'s read', async (t) => {
  // eagle-api's status backfill gave these rows `draft`; Eagle staff still see them.
  await t.test('a draft takes its parent\'s read', () => {
    assert.deepStrictEqual(updateRead(legacy({ status: 'draft' }), PUBLIC_PARENT), ['staff', 'idir', 'public']);
    assert.deepStrictEqual(updateRead(legacy({ status: 'draft' }), PRIVATE_PARENT), PRIVATE_ACL);
  });

  await t.test('a status needs no active flag', () => {
    assert.deepStrictEqual(updateRead(legacy({ status: 'draft', active: false }), PUBLIC_PARENT),
      ['staff', 'idir', 'public']);
    assert.deepStrictEqual(updateRead(legacy({ status: 'published', active: undefined }), PUBLIC_PARENT),
      ['staff', 'idir', 'public']);
  });

  await t.test('an archived row stays []: Eagle hides it from staff too', () => {
    assert.strictEqual(inheritsParentRead(legacy({ status: 'archived' })), false);
    assert.deepStrictEqual(updateRead(legacy({ status: 'archived' }), PUBLIC_PARENT), []);
  });

  await t.test('an explicit read with a status is its own, not the parent\'s', () => {
    assert.deepStrictEqual(updateRead(legacy({ status: 'draft', read: ['sysadmin', 'staff'] }), PUBLIC_PARENT),
      ['sysadmin', 'staff']);
  });

  await t.test('no parent, nothing to inherit', () => {
    assert.deepStrictEqual(updateRead(legacy({ status: 'draft' }), null), []);
  });
});

test('updateRead — an empty read beside a status counts as no read', async (t) => {
  await t.test('an active draft with read [] takes its parent\'s read', () => {
    const draft = legacy({ status: 'draft', read: [] });
    assert.strictEqual(inheritsParentRead(draft), true);
    assert.deepStrictEqual(updateRead(draft, PUBLIC_PARENT), ['staff', 'idir', 'public']);
    assert.deepStrictEqual(updateRead(draft, PRIVATE_PARENT), PRIVATE_ACL);
  });

  await t.test('an inactive draft with read [] still takes it: a status needs no active flag', () => {
    assert.deepStrictEqual(updateRead(legacy({ status: 'draft', active: false, read: [] }), PUBLIC_PARENT),
      ['staff', 'idir', 'public']);
  });

  await t.test('a published row with read [] takes it, as a missing read does', () => {
    assert.deepStrictEqual(updateRead(legacy({ status: 'published', read: [] }), PUBLIC_PARENT),
      ['staff', 'idir', 'public']);
  });

  await t.test('with no status, read [] is a read: it stays [], active or not', () => {
    assert.strictEqual(inheritsParentRead(legacy({ read: [] })), false);
    assert.deepStrictEqual(updateRead(legacy({ read: [] }), PUBLIC_PARENT), []);
    assert.strictEqual(inheritsParentRead(legacy({ read: [], active: false })), false);
    assert.deepStrictEqual(updateRead(legacy({ read: [], active: false }), PUBLIC_PARENT), []);
  });

  await t.test('an archived row with read [] stays []', () => {
    assert.deepStrictEqual(updateRead(legacy({ status: 'archived', read: [] }), PUBLIC_PARENT), []);
  });

  await t.test('no parent, nothing to inherit', () => {
    assert.deepStrictEqual(updateRead(legacy({ status: 'draft', read: [] }), null), []);
  });
});

test('updateRead — every other update keeps today\'s rule', async (t) => {
  await t.test('missing read on an inactive row stays []', () => {
    assert.deepStrictEqual(updateRead(legacy({ active: false }), PUBLIC_PARENT), []);
    assert.deepStrictEqual(updateRead(legacy({ active: undefined }), PUBLIC_PARENT), []);
  });

  await t.test('a non-empty read is its own, and still capped by the parent', () => {
    assert.deepStrictEqual(updateRead(legacy({ read: PUBLIC_ACL }), PUBLIC_PARENT), PUBLIC_ACL);
    assert.deepStrictEqual(updateRead(legacy({ read: PUBLIC_ACL }), PRIVATE_PARENT), ['staff']);
    assert.deepStrictEqual(updateRead(legacy({ read: ['sysadmin'] }), PUBLIC_PARENT), ['sysadmin']);
  });

  await t.test('a read that is not a list is not missing: stored as [], never widened', () => {
    assert.strictEqual(inheritsParentRead(legacy({ read: 'public' })), false);
    assert.deepStrictEqual(updateRead(legacy({ read: 'public' }), PUBLIC_PARENT), []);
  });
});

test('readUnder — an Eagle read with no ladder token is never opened to team', async (t) => {
  for (const parent of [['team'], ['sysadmin'], [], ['project-team'], ['staff'], ['staff', 'idir', 'public']]) {
    await t.test(`under parent ${JSON.stringify(parent)} it stays ['sysadmin']`, () => {
      assert.deepStrictEqual(readUnder(['sysadmin'], { read: parent }), ['sysadmin']);
    });
  }

  await t.test('a ladder read above its parent is capped', () => {
    assert.deepStrictEqual(readUnder(['sysadmin', 'public'], { read: ['staff'] }), ['staff']);
  });

  await t.test('a read with no ladder token keeps only the names its parent admits', () => {
    assert.deepStrictEqual(readUnder(['sysadmin', 'inspector'], { read: ['sysadmin'] }), ['sysadmin']);
    assert.deepStrictEqual(readUnder(['sysadmin', 'inspector'], { read: ['staff'] }), ['sysadmin']);
    assert.deepStrictEqual(readUnder(['sysadmin', 'inspector'], { read: ['staff', 'idir', 'public'] }),
      ['sysadmin', 'inspector'], 'a public parent admits every caller');
  });

  await t.test('a ladder read under a parent with no ladder token keeps only its privileged names', () => {
    assert.deepStrictEqual(readUnder(['team'], { read: ['sysadmin', 'inspector'] }), ['sysadmin']);
  });

  await t.test('[] stays [] under an unsealed parent', () => {
    assert.deepStrictEqual(readUnder([], { read: ['sysadmin'] }), []);
  });

  await t.test('an empty read under a sealed parent is sealed, as before', () => {
    assert.deepStrictEqual(readUnder([], { read: ['compliance'], doc: { sealedAt: 'x' } }), ['compliance']);
  });
});
