'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { seed } = require('../../src/scripts/seed-nosql');
const cosmos = require('../../src/db/cosmos-nosql');
const documentsRepo = require('../../src/repositories/documents');
const { mirrorStore } = require('../helpers/mirror-store');
const { NOW, stubSources, makeRepos, eagleDoc, matchedGuid } = require('../helpers/seed-fixtures');

// Real documents repository over the mirror; `editsOnRead` staff edits land on doc1 right after
// each of the seeder's partition reads, so its write races them.
async function seedRacingEdits(t, editsOnRead, { stored = {}, sources = stubSources } = {}) {
  const store = mirrorStore(t, [{
    container: 'documents', id: 'doc1', projectId: '207', read: ['public', 'project-team'], pdfTitle: { title: 'Old' },
    ...stored
  }]);
  const { repos, written } = makeRepos();
  const edits = [...editsOnRead];
  repos.documents = {
    ...documentsRepo,
    // Its patch condition is beyond the mirror; the clear is not what these tests check.
    setParentFieldsPending: async () => ({ status: 'cleared', pendingAt: null }),
    extractionRowsForProject: async (access, projectId) => {
      const rows = await documentsRepo.extractionRowsForProject(access, projectId);
      const title = projectId === '207' && edits.shift();
      if (title) await cosmos.patch('documents', 'doc1', '207', [{ op: 'set', path: '/pdfTitle', value: { title } }]);
      return rows;
    }
  };
  const summary = await seed(['--live', '--only', 'projects,documents'],
    { sources, repos, now: NOW, cosmosReady: true });
  return { summary, written, doc1: store.rows('documents').find(row => row.id === 'doc1') };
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

test('a raced document whose chunk parent fields moved is re-stamped once, from the retry build', async (t) => {
  const { summary, written } = await seedRacingEdits(t, ['Staff'], { stored: { milestoneId: 'm-old' } });

  const stamped = written.reStamped.filter(entry => entry.id === 'doc1');
  assert.deepStrictEqual(stamped.map(entry => entry.doc.pdfTitle), [{ title: 'Staff' }]);
  assert.strictEqual(summary.stages.documents.pendingRaised, 1);
});

// doc1 on two pages of one flush.
const doc1Twice = {
  ...stubSources,
  streamEagleDocuments: async (onPage) => {
    await onPage([eagleDoc('doc1', matchedGuid)], 1, 2);
    await onPage([eagleDoc('doc1', matchedGuid)], 2, 2);
    return { count: 2, total: 2 };
  }
};

test('a document sent twice in one flush is written, not read as an outside edit', async (t) => {
  const { summary, doc1 } = await seedRacingEdits(t, [], { sources: doc1Twice });

  assert.strictEqual(doc1.sourceSystem, 'eagle');
  assert.deepStrictEqual([summary.stages.documents.written, summary.stages.documents.writeFailed], [2, 0]);
  assert.strictEqual(summary.stages.documents.duplicateIds, 1, 'still reported as a duplicate');
});

test('a document sent twice in one flush and raced once counts both copies written, from the retry', async (t) => {
  const { summary, doc1 } = await seedRacingEdits(t, ['Staff'], { sources: doc1Twice });

  assert.deepStrictEqual(doc1.pdfTitle, { title: 'Staff' });
  assert.strictEqual(doc1.sourceSystem, 'eagle', 'the seeded row landed on the retry');
  assert.deepStrictEqual([summary.stages.documents.written, summary.stages.documents.writeFailed], [2, 0]);
});

test('a document sent twice in one flush and raced on the retry too counts both copies failed', async (t) => {
  const { summary, doc1 } = await seedRacingEdits(t, ['Staff', 'Staff again'], { sources: doc1Twice });

  assert.deepStrictEqual(doc1.pdfTitle, { title: 'Staff again' });
  assert.deepStrictEqual([summary.stages.documents.written, summary.stages.documents.writeFailed], [0, 2]);
});
