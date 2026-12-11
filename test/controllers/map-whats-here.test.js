'use strict';

// POST /map/whats-here, called as a handler. Fixtures are synthetic; the warehouse is a stubbed fetch.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/config');
const kc = require('../../src/centre/keycloak-admin');
const audit = require('../../src/utils/audit');
const mapFeatures = require('../../src/repositories/map-features');
const bcgw = require('../../src/map/bcgw');
const imports = require('../../src/map/imports');
const userdata = require('../../src/repositories/userdata');
const { mockRes } = require('../helpers/mock-res');
const { useEnv } = require('../helpers/sync-out-eagle');
const { mapStore } = require('../helpers/map-store');
const { postWhatsHere } = require('../../src/controllers/map/whats-here');

const FOOTPRINTS = 'eao-project-features';
const AREAS = 'pip-consultation-areas';
const SUB = '0b0b0b0b-0000-4000-8000-000000000003';
const CONSULTATION = { id: 'g-c', name: 'CONSULTATION', path: '/MAP/CONSULTATION', attributes: { level: ['1'] } };
const SQUARE = { type: 'Polygon', coordinates: [[[-123, 49], [-122.99, 49], [-122.99, 49.01], [-123, 49.01], [-123, 49]]] };
// Counter-clockwise, as Cosmos reads a polygon's inside.
const LASSO_RING = [[-124, 48], [-122, 48], [-122, 50], [-124, 50], [-124, 48]];
const LASSO = { geometry: { type: 'Polygon', coordinates: [LASSO_RING] } };

const row = (layer, loadId, sourceId, extra) => ({
  id: `${layer}:${loadId}:${sourceId}`, layer, loadId, sourceId, kind: 'footprint', read: ['staff'], geometry: SQUARE, ...extra
});

/** Both layers current at `load-2`: footprint F1 under p1, consultation area G1 with contacts. */
function world(t, { groups = [], projects = [{ id: 'p1', read: ['staff'] }], rows = [] } = {}) {
  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read' });
  const held = config.enrichmentSources;
  config.enrichmentSources = [FOOTPRINTS, AREAS];
  t.after(() => { config.enrichmentSources = held; });
  t.mock.method(kc, 'userGroups', async () => groups);
  const audits = [];
  t.mock.method(audit, 'auditEvent', (req, event) => audits.push(event));
  const store = mapStore(t, { projects });
  for (const [layer, requiredMapLevel] of [[FOOTPRINTS, 0], [AREAS, 1]]) {
    store.layers.set(layer, { id: layer, layer, currentVersion: 'load-2', requiredMapLevel, _etag: '"e0"' });
  }
  for (const r of [
    row(FOOTPRINTS, 'load-2', 'F1', { projectId: 'p1' }),
    row(AREAS, 'load-2', 'G1', { kind: 'area', label: 'Test Area', contacts: [{ contactName: 'Test Contact' }] }),
    ...rows
  ]) store.features.set(r.id, r);
  return { store, audits };
}

const staff = body => ({ user: { sub: SUB, realm_access: { roles: ['staff'] } }, query: {}, body });

async function ask(req) {
  const res = mockRes();
  await postWhatsHere(req, res);
  return res;
}

const sourceIds = (res, layer) => res.body.layers.find(r => r.layer === layer).features.map(f => f.sourceId);

test('a public-level caller is refused before any read', async (t) => {
  const { store } = world(t);
  const res = await ask({ query: {}, body: { selections: [LASSO], layers: [FOOTPRINTS] } });
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual(store.specs.length, 0);
});

test('51 selections is 400', async (t) => {
  world(t);
  const res = await ask(staff({ selections: Array.from({ length: 51 }, () => LASSO), layers: [FOOTPRINTS] }));
  assert.strictEqual(res.statusCode, 400);
});

test('a lasso of 501 vertices is 400', async (t) => {
  world(t);
  const ring = Array.from({ length: 501 }, (_, i) => [-123 + Math.cos(i / 80) / 10, 49 + Math.sin(i / 80) / 10]);
  const res = await ask(staff({ selections: [{ geometry: { type: 'Polygon', coordinates: [[...ring, ring[0]]] } }], layers: [FOOTPRINTS] }));
  assert.strictEqual(res.statusCode, 400);
});

test('a clockwise lasso is queried counter-clockwise', async (t) => {
  const { store } = world(t);
  const clockwise = [...LASSO_RING].reverse();
  await ask(staff({ selections: [{ geometry: { type: 'Polygon', coordinates: [clockwise] } }], layers: [FOOTPRINTS] }));
  const { spec } = store.specs.find(s => s.container === 'mapFeatures' && s.spec.query.includes('ST_INTERSECTS'));
  const bound = spec.parameters.find(p => p.name === '@geometry').value;
  assert.deepStrictEqual(bound.coordinates, [LASSO_RING]);
});

test('a project moved to level 1 with no rebuild hides its features from non-team staff as targets', async (t) => {
  world(t, { projects: [{ id: 'p1', read: ['team'] }] });
  const res = await ask(staff({ selections: [LASSO], layers: [FOOTPRINTS] }));
  assert.deepStrictEqual(sourceIds(res, FOOTPRINTS), []);
});

test('a project moved to level 1 with no rebuild hides its features from non-team staff as selections', async (t) => {
  world(t, { projects: [{ id: 'p1', read: ['team'] }] });
  const res = await ask(staff({ selections: [LASSO, { layer: FOOTPRINTS, id: 'F1' }], layers: [FOOTPRINTS] }));
  assert.deepStrictEqual(res.body.unavailableSelections, [1]);
});

test('a selection on a layer missing from ENRICHMENT_SOURCES is unavailable', async (t) => {
  world(t);
  config.enrichmentSources = [AREAS];
  const res = await ask(staff({ selections: [{ layer: FOOTPRINTS, id: 'F1' }], layers: [FOOTPRINTS] }));
  assert.deepStrictEqual(res.body.unavailableSelections, [0]);
});

test('a hosted selection finds the features it touches', async (t) => {
  world(t, { rows: [row(FOOTPRINTS, 'load-2', 'F2', { projectId: 'p2' })] });
  const res = await ask(staff({ selections: [{ layer: FOOTPRINTS, id: 'F1' }], layers: [FOOTPRINTS] }));
  assert.deepStrictEqual(sourceIds(res, FOOTPRINTS).sort(), ['F1', 'F2']);
});

test('a multi-part line selection is queried part by part', async (t) => {
  const line = mapFeatures.storedRowsOf({
    id: `${FOOTPRINTS}:load-2:L1`, layer: FOOTPRINTS, loadId: 'load-2', sourceId: 'L1', level: 2,
    geometry: { type: 'MultiLineString', coordinates: [[[-123, 49], [-122.9, 49]], [[-122, 49], [-121.9, 49.1]]] }
  }, FOOTPRINTS, 'load-2');
  world(t, { rows: line });
  const res = await ask(staff({ selections: [{ layer: FOOTPRINTS, id: 'L1' }], layers: [FOOTPRINTS] }));
  assert.strictEqual(res.body.layers[0].status, 'ok');
});

test('an invalid-geometry row never matches', async (t) => {
  world(t, { rows: [row(FOOTPRINTS, 'load-2', 'BAD', { geometryValid: false })] });
  const res = await ask(staff({ selections: [LASSO], layers: [FOOTPRINTS] }));
  assert.deepStrictEqual(sourceIds(res, FOOTPRINTS), ['F1']);
});

test('rows of a non-current version never match', async (t) => {
  world(t, { rows: [row(FOOTPRINTS, 'load-1', 'OLD')] });
  const res = await ask(staff({ selections: [LASSO], layers: [FOOTPRINTS] }));
  assert.deepStrictEqual(sourceIds(res, FOOTPRINTS), ['F1']);
});

test('more than 100 features across selections is too many, with 100 returned', async (t) => {
  const rows = Array.from({ length: 120 }, (_, i) => row(FOOTPRINTS, 'load-2', `M${i}`));
  world(t);
  // Each selection's query sees its own 60 rows, so only the merge goes past 100.
  t.mock.method(mapFeatures, 'intersecting', async ({ geometry }) => ({
    features: geometry.coordinates[0][0][0] === LASSO_RING[0][0] ? rows.slice(0, 60) : rows.slice(60), tooMany: false
  }));
  const second = { geometry: { type: 'Polygon', coordinates: [[[-125, 48], [-124.5, 48], [-124.5, 49], [-125, 48]]] } };
  const res = await ask(staff({ selections: [LASSO, second], layers: [FOOTPRINTS] }));
  assert.deepStrictEqual([res.body.layers[0].status, res.body.layers[0].features.length], ['too-many', 100]);
});

test('a hosted layer answers timeout once the budget is spent', async (t) => {
  world(t);
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  // Resolving the selection uses up the whole budget before the layer is queried.
  t.mock.method(mapFeatures, 'featureBySourceId', async () => {
    t.mock.timers.tick(bcgw.BUDGET_MS);
    return { geometry: SQUARE };
  });
  const res = await ask(staff({ selections: [{ layer: FOOTPRINTS, id: 'F1' }], layers: [FOOTPRINTS] }));
  assert.strictEqual(res.body.layers[0].status, 'timeout');
});

test('a consultation target is skipped without consultation access', async (t) => {
  world(t);
  const res = await ask(staff({ selections: [LASSO], layers: [AREAS, FOOTPRINTS] }));
  assert.deepStrictEqual(res.body.layers.map(r => r.layer), [FOOTPRINTS]);
});

test('a consultation match carries no contacts or row ACL and writes no contacts audit', async (t) => {
  const { audits } = world(t, { groups: [CONSULTATION] });
  const res = await ask(staff({ selections: [LASSO], layers: [AREAS] }));
  const [area] = res.body.layers[0].features;
  assert.deepStrictEqual([area.sourceId, area.contacts, area.read], ['G1', undefined, undefined]);
  assert.strictEqual(audits.length, 0);
});

const FEATURES = JSON.stringify({ numberMatched: 1, features: [{ id: 'WHSE_W.GOOD.7', properties: { NAME: 'x' } }] });
const SCHEMA = JSON.stringify({ featureTypes: [{ properties: [{ name: 'SHAPE', type: 'gml:MultiPolygon' }, { name: 'NAME', type: 'xsd:string' }] }] });

test('a catalogue answer matching more than the cap is too many', async (t) => {
  world(t);
  const overCap = JSON.stringify({ numberMatched: bcgw.MAX_MATCHES + 1, features: [{ id: 'WHSE_W.MANY.1', properties: {} }] });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const request = new URLSearchParams(init && init.body ? init.body : new URL(url).search).get('request');
    return new Response(request === 'DescribeFeatureType' ? SCHEMA : overCap);
  });
  const res = await ask(staff({ selections: [LASSO], catalogue: ['WHSE_W.MANY'] }));
  assert.strictEqual(res.body.catalogue[0].status, 'too-many');
});

test('one failed catalogue target does not fail the others', async (t) => {
  world(t);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).includes('WHSE_W.BAD')) return new Response('', { status: 500 });
    const request = new URLSearchParams(init && init.body ? init.body : new URL(url).search).get('request');
    return new Response(request === 'DescribeFeatureType' ? SCHEMA : FEATURES);
  });
  const res = await ask(staff({ selections: [LASSO], catalogue: ['WHSE_W.BAD', 'WHSE_W.GOOD'] }));
  assert.deepStrictEqual(res.body.catalogue.map(r => [r.objectName, r.status, r.features.length]), [
    ['WHSE_W.BAD', 'error', 0], ['WHSE_W.GOOD', 'ok', 1]
  ]);
});

test('a feature of the caller\'s own ready import selects the hosted features it overlaps; an unready or another user\'s does not', async (t) => {
  const { store } = world(t);
  const importId = '11111111-2222-4333-8444-555555555555';
  const { serialize } = require('flatgeobuf/geojson');
  // Two features, so the lookup must go by featureIndex, not position.
  const fgb = serialize({
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { featureIndex: 1, name: 'Overlap' }, geometry: SQUARE },
      { type: 'Feature', properties: { featureIndex: 0, name: 'Elsewhere' }, geometry: { type: 'Point', coordinates: [-120, 55] } }
    ]
  });
  let status = 'building';
  t.mock.method(userdata, 'getItem', async (userId, id) =>
    (userId === SUB && id === `mapImport:${importId}` ? { id, userId, importId, status } : null));
  t.mock.method(imports.storage, 'featureStream', async () => new Blob([fgb]).stream());

  const selection = { importId, featureIndex: 1 };
  assert.deepStrictEqual((await ask(staff({ selections: [selection], layers: [FOOTPRINTS] }))).body.unavailableSelections, [0]);
  status = 'ready';
  const own = await ask(staff({ selections: [selection], layers: [FOOTPRINTS] }));
  assert.strictEqual(own.statusCode, 200);
  assert.deepStrictEqual(own.body.unavailableSelections, []);
  assert.deepStrictEqual(sourceIds(own, FOOTPRINTS), ['F1']);
  const queried = store.specs.filter(({ spec }) => spec.query.includes('ST_INTERSECTS'))
    .map(({ spec }) => spec.parameters.find(p => p.name === '@geometry').value);
  assert.deepStrictEqual(queried, [SQUARE]);

  const other = await ask({ ...staff({ selections: [selection], layers: [FOOTPRINTS] }), user: { sub: 'someone-else', realm_access: { roles: ['staff'] } } });
  assert.deepStrictEqual(other.body.unavailableSelections, [0]);
});
