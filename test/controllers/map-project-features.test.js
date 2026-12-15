'use strict';

// GET /projects/:id/map-features, called as a handler. Fixtures are synthetic.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/config');
const cosmos = require('../../src/db/cosmos-nosql');
const { mockRes } = require('../helpers/mock-res');
const { mapStore } = require('../helpers/map-store');
const { getProjectMapFeatures } = require('../../src/controllers/map/project-features');

const LAYER = 'eao-project-features';
const PROJECTS = [{ id: 'p1', read: ['staff'] }, { id: 'p-team', read: ['team'] }];
const square = [[[-123, 49], [-122.99, 49], [-122.99, 49.01], [-123, 49.01], [-123, 49]]];

/** Footprints committed at `load-1`: F1 under p1, T1 under the team-only project. */
function world(t, sources = [LAYER]) {
  const held = config.enrichmentSources;
  config.enrichmentSources = sources;
  t.after(() => { config.enrichmentSources = held; });
  const store = mapStore(t, { projects: PROJECTS });
  const readFeatureOrLayer = cosmos.readItem;
  t.mock.method(cosmos, 'readItem', async (container, id) => (container === 'projects'
    ? structuredClone(PROJECTS.find(p => p.id === id) || null)
    : readFeatureOrLayer(container, id)));
  store.layers.set(LAYER, { id: LAYER, layer: LAYER, currentVersion: 'load-1', requiredMapLevel: 0, _etag: '"e0"' });
  const row = (sourceId, projectId) => ({
    id: `${LAYER}:load-1:${sourceId}`, layer: LAYER, loadId: 'load-1', sourceId, projectId, kind: 'footprint',
    bbox: [-123, 49, -122.99, 49.01], geometry: { type: 'Polygon', coordinates: square }, read: ['staff']
  });
  store.features.set(`${LAYER}:load-1:F1`, row('F1', 'p1'));
  store.features.set(`${LAYER}:load-1:T1`, row('T1', 'p-team'));
  return store;
}

async function list(id, query = {}) {
  const res = mockRes();
  await getProjectMapFeatures({ user: { realm_access: { roles: ['staff'] } }, query, params: { id } }, res);
  return res;
}

test('a project the caller cannot read is 404 with no features', async (t) => {
  world(t);
  const res = await list('p-team');
  assert.strictEqual(res.statusCode, 404);
  assert.strictEqual(res.body.features, undefined);
});

test('the footprint layer missing from ENRICHMENT_SOURCES is 404', async (t) => {
  world(t, []);
  assert.strictEqual((await list('p1')).statusCode, 404);
});

test('features carry their bbox, and geometry only when asked', async (t) => {
  world(t);
  const plain = (await list('p1')).body;
  const full = (await list('p1', { geometry: 'true' })).body.features;
  assert.deepStrictEqual([plain.projectId, plain.complete], ['p1', true]);
  assert.deepStrictEqual(plain.features.map(f => [f.sourceId, f.bbox, f.geometry]), [['F1', [-123, 49, -122.99, 49.01], undefined]]);
  assert.strictEqual(full[0].geometry.type, 'Polygon');
});

test('a footprint layer with no current version answers 200 with no features, complete', async (t) => {
  const store = world(t);
  store.layers.get(LAYER).currentVersion = null;
  const res = await list('p1');
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body, { projectId: 'p1', complete: true, features: [] });
});
