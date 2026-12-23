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
const { SEGMENT_DEG, signedArea } = require('../../src/map/query-geometry');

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
  t.mock.method(kc, 'recentUserGroups', async () => groups);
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

/** A staff caller signed in with IDIR. Callers without one: map-layers.test.js. */
const staff = body => ({
  user: { sub: SUB, iss: config.ssoIssuer, identity_provider: 'idir', realm_access: { roles: ['staff'] } }, query: {}, body
});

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

test('200 selections are answered, 201 is 400', async (t) => {
  world(t);
  const many = count => staff({ selections: Array.from({ length: count }, () => LASSO), layers: [FOOTPRINTS] });
  assert.deepStrictEqual(sourceIds(await ask(many(200)), FOOTPRINTS), ['F1']);
  assert.strictEqual((await ask(many(201))).statusCode, 400);
});

/** Replaces `name` on the repository with a slow answer of `value`; `peak()` is the most calls in flight. */
function counted(t, name, value) {
  let running = 0;
  let most = 0;
  t.mock.method(mapFeatures, name, async () => {
    most = Math.max(most, ++running);
    await new Promise(resolve => setImmediate(resolve));
    running--;
    return value;
  });
  return () => most;
}

test('selection reads and hosted queries each run at most 8 at a time', async (t) => {
  world(t, { groups: [CONSULTATION] });
  const readPeak = counted(t, 'featureBySourceId', { geometry: SQUARE });
  const queryPeak = counted(t, 'intersecting', { features: [], tooMany: false });
  const selections = Array.from({ length: 20 }, () => ({ layer: FOOTPRINTS, id: 'F1' }));
  const res = await ask(staff({ selections, layers: [FOOTPRINTS, AREAS] }));
  assert.deepStrictEqual(res.body.layers.map(r => [r.layer, r.status]), [[FOOTPRINTS, 'ok'], [AREAS, 'ok']]);
  assert.deepStrictEqual([mapFeatures.featureBySourceId.mock.callCount(), readPeak()], [20, 8]);
  assert.deepStrictEqual([mapFeatures.intersecting.mock.callCount(), queryPeak()], [40, 8]);
});

test('a lasso of 501 vertices is 400', async (t) => {
  world(t);
  const ring = Array.from({ length: 501 }, (_, i) => [-123 + Math.cos(i / 80) / 10, 49 + Math.sin(i / 80) / 10]);
  const res = await ask(staff({ selections: [{ geometry: { type: 'Polygon', coordinates: [[...ring, ring[0]]] } }], layers: [FOOTPRINTS] }));
  assert.strictEqual(res.statusCode, 400);
});

const boundGeometries = store => store.specs.filter(({ spec }) => spec.query.includes('ST_INTERSECTS'))
  .map(({ spec }) => spec.parameters.find(p => p.name === '@geometry').value);
const lassoOf = ring => ({ geometry: { type: 'Polygon', coordinates: [ring] } });

test('a clockwise lasso is queried counter-clockwise, its edges cut to 10 km', async (t) => {
  const { store } = world(t);
  await ask(staff({ selections: [lassoOf([...LASSO_RING].reverse())], layers: [FOOTPRINTS] }));
  const [ring] = boundGeometries(store)[0].coordinates;
  assert.ok(signedArea(ring.slice(0, -1)) > 0);
  assert.deepStrictEqual(ring.filter(p => LASSO_RING.some(c => c[0] === p[0] && c[1] === p[1])), LASSO_RING);
  const longest = Math.max(...ring.slice(1).map((p, i) => Math.hypot(p[0] - ring[i][0], p[1] - ring[i][1])));
  assert.ok(longest <= SEGMENT_DEG, `longest edge ${longest} degrees`);
});

test('a counter-clockwise lasso a few centimetres across is queried as drawn', async (t) => {
  const { store } = world(t);
  // Whole-degree products round this ring's area to the wrong sign.
  const tiny = [[-122.9999976, 49], [-122.9999972, 49], [-122.9999972, 49.0000004], [-122.9999976, 49.0000004], [-122.9999976, 49]];
  await ask(staff({ selections: [lassoOf(tiny)], layers: [FOOTPRINTS] }));
  assert.deepStrictEqual(boundGeometries(store)[0].coordinates, [tiny]);
});

test('a double-clicked lasso vertex is dropped, not refused', async (t) => {
  const { store } = world(t);
  const clicked = [LASSO_RING[0], LASSO_RING[1], LASSO_RING[1], ...LASSO_RING.slice(2)];
  const res = await ask(staff({ selections: [lassoOf(clicked)], layers: [FOOTPRINTS] }));
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(boundGeometries(store).length, 1);
});

test('a lasso over 4,096 positions once cut to 10 km is 400', async (t) => {
  world(t);
  const res = await ask(staff({ selections: [lassoOf([[-170, -80], [170, -80], [170, 80], [-170, 80], [-170, -80]])], layers: [FOOTPRINTS] }));
  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /^selection 0: a lasso this large has \d+ positions once its edges are cut to 10 km; the limit is 4096\.$/);
});

for (const [name, ring] of [
  // One lobe larger than the other, so the signed area is not zero.
  ['crosses itself', [[-124, 48], [-122, 50], [-122, 48], [-124, 49], [-124, 48]]],
  // Two vertices meet at one spot without any edge crossing.
  ['touches itself', [[-124, 48], [-122, 48], [-123, 49], [-122, 50], [-124, 50], [-123, 49], [-124, 48]]],
  ['folds back along an edge', [[-124, 48], [-122, 48], [-123, 48], [-123, 50], [-124, 48]]]
]) {
  test(`a lasso that ${name} is 400`, async (t) => {
    world(t);
    const res = await ask(staff({ selections: [lassoOf(ring)], layers: [FOOTPRINTS] }));
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body.error, 'selection 0: a lasso must not cross or touch itself.');
  });
}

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

test('a MultiPolygon selection is queried part by part, each ring oriented as Cosmos reads it', async (t) => {
  const outer = [[-123, 49], [-122, 49], [-122, 50], [-123, 50], [-123, 49]];
  const hole = [[-122.8, 49.2], [-122.8, 49.8], [-122.2, 49.8], [-122.2, 49.2], [-122.8, 49.2]];
  const far = [[-120, 49], [-119.9, 49], [-119.9, 49.1], [-120, 49.1], [-120, 49]];
  const reverse = ring => [ring[0], ...ring.slice(1, -1).reverse(), ring[0]];
  // Stored clockwise outside and counter-clockwise hole: the query must not depend on the source's order.
  const multi = { type: 'MultiPolygon', coordinates: [[reverse(outer), reverse(hole)], [far]] };
  const { store } = world(t, { rows: [row(FOOTPRINTS, 'load-2', 'MP', { geometry: multi })] });
  const res = await ask(staff({ selections: [{ layer: FOOTPRINTS, id: 'MP' }], layers: [FOOTPRINTS] }));
  assert.deepStrictEqual(boundGeometries(store), [
    { type: 'Polygon', coordinates: [outer, hole] },
    { type: 'Polygon', coordinates: [far] }
  ]);
  assert.deepStrictEqual(sourceIds(res, FOOTPRINTS).sort(), ['F1', 'MP']);
});

test('a hosted selection whose geometry Cosmos marked invalid is 400, also when only one part is', async (t) => {
  const parts = mapFeatures.storedRowsOf({
    id: `${FOOTPRINTS}:load-2:L1`, layer: FOOTPRINTS, loadId: 'load-2', sourceId: 'L1', level: 2,
    geometry: { type: 'MultiLineString', coordinates: [[[-123, 49], [-122.9, 49]], [[-122, 49], [-122, 49]]] }
  }, FOOTPRINTS, 'load-2');
  parts[1].geometryValid = false;
  const { store } = world(t, { rows: [row(FOOTPRINTS, 'load-2', 'BAD', { geometryValid: false }), ...parts] });
  for (const id of ['BAD', 'L1']) {
    const res = await ask(staff({ selections: [LASSO, { layer: FOOTPRINTS, id }], layers: [FOOTPRINTS] }));
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body.error, "selection 1: the feature's geometry cannot be used for selection.");
  }
  assert.deepStrictEqual(boundGeometries(store), []);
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

test('a consultation target is skipped, and not audited, without consultation access', async (t) => {
  const { audits } = world(t);
  const res = await ask(staff({ selections: [LASSO, { layer: AREAS, id: 'G1' }], layers: [AREAS, FOOTPRINTS] }));
  assert.deepStrictEqual(res.body.layers.map(r => r.layer), [FOOTPRINTS]);
  assert.deepStrictEqual(audits, []);
});

test('a consultation match carries no contacts or row ACL, and its audit event names only the layer', async (t) => {
  const { audits } = world(t, { groups: [CONSULTATION] });
  const res = await ask(staff({ selections: [LASSO], layers: [AREAS] }));
  const [area] = res.body.layers[0].features;
  assert.deepStrictEqual([area.sourceId, area.contacts, area.read], ['G1', undefined, undefined]);
  assert.deepStrictEqual(audits, [{ action: 'map.areas.search', targetType: 'mapLayer', targetId: AREAS, detail: { layer: AREAS } }]);
});

test('a consultation area used only as a selection is audited', async (t) => {
  const { audits } = world(t, { groups: [CONSULTATION] });
  await ask(staff({ selections: [{ layer: AREAS, id: 'G1' }], layers: [FOOTPRINTS] }));
  assert.deepStrictEqual(audits.map(e => [e.action, e.targetId]), [['map.areas.search', AREAS]]);
});

test('a search that reads no consultation area is not audited', async (t) => {
  const { audits } = world(t, { groups: [CONSULTATION] });
  await ask(staff({ selections: [LASSO], layers: [FOOTPRINTS] }));
  assert.deepStrictEqual(audits, []);
});

const SCHEMA = JSON.stringify({ featureTypes: [{ properties: [{ name: 'SHAPE', type: 'gml:MultiPolygon' }, { name: 'NAME', type: 'xsd:string' }] }] });
const STYLE = '<sld:Rule><sld:TextSymbolizer><sld:Label><ogc:PropertyName>NAME</ogc:PropertyName></sld:Label></sld:TextSymbolizer></sld:Rule>';
const requestOf = (url, init) => new URLSearchParams(init && init.body ? init.body : new URL(url).search).get('request');
const featureCalls = fetch => fetch.mock.calls.filter(call => requestOf(...call.arguments) === 'GetFeature').length;

/** Stubs openmaps. Label and schema caches live for the process, so each test names its own layers. */
function warehouse(t, { features = () => ({ numberMatched: 0, features: [] }), failing = '' } = {}) {
  return t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (failing && String(url).includes(failing)) return new Response('', { status: 500 });
    const request = requestOf(url, init);
    if (request === 'DescribeFeatureType') return new Response(SCHEMA);
    if (request === 'GetStyles') return new Response(STYLE);
    return new Response(JSON.stringify(features(String(url))));
  });
}

const oneMatch = layer => () => ({ numberMatched: 1, features: [{ id: `${layer}.7`, properties: { NAME: 'Unit 7' } }] });

test('a catalogue answer matching more than the cap is too many', async (t) => {
  world(t);
  warehouse(t, { features: () => ({ numberMatched: bcgw.MAX_MATCHES + 1, features: [{ id: 'WHSE_W.MANY.1', properties: {} }] }) });
  const res = await ask(staff({ selections: [LASSO], catalogue: ['WHSE_W.MANY'] }));
  assert.strictEqual(res.body.catalogue[0].status, 'too-many');
});

test('one failed catalogue target does not fail the others', async (t) => {
  world(t);
  warehouse(t, { features: oneMatch('WHSE_W.GOOD'), failing: 'WHSE_W.BAD' });
  const res = await ask(staff({ selections: [LASSO], catalogue: ['WHSE_W.BAD', 'WHSE_W.GOOD'] }));
  assert.deepStrictEqual(res.body.catalogue.map(r => [r.objectName, r.status, r.features.length]), [
    ['WHSE_W.BAD', 'error', 0], ['WHSE_W.GOOD', 'ok', 1]
  ]);
});

test('a catalogue match carries the name its layer labels it with, and the target its match count', async (t) => {
  world(t);
  warehouse(t, { features: oneMatch('WHSE_W.NAMED') });
  const res = await ask(staff({ selections: [LASSO], catalogue: ['WHSE_W.NAMED'] }));
  assert.deepStrictEqual(res.body.catalogue, [{
    objectName: 'WHSE_W.NAMED', status: 'ok', matched: 1, exact: true, complete: true,
    features: [{ id: 'WHSE_W.NAMED.7', properties: { NAME: 'Unit 7' }, name: 'Unit 7' }]
  }]);
});

test('50 catalogue targets are answered, 51 is 400', async (t) => {
  world(t);
  warehouse(t);
  const targets = count => Array.from({ length: count }, (_, i) => `WHSE_T.LIMIT_${i}`);
  const res = await ask(staff({ selections: [LASSO], catalogue: targets(50) }));
  assert.deepStrictEqual(res.body.catalogue.map(r => r.status), Array(50).fill('ok'));
  assert.strictEqual((await ask(staff({ selections: [LASSO], catalogue: targets(51) }))).statusCode, 400);
});

/** A counter-clockwise lasso of `vertices` corners and no edge to cut, so `vertices + 1` positions. */
const smallLasso = (vertices, i) => lassoOf(Array.from({ length: vertices + 1 }, (_, k) => {
  const angle = (2 * Math.PI * (k % vertices)) / vertices;
  return [-123 + i / 100 + Math.cos(angle) / 200, 49 + Math.sin(angle) / 200];
}));

// 4,096 positions per warehouse call and at most 4 calls per layer.
for (const [vertices, calls, complete] of [[29, 2, true], [99, 4, false]]) {
  test(`200 selections of ${vertices + 1} positions make ${calls} warehouse calls per catalogue layer, complete ${complete}`, async (t) => {
    world(t);
    const fetch = warehouse(t);
    const layer = `WHSE_T.PACKS_${vertices}`;
    const res = await ask(staff({ selections: Array.from({ length: 200 }, (_, i) => smallLasso(vertices, i)), catalogue: [layer] }));
    assert.deepStrictEqual(res.body.catalogue.map(r => [r.status, r.complete]), [['ok', complete]]);
    assert.strictEqual(featureCalls(fetch), calls);
  });
}

test('a feature of the caller\'s own ready import selects the hosted features it overlaps; an unready or another user\'s does not', async (t) => {
  const { store } = world(t);
  const importId = '11111111-2222-4333-8444-555555555555';
  const { serialize } = require('flatgeobuf/geojson');
  // Two features, so the lookup must go by featureIndex, not position.
  const fgb = serialize({
    type: 'FeatureCollection',
    features: [
      // Clockwise: the query must come out counter-clockwise whatever order the archive kept.
      { type: 'Feature', properties: { featureIndex: 1, name: 'Overlap' }, geometry: { type: 'Polygon', coordinates: [[...SQUARE.coordinates[0]].reverse()] } },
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
  assert.deepStrictEqual(boundGeometries(store), [SQUARE]);

  const other = await ask({ ...staff({ selections: [selection], layers: [FOOTPRINTS] }), user: { sub: 'someone-else', realm_access: { roles: ['staff'] } } });
  assert.deepStrictEqual(other.body.unavailableSelections, [0]);
});
