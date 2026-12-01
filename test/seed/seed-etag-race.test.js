'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { seed } = require('../../src/scripts/seed-nosql');
const cosmos = require('../../src/db/cosmos-nosql');
const documentsRepo = require('../../src/repositories/documents');
const { mirrorStore } = require('../helpers/mirror-store');
const { NOW, stubSources, makeRepos } = require('../helpers/seed-fixtures');

// Real documents repository over the mirror; `editsOnRead` staff edits land on doc1 right after
// each of the seeder's partition reads, so its write races them.
async function seedRacingEdits(t, editsOnRead) {
  const store = mirrorStore(t, [
    { container: 'documents', id: 'doc1', projectId: '207', read: ['public', 'project-team'], pdfTitle: { title: 'Old' } }
  ]);
  const { repos } = makeRepos();
  const edits = [...editsOnRead];
  repos.documents = {
    ...documentsRepo,
    extractionRowsForProject: async (access, projectId) => {
      const rows = await documentsRepo.extractionRowsForProject(access, projectId);
      const title = projectId === '207' && edits.shift();
      if (title) await cosmos.patch('documents', 'doc1', '207', [{ op: 'set', path: '/pdfTitle', value: { title } }]);
      return rows;
    }
  };
  const summary = await seed(['--live', '--only', 'projects,documents'],
    { sources: stubSources, repos, now: NOW, cosmosReady: true });
  return { summary, doc1: store.rows('documents').find(row => row.id === 'doc1') };
}

test('a document edited after the seeder read it keeps the edit and is written once re-read', async (t) => {
  const { summary, doc1 } = await seedRacingEdits(t, ['Staff']);

  assert.deepStrictEqual(doc1.pdfTitle, { title: 'Staff' });
  assert.strictEqual(doc1.sourceSystem, 'eagle', 'the seeded row landed on the retry');
  assert.strictEqual(summary.stages.documents.writeFailed, 0);
});

test('a document still changing on the retry is left as it is and counted failed', async (t) => {
  const { summary, doc1 } = await seedRacingEdits(t, ['Staff', 'Staff again']);

  assert.deepStrictEqual(doc1.pdfTitle, { title: 'Staff again' });
  assert.strictEqual(summary.stages.documents.writeFailed, 1);
});
