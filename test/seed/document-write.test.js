'use strict';

process.env.NODE_ENV = 'test';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert');

const { seed } = require('../../src/scripts/seed-nosql');
const cosmos = require('../../src/db/cosmos-nosql');
const documentsRepo = require('../../src/repositories/documents');
const projectsRepo = require('../../src/repositories/projects');
const { logger } = require('../../src/utils/logger');
const { mirrorStore } = require('../helpers/mirror-store');
const { NOW, stubSources, makeRepos } = require('../helpers/seed-fixtures');

const OWNED = {
  container: 'documents', id: 'doc1', projectId: '207', sourceSystem: 'demi', syncVersion: 3,
  read: ['staff'], displayName: 'Staff title'
};

/** Eagle's own row at level 0, its Eagle copy public in the feed. */
const SEALED = { ...OWNED, sourceSystem: 'eagle', eagleId: 'doc1', read: ['compliance'], levelHeldAt: NOW, contentExtracted: true };

/**
 * A live seed of doc1 and doc2 over `stored` and its project at `projectRead`, on the real documents
 * repository with `over` replaced.
 */
async function reseed(t, stored, over = {}, projectRead = ['public']) {
  const store = mirrorStore(t, [stored, { container: 'projects', id: '207', read: projectRead }]);
  const { repos } = makeRepos();
  repos.documents = { ...documentsRepo, ...over };
  repos.projects.getById = projectsRepo.getById;
  const summary = await seed(['--live', '--only', 'documents'], { sources: stubSources, repos, now: NOW, cosmosReady: true });
  return { store, summary, documents: summary.stages.documents };
}

const countsOf = ({ built, written, demiOwned, sealedKept }) => ({ built, written, demiOwned, sealedKept });
const LOST_WRITE = { bulkUpsertForProject: async () => ({ succeeded: 0, failed: 0, statusCounts: {} }) };

test('a re-seed leaves a document DEMI took over as staff saved it', async (t) => {
  const { store, summary, documents } = await reseed(t, OWNED);

  const doc1 = store.rows('documents').find(row => row.id === 'doc1');
  assert.deepStrictEqual([doc1.sourceSystem, doc1.displayName, doc1._etag], ['demi', 'Staff title', '"m1"']);
  assert.deepStrictEqual(countsOf(documents), { built: 2, written: 1, demiOwned: 1, sealedKept: 0 });
  assert.deepStrictEqual(summary.failures, []);
});

const OWNED_OUT_OF_REACH = {
  'a document DEMI created, in the feed under the Eagle id sync-out minted':
    { id: 'b7e1c0de-0000-4000-8000-000000000001', eagleId: 'doc1', syncOut: { eagle: { mintedId: 'doc1', sentVersion: 3 } } },
  'a document DEMI took over under another project than the feed names': { eagleId: 'doc1', projectId: '373' },
  'a sealed document DEMI owns': { read: ['compliance'] }
};

for (const [name, fields] of Object.entries(OWNED_OUT_OF_REACH)) {
  test(`a re-seed writes no Eagle row for ${name}`, async (t) => {
    const { container: _container, ...stored } = { ...OWNED, ...fields };
    const { store, summary, documents } = await reseed(t, { ...OWNED, ...fields });

    assert.deepStrictEqual(store.rows('documents').filter(row => row.id !== 'doc2'), [{ ...stored, _etag: '"m1"' }]);
    assert.deepStrictEqual(countsOf(documents), { built: 2, written: 1, demiOwned: 1, sealedKept: 0 });
    assert.deepStrictEqual(summary.failures, []);
  });
}

for (const [state, projectRead] of Object.entries({ sealed: ['compliance'], public: ['public'] })) {
  test(`a re-seed leaves a sealed document Eagle owns as stored, its project ${state}`, async (t) => {
    const warn = t.mock.method(logger, 'warn', () => {});
    const { container: _container, ...stored } = SEALED;
    const { store, summary, documents } = await reseed(t, SEALED, {}, projectRead);

    assert.deepStrictEqual(store.rows('documents').find(row => row.id === 'doc1'), { ...stored, _etag: '"m1"' });
    assert.deepStrictEqual(countsOf(documents), { built: 2, written: 1, demiOwned: 0, sealedKept: 1 });
    assert.deepStrictEqual(summary.failures, []);
    assert.deepStrictEqual(warn.mock.calls.map(call => call.arguments),
      [['[seed] 1 sealed documents left as stored; Eagle copy not written', { ids: ['doc1'] }]], 'ids only');
  });
}

for (const [kind, stored] of Object.entries({ 'an owned': OWNED, 'a sealed': SEALED })) {
  test(`a write lost beside ${kind} document still fails the run`, async (t) => {
    const { summary, documents } = await reseed(t, stored, LOST_WRITE);

    assert.strictEqual(documents.written, 0);
    assert.match(summary.failures.join(' '), /document count mismatch: built 2 but only 0 were confirmed written and 1 kept/);
  });
}

/** `method` of the documents repository, with `change` landing on doc1 right after its first answer. */
function changedAfter(method, change) {
  const changes = [[{ op: 'set', ...change }]];
  return {
    [method]: async (...args) => {
      const answer = await documentsRepo[method](...args);
      for (const operations of changes.splice(0)) await cosmos.patch('documents', 'doc1', '207', operations);
      return answer;
    }
  };
}

const TAKEN_OVER = { change: { path: '/sourceSystem', value: 'demi' }, counts: { demiOwned: 1, sealedKept: 0 } };
const RACES = {
  'taken over after the run read the kept ids': { after: 'listSeedKeptIds', ...TAKEN_OVER },
  'taken over after the seed read its project': { after: 'extractionRowsForProject', ...TAKEN_OVER },
  'sealed after the seed read its project':
    { after: 'extractionRowsForProject', change: { path: '/read', value: ['compliance'] }, counts: { demiOwned: 0, sealedKept: 1 } }
};

for (const [name, { after, change, counts }] of Object.entries(RACES)) {
  test(`a document ${name} is kept and counted so`, async (t) => {
    const { store, summary, documents } = await reseed(t, { ...OWNED, sourceSystem: 'eagle' }, changedAfter(after, change));

    const doc1 = store.rows('documents').find(row => row.id === 'doc1');
    assert.deepStrictEqual([doc1[change.path.slice(1)], doc1.displayName], [change.value, 'Staff title']);
    assert.deepStrictEqual(countsOf(documents), { built: 2, written: 1, ...counts });
    assert.deepStrictEqual(summary.failures, []);
  });
}

for (const [kind, kept] of Object.entries({ 'DEMI then took over': OWNED, 'then sealed': SEALED })) {
  test(`a reconcile deletes only the old row of a moved document ${kind}`, t => reconcilesOldRowOnly(t, kept));
}

async function reconcilesOldRowOnly(t, kept) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'demi-reconcile-'));
  process.env.RECONCILE_LOG = path.join(logDir, 'owned.ndjson');
  t.after(() => {
    delete process.env.RECONCILE_LOG;
    fs.rmSync(logDir, { recursive: true, force: true });
  });
  const old = { id: 'doc1', projectId: 'old-parent' };
  mirrorStore(t, [kept, { container: 'documents', ...old, sourceSystem: 'eagle', read: ['public'] }]);
  const { repos } = makeRepos();
  const deleted = [];
  const purged = [];
  repos.documents = {
    ...documentsRepo,
    // The old copy and doc2; neither kept row is in the delete stage's list.
    countSeededIds: async () => 2,
    deleteById: async (id, projectId) => { deleted.push({ id, projectId }); return true; }
  };
  for (const list of ['listEagleOnlyIds', 'listWithEagleId']) repos.projects[list] = async () => [];
  for (const count of ['countEagleOnlyIds', 'countWithEagleId']) repos.projects[count] = async () => 0;
  const withTotal = fetch => async (...args) => {
    const items = await fetch();
    args.at(-1).onTotal(items.length);
    return items;
  };

  const summary = await seed(['--live', '--reconcile', '--only', 'projects,documents'], {
    sources: {
      ...stubSources, fetchEagleProjects: withTotal(stubSources.fetchEagleProjects),
      fetchAllPages: withTotal(stubSources.fetchAllPages), eagleRowLive: async () => true
    },
    repos, purge: { purgeDocument: async (row) => { purged.push(row); } }, audit: { auditEvent: () => {} },
    now: NOW, cosmosReady: true, searchReady: true
  });

  assert.deepStrictEqual(summary.failures, []);
  assert.deepStrictEqual(deleted, [old]);
  assert.deepStrictEqual(purged, [], 'the chunks and index entry belong to the kept row');
}
