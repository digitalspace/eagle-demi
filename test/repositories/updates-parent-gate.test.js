'use strict';

/**
 * The Update parent gate's own costs: the list gate's parent rows are cached per process and
 * dropped when a parent's read moves here, and a point read checks its one parent, not the scan.
 */

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const updates = require('../../src/repositories/updates');
const notifications = require('../../src/repositories/notifications');
const { resolveAccess } = require('../../src/helpers/access-sql');
const { setAclForProject } = require('../../src/helpers/update-acl');
const { updatesIndexAcl } = require('../../src/search/native-index');
const notificationController = require('../../src/controllers/nosql/notification');
const { parentProject, parentNotification } = require('../helpers/update-parents');

const PUBLIC = ['staff', 'idir', 'public'];
const PRIVATE = ['staff'];
const anonymous = () => resolveAccess({});

/** Serve the parent scans from `store` and count them by container. */
function scans(t, store) {
  const seen = { projects: 0, notifications: 0 };
  t.mock.method(cosmos, 'query', async (container) => {
    if (container in seen) seen[container]++;
    return { items: (store[container] || []).slice(), requestCharge: 3 };
  });
  return seen;
}

test('the list gate caches parent rows per process', async (t) => {
  t.beforeEach(() => updates.forgetParents());
  t.afterEach(() => t.mock.restoreAll());

  await t.test('a second request, from another caller, reads no parent again', async () => {
    const seen = scans(t, { projects: [{ id: '208', eagleId: 'e-private', read: PRIVATE }] });

    assert.deepStrictEqual(await updates.hiddenParentIds(anonymous()), ['e-private', '208']);
    assert.deepStrictEqual(await updates.hiddenParentIds(resolveAccess({})), ['e-private', '208']);

    assert.deepStrictEqual(seen, { projects: 1, notifications: 1 });
  });

  await t.test('and reads them again once the TTL has passed', async () => {
    const seen = scans(t, {});
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);

    await updates.hiddenParentIds(anonymous());
    now += 59_000;
    await updates.hiddenParentIds(anonymous());
    assert.strictEqual(seen.projects, 1, 'still fresh at 59 s');
    now += 2_000;
    await updates.hiddenParentIds(anonymous());
    assert.strictEqual(seen.projects, 2);
  });

  await t.test('a project cascade drops the cache, so a publish shows at once', async () => {
    const store = { projects: [{ id: '208', eagleId: 'e-proj', read: PRIVATE }] };
    scans(t, store);
    assert.deepStrictEqual(await updates.hiddenParentIds(anonymous()), ['e-proj', '208']);

    store.projects = [{ id: '208', eagleId: 'e-proj', read: PUBLIC }];
    parentNotification(t, null);
    t.mock.method(cosmos, 'bulkVerified', async () => ({ succeeded: 0, failed: 0, statusCounts: {}, requestCharge: 0 }));
    await setAclForProject('e-proj', PUBLIC);

    assert.deepStrictEqual(await updates.hiddenParentIds(anonymous()), []);
  });

  await t.test('a notification push drops the cache, so an unpublish hides at once', async () => {
    const store = { notifications: [{ id: 'e-note', read: PUBLIC }] };
    scans(t, store);
    assert.deepStrictEqual(await updates.hiddenParentIds(anonymous()), []);

    store.notifications = [{ id: 'e-note', read: PRIVATE }];
    t.mock.method(notifications, 'readForWrite', async () => null);
    t.mock.method(notifications, 'upsert', async (item) => item);
    await notificationController.mirrorFromEagle('e-note', { _id: 'e-note', name: 'Quarry', read: ['staff'] });

    assert.deepStrictEqual(await updates.hiddenParentIds(anonymous()), ['e-note']);
  });

  await t.test('a public DEMI-created notification wins its Eagle id over a private project, which keeps its DEMI id hidden', async () => {
    scans(t, {
      projects: [{ id: '353', eagleId: 'e-note', read: PRIVATE }],
      notifications: [{ id: 'n-1', eagleId: 'e-note', read: PUBLIC }]
    });

    assert.deepStrictEqual(await updates.hiddenParentIds(anonymous()), ['353']);
  });

  await t.test('a closed notification does not hide the Eagle id a public one is stored under', async () => {
    scans(t, { notifications: [{ id: 'n-1', eagleId: 'e-note', read: PRIVATE }, { id: 'e-note', eagleId: 'e-note', read: PUBLIC }] });

    assert.deepStrictEqual(await updates.hiddenParentIds(anonymous()), ['n-1']);
  });

  await t.test('a failed read is not cached', async () => {
    let calls = 0;
    t.mock.method(cosmos, 'query', async () => {
      calls++;
      if (calls <= 2) throw new Error('cosmos down');
      return { items: [], requestCharge: 0 };
    });

    await assert.rejects(updates.hiddenParentIds(anonymous()), /cosmos down/);
    assert.deepStrictEqual(await updates.hiddenParentIds(anonymous()), []);
  });
});

test('a point read checks its own parent, not the scan', async (t) => {
  t.beforeEach(() => updates.forgetParents());
  t.afterEach(() => t.mock.restoreAll());

  const row = { id: 'u1', projectId: 'e-parent', read: PUBLIC, isPublished: true };

  /** One stored Update; any whole-container parent scan fails the case. */
  function stored(t) {
    t.mock.method(cosmos, 'readItem', async (container, id) => (container === updates.CONTAINER && id === 'u1' ? { ...row } : null));
    t.mock.method(cosmos, 'query', async (container, spec) => {
      if (!/ WHERE c\.eagleId = @eagleId /.test(spec.query)) throw new Error(`scanned ${container}`);
      return { items: [] };
    });
  }

  await t.test('under a public project, the row', async () => {
    stored(t);
    parentProject(t, { id: '207', eagleId: 'e-parent', read: PUBLIC });
    parentNotification(t, null);

    assert.strictEqual((await updates.getById(anonymous(), 'u1')).id, 'u1');
  });

  await t.test('under an unpublished project, nothing', async () => {
    stored(t);
    parentProject(t, { id: '207', eagleId: 'e-parent', read: PRIVATE });
    parentNotification(t, null);

    assert.strictEqual(await updates.getById(anonymous(), 'u1'), null);
  });

  await t.test('under a sealed notification sharing its id with a public project, nothing', async () => {
    stored(t);
    parentProject(t, { id: '353', eagleId: 'e-parent', read: PUBLIC });
    parentNotification(t, { id: 'e-parent', read: ['compliance'] });

    assert.strictEqual(await updates.getById(anonymous(), 'u1'), null);
  });

  await t.test('under a parent DEMI does not hold, the row, as the list gate answers', async () => {
    stored(t);
    parentProject(t, null);
    parentNotification(t, null);

    assert.strictEqual((await updates.getById(anonymous(), 'u1')).id, 'u1');
  });
});

const SEALED = ['compliance'];
const TEAM = ['sysadmin', 'team'];
const memberOf = (id) => resolveAccess({ user: { realm_access: { roles: [`project:${id}`] } } });

/** Serve `projects` and `posts`; the updates query applies the parent gate's one parameter. */
function served(t, projects, posts) {
  const valuesOf = (spec, prefix) => spec.parameters.filter(p => p.name.startsWith(prefix)).map(p => p.value);
  const rowsOf = {
    projects(spec) {
      if (/@eagleId/.test(spec.query)) return projects.filter(p => valuesOf(spec, '@eagleId').includes(p.eagleId));
      return /@pid0/.test(spec.query) ? projects.filter(p => valuesOf(spec, '@pid').includes(p.id)) : projects;
    },
    updates(spec) {
      if (!spec.query.includes('NOT ARRAY_CONTAINS(@hiddenParents, c.projectId)')) return posts;
      const [hidden] = valuesOf(spec, '@hiddenParents');
      return posts.filter(p => !hidden.includes(p.projectId));
    }
  };
  t.mock.method(cosmos, 'query', async (container, spec) => ({ items: rowsOf[container] ? rowsOf[container](spec) : [], requestCharge: 0 }));
  t.mock.method(cosmos, 'readItem', async (container, id) => (container === 'updates' && posts.find(p => p.id === id)) || null);
}

/** Post ids by surface: `GET /updates`, the feed's strip, and the index filter's hidden-parent term. */
async function shown(access, posts) {
  const idsOf = rows => [...new Set(rows.map(row => row.id))];
  const { filter } = await updatesIndexAcl(access);
  const hidden = /not search\.in\(projectId, '([^']*)', ','\)/.exec(filter)?.[1].split(',') || [];
  return {
    list: idsOf(await updates.nativeRepository.list(access, { criteria: [], pageNum: 0, pageSize: 10 })),
    feed: idsOf(await updates.listTop(access)),
    index: idsOf(posts.filter(p => !hidden.includes(p.projectId)))
  };
}

test('a public post stored under its project\'s DEMI id', async (t) => {
  t.beforeEach(() => updates.forgetParents());
  t.afterEach(() => t.mock.restoreAll());

  // Its own read is still public: the gate alone must hide it.
  const posts = [
    { id: 'u-own', projectId: '300', read: PUBLIC },
    { id: 'u-other', projectId: '301', read: PUBLIC }
  ];
  const everywhere = ids => ({ list: ids, feed: ids, index: ids });

  for (const [named, eagleId] of [['with no Eagle id', undefined], ['given an Eagle id since', 'e-300']]) {
    for (const [state, read, expected] of [
      ['unpublished', PRIVATE, ['u-other']],
      ['sealed', SEALED, ['u-other']],
      ['published', PUBLIC, ['u-own', 'u-other']]
    ]) {
      await t.test(`${state} project ${named}: ${expected.join(' and ')} shown`, async () => {
        served(t, [{ id: '300', eagleId, read }, { id: '301', read: PUBLIC }], posts);

        assert.deepStrictEqual(await shown(anonymous(), posts), everywhere(expected));
      });
    }
  }
});

test('a team-level post under a DEMI id is its own team\'s', async (t) => {
  t.beforeEach(() => updates.forgetParents());
  t.afterEach(() => t.mock.restoreAll());

  const posts = [{ id: 'u-team', projectId: '300', read: TEAM }];
  const projects = [{ id: '300', read: TEAM }, { id: '301', read: TEAM }];

  await t.test('a member of the project sees it, in the point read, the list and the index', async () => {
    served(t, projects, posts);

    assert.strictEqual((await updates.getById(memberOf('300'), 'u-team'))?.id, 'u-team');
    assert.deepStrictEqual((await shown(memberOf('300'), posts)).list, ['u-team']);
    assert.match((await updatesIndexAcl(memberOf('300'))).filter, /r eq 'team'\) and search\.in\(projectId, '300', ','\)/);
  });

  await t.test('nobody else does', async () => {
    served(t, projects, posts);

    for (const other of [memberOf('301'), anonymous()]) {
      assert.strictEqual(await updates.getById(other, 'u-team'), null);
      assert.deepStrictEqual(await shown(other, posts), { list: [], feed: [], index: [] });
    }
  });
});
