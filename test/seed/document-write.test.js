'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { seed } = require('../../src/scripts/seed-nosql');
const documentWrite = require('../../src/seed/document-write');
const documentsRepo = require('../../src/repositories/documents');
const { mirrorStore } = require('../helpers/mirror-store');
const { NOW, stubSources, makeRepos } = require('../helpers/seed-fixtures');

test('a re-seed leaves a document DEMI took over as staff saved it', async (t) => {
  const owned = {
    container: 'documents', id: 'doc1', projectId: '207', sourceSystem: 'demi', syncVersion: 3,
    read: ['staff'], displayName: 'Staff title'
  };
  const store = mirrorStore(t, [owned]);
  const { repos } = makeRepos();
  repos.documents = documentsRepo;
  const build = t.mock.method(documentWrite, 'buildBatch');

  await seed(['--live', '--only', 'projects,documents'], { sources: stubSources, repos, now: NOW, cosmosReady: true });

  const doc1 = store.rows('documents').find(row => row.id === 'doc1');
  assert.deepStrictEqual([doc1.sourceSystem, doc1.displayName, doc1._etag], ['demi', 'Staff title', '"m1"']);
  assert.strictEqual(build.mock.calls.reduce((n, call) => n + call.result.owned, 0), 1);
});
