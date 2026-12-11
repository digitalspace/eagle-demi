'use strict';

// Track's `region_env` lands on the project as `environmentalRegion`, which only staff may read.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const querystring = require('node:querystring');

const audit = require('../../src/utils/audit');
const projectsRepo = require('../../src/repositories/projects');
const projectController = require('../../src/controllers/nosql/project');
const { syncProjects } = require('../../src/scripts/sync-track-run');
const { trackApiToExtract } = require('../../src/seed/sources');
const { mergeTrackProject } = require('../../src/merge/project');
const { mergeEaglePush } = require('../../src/domain/project-push');
const { makeRes } = require('../../src/http/router');
const { mockRes, eagleProject, PROJECT_EAGLE_ID, PUBLIC_ACL } = require('../helpers/eagle-mirror-fixtures');
const { fakeWhereQuery } = require('../helpers/updates-store');
const { NOW, API_PROJECT, storedProject, fakeLinks, fakeProjects } = require('../helpers/track-sync-fakes');

audit._setTransport(async () => {});

const WRITER = { realm_access: { roles: ['demi-service-write'] } };
const STAFF = { realm_access: { roles: ['staff'] } };
const IDIR = { identity_provider: 'idir' };

const regionOf = (apiProject) => mergeTrackProject(trackApiToExtract(apiProject), null).environmentalRegion;
const sync = (projects, apiProject = API_PROJECT) =>
  syncProjects([apiProject], { live: true, deps: { projects, links: fakeLinks() }, now: NOW });

test('a region sent as a nested object or a bare string lands as its name', () => {
  assert.strictEqual(regionOf(API_PROJECT), 'Thompson-Okanagan');
  assert.strictEqual(regionOf({ ...API_PROJECT, region_env: 'Thompson-Okanagan' }), 'Thompson-Okanagan');
});

test('a stored row without the region is updated on the next poll', async () => {
  const stored = storedProject();
  delete stored.environmentalRegion;
  delete stored.sources.track.region_env_name;
  const projects = fakeProjects([stored]);

  const summary = await sync(projects);

  assert.strictEqual(summary.updated, 1);
  assert.strictEqual(projects.writes[0].environmentalRegion, 'Thompson-Okanagan');
});

test('an Eagle push keeps the region on a DEMI-created project', () => {
  const existing = {
    id: '1234', trackProjectId: 1234, eagleId: PROJECT_EAGLE_ID, sourceSystem: 'track', name: 'Nicomen',
    environmentalRegion: 'Skeena', read: [...PUBLIC_ACL], isPublished: true, sources: {}
  };

  assert.strictEqual(mergeEaglePush(eagleProject(), existing).environmentalRegion, 'Skeena');
});

test('a staff save of the region holds over Track', async (t) => {
  t.mock.method(projectsRepo, 'getById', async () => storedProject({ _etag: '"0x1"' }));
  const saved = [];
  t.mock.method(projectsRepo, 'upsert', async (doc) => { saved.push(doc); return doc; });
  const res = mockRes();
  await projectController.updateProject(
    { params: { id: '207' }, query: {}, user: WRITER, body: { environmentalRegion: 'Skeena' } }, res);
  assert.strictEqual(res.statusCode, 200);
  const projects = fakeProjects([saved[0]]);

  await sync(projects, { ...API_PROJECT, name: 'Nicomen Wind Energy Project' });

  assert.strictEqual(projects.writes[0].name, 'Nicomen Wind Energy Project');
  assert.strictEqual(projects.writes[0].environmentalRegion, 'Skeena');
});

// The dial asks for level 4, but `maxVis` 2 caps it: no dial makes the region public.
const DIALLED = () => storedProject({ vis: { environmentalRegion: 4 } });

test('GET /projects/:id shows the region to staff only', async (t) => {
  t.mock.method(projectsRepo, 'getById', async () => DIALLED());
  const read = async (user) => {
    const res = mockRes();
    await projectController.getProject({ params: { id: '207' }, query: {}, user }, res);
    return res.body;
  };

  await t.test('an anonymous caller does not get it', async () => {
    assert.ok(!('environmentalRegion' in await read(undefined)));
  });

  await t.test('an IDIR caller does not get it', async () => {
    assert.ok(!('environmentalRegion' in await read(IDIR)));
  });

  await t.test('a staff caller does', async () => {
    assert.strictEqual((await read(STAFF)).environmentalRegion, 'Thompson-Okanagan');
  });
});

test('anonymous GET /projects neither selects nor returns the region', async (t) => {
  const query = fakeWhereQuery(t, [DIALLED()]);
  const req = { query: querystring.parse(''), params: {}, headers: {}, header: () => undefined };
  const res = makeRes('test');

  await projectController.getProjects(req, res);

  const [row] = JSON.parse(res.body);
  assert.strictEqual(row.id, '207');
  assert.ok(!('environmentalRegion' in row));
  assert.ok(!query.mock.calls[0].arguments[1].query.includes('environmentalRegion'));
});
