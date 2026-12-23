'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { seed } = require('../../src/scripts/seed-nosql');
const { NOW, stubSources, makeRepos, track } = require('../helpers/seed-fixtures');

test('a live seed lists the projects, native ones too, whose CAC has a missing or blank email', async () => {
  const stored = {
    207: { id: '207', projectCAC: true, cacEmail: 'cac@example.com' },
    373: { id: '373', projectCAC: true }
  };
  const native = { id: '1234', trackProjectId: 1234, sourceSystem: 'track', sources: {}, name: 'Native One',
    read: ['public', 'staff'], projectCAC: true, cacEmail: '  ' };
  const { repos } = makeRepos();
  repos.projects.getById = async (access, id) => stored[id] || null;
  repos.projects.listNative = async () => [native];
  const sources = {
    ...stubSources,
    loadTrackProjects: () => [...track, { ...track[0], track_project_id: 1234, epic_guid: null, name: 'Native One' }]
  };

  const summary = await seed(['--live', '--only', 'projects'], { sources, repos, now: NOW, cosmosReady: true });

  assert.strictEqual(summary.stages.projects.nativeKept, 1, 'the native row is kept, not rebuilt');
  assert.deepStrictEqual(summary.stages.projects.cacNoEmail.sort(), ['1234', '373']);
});
