'use strict';

// Eagle names a notification created in DEMI by its Eagle id, not its row id, so what Eagle files under it must
// hide and show with it all the same, while the push and announce treat it as a parent DEMI does not hold.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const updates = require('../../src/repositories/updates');
const documents = require('../../src/repositories/documents');
const notify = require('../../src/services/notify');
const controller = require('../../src/controllers/nosql/update');
const { announce } = require('../../src/domain/update-announce');
const { updatesIndexAcl } = require('../../src/search/native-index');
const { documentsAcl, chunksAcl } = require('../../src/search/document-query');
const { resolveAccess } = require('../../src/helpers/access-sql');
const { mirrorStore } = require('../helpers/mirror-store');
const { updatesStore } = require('../helpers/updates-store');
const { parentProject } = require('../helpers/update-parents');

const EAGLE_ID = '5f0e4a0c3f4b1a0021a1b2c3';
const UPDATE_ID = '5f0e4a0c3f4b1a0021a1b2c4';
const PUBLIC = ['staff', 'idir', 'public'];
const CLOSED = ['staff'];
const NOTIFICATION = { id: 'n-1', eagleId: EAGLE_ID, sourceSystem: 'demi', name: 'Quarry', read: PUBLIC };
const DOCUMENT = { id: 'd-1', projectId: EAGLE_ID, read: PUBLIC, isPublished: true };
const NOW = '2026-01-02T00:00:00.000Z';

const anonymous = () => resolveAccess({});
const bound = (spec, name) => spec.parameters.find(p => p.name === name)?.value || [];

/** A parent scan answers only the fields it selects, as Cosmos does. */
function selected({ query }, row) {
  const fields = query.match(/^SELECT (.+) FROM c$/)[1].split(', ').map(field => field.slice(2));
  return Object.fromEntries(fields.filter(field => field in row).map(field => [field, row[field]]));
}

/** One DEMI-created notification, `more` rows and whatever is pushed. A list or count leaves out what its gate parameter names. */
function stored(t, read, more = []) {
  updates.forgetParents();
  t.after(() => updates.forgetParents());
  const store = mirrorStore(t,
    [{ container: 'notifications', ...NOTIFICATION, read }, { container: 'documents', ...DOCUMENT }, ...more]);
  const lookup = cosmos.query;
  const gates = { updates: '@hiddenParents', documents: '@hiddenNotifications' };
  const run = (container, spec) => {
    const hidden = bound(spec, gates[container]);
    const rows = store.rows(container).filter(row => row.read.includes('public') && !hidden.includes(row.projectId));
    return { items: /COUNT\(1\)/.test(spec.query) ? [rows.length] : rows };
  };
  t.mock.method(cosmos, 'query', async (container, spec, options) => {
    if (container in gates) return run(container, spec);
    if (spec.parameters.length) return lookup(container, spec, options);
    return { items: store.rows(container).map(row => selected(spec, row)) };
  });
  t.mock.method(cosmos, 'queryValue', async (container, spec) => run(container, spec).items[0]);
  return {
    ...store,
    async setRead(next) {
      await cosmos.replace('notifications', 'n-1', 'n-1', { ...store.rows('notifications')[0], read: next });
      updates.forgetParents();
    }
  };
}

const push = () => controller.mirrorFromEagle(UPDATE_ID, {
  _id: UPDATE_ID, project: EAGLE_ID, headline: 'Open house', status: 'published', read: ['public', 'staff'],
  publishDate: '2026-01-01T00:00:00.000Z', dateAdded: '2026-01-01T00:00:00.000Z'
});

const listedIds = async () => (await updates.list(anonymous(), { pageNum: 0, pageSize: 10 })).map(row => row.id);
const byId = async () => (await updates.getById(anonymous(), UPDATE_ID))?.id ?? null;

test('a public Update under the notification\'s Eagle id leaves lists, counts, the index and by id when it closes', async (t) => {
  const store = stored(t, PUBLIC);
  await push();

  assert.deepStrictEqual(await listedIds(), [UPDATE_ID]);
  assert.strictEqual(await updates.count(anonymous()), 1);
  assert.strictEqual(await byId(), UPDATE_ID);
  assert.ok(!(await updatesIndexAcl(anonymous())).filter.includes(EAGLE_ID));

  await store.setRead(CLOSED);

  assert.deepStrictEqual(await listedIds(), []);
  assert.strictEqual(await updates.count(anonymous()), 0);
  assert.strictEqual(await byId(), null);
  assert.ok((await updatesIndexAcl(anonymous())).filter.includes(`not search.in(projectId, 'n-1,${EAGLE_ID}', ',')`));
});

test('a public Update pushed while the notification is closed shows once it opens', async (t) => {
  const store = stored(t, CLOSED);
  await push();
  assert.deepStrictEqual(await listedIds(), []);

  await store.setRead(PUBLIC);

  assert.deepStrictEqual(await listedIds(), [UPDATE_ID]);
  assert.strictEqual(await byId(), UPDATE_ID);
});

/** A public Update, and a project carrying the notification's Eagle id. */
const sharedWithProject = read => [
  { container: 'projects', id: '353', eagleId: EAGLE_ID, read },
  { container: 'updates', id: UPDATE_ID, projectId: EAGLE_ID, read: PUBLIC, isPublished: true }
];

test('a closed notification hides the Update in lists and by id though a public project shares its Eagle id', async (t) => {
  stored(t, CLOSED, sharedWithProject(PUBLIC));

  assert.deepStrictEqual(await listedIds(), []);
  assert.strictEqual(await byId(), null);
});

test('a public notification shows the Update in lists and by id though a closed project shares its Eagle id', async (t) => {
  stored(t, PUBLIC, sharedWithProject(CLOSED));

  assert.deepStrictEqual(await listedIds(), [UPDATE_ID]);
  assert.strictEqual(await byId(), UPDATE_ID);
});

test('a document and a chunk under the notification\'s Eagle id hide when it closes', async (t) => {
  const store = stored(t, PUBLIC);

  assert.strictEqual(await documents.countVisible(anonymous(), {}), 1);
  assert.ok(!(await documentsAcl(anonymous())).filter.includes(EAGLE_ID));
  assert.ok(!(await chunksAcl(anonymous())).filter.includes(EAGLE_ID));

  await store.setRead(CLOSED);

  const gate = `(not search.in(projectId, 'n-1,${EAGLE_ID}', ','))`;
  assert.strictEqual(await documents.countVisible(anonymous(), {}), 0);
  assert.ok((await documentsAcl(anonymous())).filter.includes(gate));
  assert.ok((await chunksAcl(anonymous())).filter.includes(gate));
});

test('announce skips an Update under the Eagle id of a public notification and emails nobody', async (t) => {
  const update = {
    id: UPDATE_ID, projectId: EAGLE_ID, headline: 'Open house', read: PUBLIC, isPublished: true, status: 'published',
    publishDate: '2026-01-01T00:00:00.000Z', notifiedAt: null, notifyAttempts: 0
  };
  const { row } = updatesStore(t, [update, NOTIFICATION]);
  parentProject(t, null);
  t.mock.method(notify, 'configured', () => true);
  const sent = t.mock.method(notify, 'updatePublished', async () => notify.OUTCOME.SENT);

  await announce(update, null, NOW);

  assert.strictEqual(sent.mock.callCount(), 0);
  assert.strictEqual(row(UPDATE_ID).notifySkipReason, 'parent-missing');
  assert.strictEqual(row(UPDATE_ID).notifiedAt, null);
});
