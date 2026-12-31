'use strict';

// An Eagle-only project keeps its documents in partition `eagle-<id>`; once Track matches it, they move to the Track row.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { seed, FLUSH_THRESHOLD } = require('../../src/scripts/seed-nosql');
const documentsRepo = require('../../src/repositories/documents');
const cosmos = require('../../src/db/cosmos-nosql');
const { mirrorStore } = require('../helpers/mirror-store');
const { NOW, stubSources, makeRepos, matchedGuid, eagleDoc } = require('../helpers/seed-fixtures');

const TWIN = `eagle-${matchedGuid}`;
const TRACK_ROW = '207';

const storedDoc = (projectId, title) => ({
  id: 'doc1', projectId, _etag: `etag-${projectId}`, contentExtracted: true, pdfTitle: { title }
});

/** Seeds pages of the matched project's Eagle documents over the stored rows, given per partition. */
async function seedOver(storedByPartition, pages = [['doc1']]) {
  const { written, repos } = makeRepos();
  const partitionsRead = [];
  repos.documents.extractionRowsForProject = async (_access, projectId) => {
    partitionsRead.push(projectId);
    return storedByPartition[projectId] || [];
  };
  repos.documents.pendingRaiseOps = documentsRepo.pendingRaiseOps;
  repos.documents.setParentFieldsPending = async () => ({ status: 'cleared', pendingAt: null });
  const sources = {
    ...stubSources,
    streamEagleDocuments: async (onPage) => {
      // Eagle knows nothing of the extraction, so a kept flag can only come from the stored row.
      const total = pages.flat().length;
      for (const ids of pages) {
        await onPage(ids.map(id => ({ ...eagleDoc(id, matchedGuid), contentExtracted: undefined })), total, total);
      }
      return { count: total, total };
    }
  };
  const summary = await seed(['--live', '--only', 'projects,documents'],
    { sources, repos, now: NOW, cosmosReady: true });
  assert.deepStrictEqual(summary.failures, []);
  const [[partition, [doc]]] = written.documents;
  return { partition, doc, reStamped: written.reStamped, partitionsRead, batches: written.documents.length };
}

test('a document moved from the eagle-<id> partition to a first-seeded Track row keeps its stored state', async () => {
  const { partition, doc, reStamped } = await seedOver({ [TWIN]: [storedDoc(TWIN, 'Twin title')] });

  assert.strictEqual(partition, TRACK_ROW);
  assert.strictEqual(doc.contentExtracted, true);
  assert.deepStrictEqual(doc.pdfTitle, { title: 'Twin title' });
  assert.deepStrictEqual(reStamped.map(r => [r.id, r.doc.projectId]), [['doc1', TRACK_ROW]]);
});

test('the Track row\'s own copy of a document wins over the one left in the eagle-<id> partition', async () => {
  const { doc, reStamped } = await seedOver({
    [TWIN]: [storedDoc(TWIN, 'Twin title')],
    [TRACK_ROW]: [storedDoc(TRACK_ROW, 'Track title')]
  });

  assert.deepStrictEqual(doc.pdfTitle, { title: 'Track title' });
  assert.deepStrictEqual(reStamped, [], 'its chunks already carry the Track id');
});

test('a project written in several batches has each of its partitions read once, its own first', async () => {
  const page = (name) => Array.from({ length: FLUSH_THRESHOLD }, (_, i) => `${name}${i}`);

  const { partitionsRead, batches } = await seedOver({}, [page('a'), page('b')]);

  assert.strictEqual(batches, 2);
  assert.deepStrictEqual(partitionsRead, [TRACK_ROW, TWIN]);
});

test('a document an Eagle push moves to the Track row between the two partition reads keeps its stored state', async (t) => {
  const stored = { ...storedDoc(TWIN, 'Twin title'), read: ['public'] };
  const store = mirrorStore(t, [{ container: 'documents', ...stored }]);
  const { repos } = makeRepos();
  const moves = [async () => {
    await cosmos.upsert('documents', { ...stored, projectId: TRACK_ROW });
    await cosmos.remove('documents', 'doc1', TWIN);
  }];
  repos.documents = {
    ...documentsRepo,
    // Its patch condition is beyond the mirror; the clear is not what this test checks.
    setParentFieldsPending: async () => ({ status: 'cleared', pendingAt: null }),
    extractionRowsForProject: async (access, projectId) => {
      const rows = await documentsRepo.extractionRowsForProject(access, projectId);
      for (const move of moves.splice(0)) await move();
      return rows;
    }
  };

  const summary = await seed(['--live', '--only', 'projects,documents'],
    { sources: stubSources, repos, now: NOW, cosmosReady: true });

  assert.deepStrictEqual(summary.failures, []);
  const [doc1, ...others] = store.rows('documents').filter(row => row.id === 'doc1');
  assert.deepStrictEqual(others, []);
  assert.deepStrictEqual([doc1.projectId, doc1.contentExtracted, doc1.pdfTitle], [TRACK_ROW, true, { title: 'Twin title' }]);
  assert.strictEqual(doc1.sourceSystem, 'eagle', 'the seeded row landed on the retry');
});
