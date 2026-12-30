'use strict';

// An Eagle-only project keeps its documents in partition `eagle-<id>`; once Track matches it, they move to the Track row.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { seed } = require('../../src/scripts/seed-nosql');
const documentsRepo = require('../../src/repositories/documents');
const { NOW, stubSources, makeRepos, matchedGuid, eagleDoc } = require('../helpers/seed-fixtures');

const TWIN = `eagle-${matchedGuid}`;
const TRACK_ROW = '207';

const storedDoc = (projectId, title) => ({
  id: 'doc1', projectId, _etag: `etag-${projectId}`, contentExtracted: true, pdfTitle: { title }
});

/** Seeds one Eagle document of the matched project over the stored rows, given per partition. */
async function seedOver(storedByPartition) {
  const { written, repos } = makeRepos();
  repos.documents.extractionRowsForProject = async (_access, projectId) => storedByPartition[projectId] || [];
  repos.documents.pendingRaiseOps = documentsRepo.pendingRaiseOps;
  repos.documents.setParentFieldsPending = async () => ({ status: 'cleared', pendingAt: null });
  const sources = {
    ...stubSources,
    streamEagleDocuments: async (onPage) => {
      // Eagle knows nothing of the extraction, so a kept flag can only come from the stored row.
      await onPage([{ ...eagleDoc('doc1', matchedGuid), contentExtracted: undefined }], 1, 1);
      return { count: 1, total: 1 };
    }
  };
  const summary = await seed(['--live', '--only', 'projects,documents'],
    { sources, repos, now: NOW, cosmosReady: true });
  assert.deepStrictEqual(summary.failures, []);
  const [[partition, [doc]]] = written.documents;
  return { partition, doc, reStamped: written.reStamped };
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
