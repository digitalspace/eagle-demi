'use strict';

// The staff map's project feed: who may call it, which projects it lists, and what each point says.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const mapController = require('../../src/controllers/map/projects');
const { MAP_CAP } = require('../../src/repositories/project-map');
const { useConfig } = require('../helpers/use-config');
const { send, withServer } = require('../helpers/with-server');
const { mockRes } = require('../helpers/mock-res');
const { fakeWhereQuery } = require('../helpers/updates-store');
const { storedProject } = require('../helpers/track-sync-fakes');

const STAFF = { realm_access: { roles: ['staff'] } };
const IDIR = { identity_provider: 'idir' };
const POINT = { type: 'Point', coordinates: [-121.4, 50.2] };

const project = (id, overrides = {}) => storedProject({
  id, eagleId: null, isActive: true, centroid: POINT, environmentalRegion: 'Skeena', ...overrides
});

async function feed(user, query = {}) {
  const res = mockRes();
  await mapController.getMapProjects({ query, params: {}, headers: {}, user }, res);
  return res;
}

const propsById = (res) => Object.fromEntries(res.body.features.map(f => [f.id, f.properties]));

test('the map routes refuse a caller authMiddleware refuses, before the handler', async (t) => {
  useConfig(t, { keycloakEnabled: false });
  const reached = t.mock.method(mapController, 'getMapProjects', (req, res) => res.json({}));
  t.mock.method(mapController, 'getMapReference', (req, res) => res.json({}));

  for (const path of ['/map/projects', '/map/reference']) {
    await withServer(async (call) => assert.strictEqual((await call(`/api${path}`)).status, 401, `${path}: anonymous`));
    assert.strictEqual((await send('GET', path, [])).status, 403, `${path}: a login with no session role`);
    assert.strictEqual((await send('GET', path, ['idir'])).status, 403, `${path}: an IDIR-only login`);
  }
  assert.strictEqual(reached.mock.callCount(), 0);
  assert.strictEqual((await send('GET', '/map/projects', ['staff'])).status, 200);
});

test('the reference route lists every type and region code', async (t) => {
  useConfig(t, { keycloakEnabled: false });
  const { status, body, cache } = await send('GET', '/map/reference', ['staff']);
  assert.strictEqual(status, 200);
  assert.strictEqual(cache, 'private, max-age=60');
  assert.ok(body.projectTypes.some(type => type.code === 'energy-electricity'));
  assert.ok(body.regions.some(region => region.code === 'skeena' && region.name === 'Skeena'));
});

test('an inactive project is absent, and appears once Track marks it active', async (t) => {
  const row = project('301', { isActive: false });
  fakeWhereQuery(t, [row, project('302', { centroid: null })]);

  const before = await feed(STAFF);
  assert.strictEqual(before.headers['cache-control'], 'private, max-age=60');
  assert.deepStrictEqual(before.body, { type: 'FeatureCollection', features: [] });

  row.isActive = true;
  const after = await feed(STAFF);
  assert.deepStrictEqual(after.body.features.map(f => [f.id, f.geometry]), [['301', POINT]]);
});

test('each point carries its type, region, certificate and work codes', async (t) => {
  fakeWhereQuery(t, [
    project('1', {
      projectType: 'Energy-Electricity', eaCertificate: 'M23-01',
      works: [{ isActive: true, workState: 'IN_PROGRESS' }]
    }),
    project('2', {
      projectType: 'Energy - Electricity', eaCertificate: 'Certificate refused',
      // Track counts an inactive work in progress as in progress.
      works: [{ isActive: false, workState: 'IN_PROGRESS' }]
    }),
    project('3', {
      eaCertificate: '  ', environmentalRegion: 'Thompson-Okanagan',
      works: [{ isActive: true, workState: 'COMPLETED' }]
    })
  ]);

  const props = propsById(await feed(STAFF));
  assert.deepStrictEqual(props['1'], {
    name: 'Nicomen Wind Energy', typeCode: 'energy-electricity', regionCode: 'skeena',
    certificateNumber: 'M23-01', certificateStatus: null, hasActiveWork: true
  });
  assert.strictEqual(props['2'].typeCode, 'energy-electricity');
  assert.deepStrictEqual([props['2'].certificateNumber, props['2'].certificateStatus], [null, 'Certificate refused']);
  assert.strictEqual(props['2'].hasActiveWork, true);
  assert.deepStrictEqual([props['3'].certificateNumber, props['3'].certificateStatus], [null, null]);
  assert.strictEqual(props['3'].hasActiveWork, false, 'an active work that is not in progress');
  assert.strictEqual(props['3'].regionCode, null, 'a region name the list lacks');
});

/** Answers with each row cut to the query's own `"field": c["field"]` list and works subquery, as Cosmos would. */
function fakeProjectingQuery(t, rows) {
  return t.mock.method(cosmos, 'query', async (container, spec) => {
    const fields = [...spec.query.matchAll(/"(\w+)": c\["\1"\]/g)].map(m => m[1]);
    const slimWorks = spec.query.includes('"works": ARRAY(SELECT VALUE {"workState": w.workState} FROM w IN c.works)');
    return {
      items: rows.map(row => ({
        ...Object.fromEntries(fields.filter(field => field in row).map(field => [field, row[field]])),
        ...(slimWorks ? { works: (row.works || []).map(w => ({ workState: w.workState })) } : {})
      }))
    };
  });
}

test('the read selects every field a point is built from', async (t) => {
  fakeProjectingQuery(t, [project('1', {
    projectType: 'Mines', eaCertificate: 'M23-01', works: [{ isActive: true, workState: 'IN_PROGRESS', phases: [{}] }]
  })]);
  assert.deepStrictEqual((await feed(STAFF)).body.features, [{
    type: 'Feature', id: '1', geometry: POINT,
    properties: {
      name: 'Nicomen Wind Energy', typeCode: 'mines', regionCode: 'skeena',
      certificateNumber: 'M23-01', certificateStatus: null, hasActiveWork: true
    }
  }]);
});

test('a level-3 caller gets no region, which is a staff field', async (t) => {
  const query = fakeWhereQuery(t, [project('1')]);
  const res = await feed(IDIR);
  assert.strictEqual(propsById(res)['1'].regionCode, null);
  assert.ok(!JSON.stringify(res.body).includes('Skeena'));
  assert.ok(!query.mock.calls[0].arguments[1].query.includes('environmentalRegion'));
});

test('a Track project and its eagle-<id> twin are one point', async (t) => {
  const eagleId = '58851172aaecd9001b820335';
  fakeWhereQuery(t, [project('207', { eagleId }), project(`eagle-${eagleId}`, { eagleId }), project('eagle-other', { eagleId: 'x' })]);
  assert.deepStrictEqual((await feed(STAFF)).body.features.map(f => f.id), ['207', 'eagle-other']);
});

test('a query parameter is refused', async () => {
  const res = await feed(STAFF, { type: 'mines' });
  assert.strictEqual(res.statusCode, 400);
});

test('the feed query has no TOP, which the SDK would page 10 rows at a time', async (t) => {
  const query = fakeWhereQuery(t, [project('1')]);
  await feed(STAFF);
  assert.doesNotMatch(query.mock.calls[0].arguments[1].query, /\bTOP\b/i);
});

test('a feed over the cap answers 500, not a cut list', async (t) => {
  t.mock.method(cosmos, 'query', async () => ({ items: Array.from({ length: MAP_CAP + 1 }, (_, i) => project(String(i))) }));
  const res = await feed(STAFF);
  assert.strictEqual(res.statusCode, 500);
  assert.strictEqual(res.body.features, undefined);
});
