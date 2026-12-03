'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { seed } = require('../../src/scripts/seed-nosql');
const { NOW, stubSources, makeRepos } = require('../helpers/seed-fixtures');

test('a live seed lists the projects whose CAC has a blank email', async () => {
  const stored = {
    207: { id: '207', projectCAC: true, cacEmail: '  ' },
    373: { id: '373', projectCAC: true, cacEmail: 'cac@example.com' }
  };
  const { repos } = makeRepos();
  repos.projects.getById = async (access, id) => stored[id] || null;

  const summary = await seed(['--live', '--only', 'projects'],
    { sources: stubSources, repos, now: NOW, cosmosReady: true });

  assert.deepStrictEqual(summary.stages.projects.cacNoEmail, ['207']);
});
