'use strict';

// `readLevel` is derived on the response only, so a row read and PUT back carries it. Each PUT must
// save as usual and store no `readLevel` key.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { useConfig } = require('../../helpers/use-config');
const { send } = require('../../helpers/with-server');
const projects = require('../../../src/repositories/projects');
const documents = require('../../../src/repositories/documents');
const lists = require('../../../src/repositories/lists');
const notifications = require('../../../src/repositories/notifications');
const commentPeriods = require('../../../src/repositories/comment-periods');
const comments = require('../../../src/repositories/comments');
const updates = require('../../../src/repositories/updates');
const updateParent = require('../../../src/helpers/update-parent');
const users = require('../../../src/repositories/users');

const STAFF = ['staff'];
const STAFF_READ = ['staff', 'sysadmin'];
const PUBLIC_READ = ['public', 'staff', 'sysadmin'];
const PROJECT_ID = '5c1f7a3e9b1d2c0012340001';

/** Stage `stored` in `repo` and return the rows its `upsert` receives. */
function fakeRepo(t, repo, stored) {
  const written = [];
  t.mock.method(repo, 'getById', async (access, id) => id === stored.id ? structuredClone(stored) : null);
  t.mock.method(repo, 'upsert', async (row) => { written.push(row); return { ...row, _etag: 'e2' }; });
  return written;
}

const ROUTES = [
  {
    path: '/projects/412', body: { name: 'Renamed Mine' },
    stage: t => fakeRepo(t, projects,
      { id: '412', trackProjectId: 412, name: 'Example Gold Mine', read: PUBLIC_READ, isPublished: true })
  },
  {
    path: '/documents/d1', body: { description: 'edited' },
    stage: t => fakeRepo(t, documents,
      { id: 'd1', projectId: '412', displayName: 'Appendix 2', read: PUBLIC_READ, isPublished: true })
  },
  {
    path: '/organizations/o1', body: { city: 'Nelson' },
    stage: t => fakeRepo(t, lists,
      { id: 'o1', kind: 'Organization', sourceSystem: 'eagle', name: 'Acme Mining', read: PUBLIC_READ, isPublished: true, _etag: 'e1' })
  },
  {
    path: '/notifications/n1', body: { name: 'Mine' },
    stage: t => fakeRepo(t, notifications,
      { id: 'n1', sourceSystem: 'eagle', name: 'Mine expansion', region: 'Kootenay', pcp: 'none', read: STAFF_READ, isPublished: false, _etag: 'e1' })
  },
  {
    path: '/comment-periods/c1', body: { instructions: 'new' },
    stage: (t) => {
      t.mock.method(projects, 'getById', async (access, id) => id === PROJECT_ID ? { id, read: PUBLIC_READ } : null);
      t.mock.method(comments, 'setAclForPeriod', async () => ({ succeeded: 0, failed: 0 }));
      return fakeRepo(t, commentPeriods,
        { id: 'c1', projectId: PROJECT_ID, sourceSystem: 'eagle', instructions: 'old', read: STAFF_READ, isPublished: false, _etag: 'e1' });
    }
  },
  {
    path: '/updates/u1', body: { headline: 'Open house moved' },
    stage: (t) => {
      t.mock.method(updateParent, 'readParent', async (eagleId) =>
        eagleId === PROJECT_ID ? { id: 'p-1', kind: 'project', read: PUBLIC_READ } : null);
      t.mock.method(documents, 'listByIdsUnscoped', async () => []);
      return fakeRepo(t, updates, {
        id: 'u1', projectId: PROJECT_ID, headline: 'Site work begins', status: 'draft', active: false, pinned: false,
        publishDate: '2024-01-01T00:00:00.000Z', dateAdded: '2024-01-01T00:00:00.000Z', attachments: [],
        read: STAFF_READ, isPublished: false, _etag: 'e1'
      });
    }
  },
  {
    path: '/users/a1', body: { firstName: 'Ada', email: 'ada@example.invalid' },
    stage: t => fakeRepo(t, users,
      { id: 'a1', sourceSystem: 'eagle', firstName: 'Ada', email: 'ada@example.invalid', read: STAFF_READ, isPublished: false, _etag: 'e1' })
  }
];

test('a PUT carrying the derived readLevel saves and stores none', async (t) => {
  t.beforeEach((t) => useConfig(t, { keycloakEnabled: false }));
  t.afterEach(() => t.mock.restoreAll());

  for (const route of ROUTES) {
    await t.test(`PUT ${route.path}`, async (t) => {
      const written = route.stage(t);
      const res = await send('PUT', route.path, STAFF, { ...route.body, readLevel: 'staff' });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(written.length, 1);
      assert.strictEqual(Object.hasOwn(written[0], 'readLevel'), false);
    });
  }
});
