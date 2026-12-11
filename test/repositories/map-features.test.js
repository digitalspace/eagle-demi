'use strict';

// Reads of hosted map rows: current version only, parent gate, map entitlement, query geometry cap,
// and the split of multi-part lines. Fixtures are synthetic.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const mapFeatures = require('../../src/repositories/map-features');
const { resolveAccess } = require('../../src/helpers/access-sql');
const { mapStore } = require('../helpers/map-store');

const FOOTPRINTS = 'eao-project-features';
const AREAS = 'pip-consultation-areas';
const staff = () => resolveAccess({ user: { realm_access: { roles: ['staff'] } } });
const square = [[[-123, 49], [-122.99, 49], [-122.99, 49.01], [-123, 49.01], [-123, 49]]];

/** One committed version `load-1` of `layer` holding `rows` (stored shape). */
function stored(t, layer, rows, { projects = [], requiredMapLevel = 0 } = {}) {
  const store = mapStore(t, { projects });
  store.layers.set(layer, { id: layer, layer, currentVersion: 'load-1', requiredMapLevel, _etag: '"e0"' });
  for (const row of rows) store.features.set(row.id, { layer, loadId: 'load-1', read: ['staff'], ...row });
  return store;
}

test('a feature under a project hidden from a staff caller is not returned', async (t) => {
  stored(t, FOOTPRINTS, [{ id: `${FOOTPRINTS}:load-1:A`, sourceId: 'A', projectId: 'p-team' }], {
    projects: [{ id: 'p-team', read: ['team'] }]
  });
  const found = await mapFeatures.featureBySourceId({ layer: FOOTPRINTS, sourceId: 'A', access: staff(), mapAccess: { level: 0 } });
  assert.strictEqual(found, null);
});

test('every feature read composes the row ACL', async (t) => {
  const store = stored(t, FOOTPRINTS, []);
  await mapFeatures.projectFeatures({ layer: FOOTPRINTS, projectId: 'p1', access: resolveAccess({}), mapAccess: { level: 0 } });
  const { spec } = store.specs.find(s => s.container === 'mapFeatures');
  assert.match(spec.query, /ARRAY_CONTAINS\(c\.read/);
});

test("a project's features carry bbox, and no geometry is read unless asked", async (t) => {
  const store = stored(t, FOOTPRINTS, [{
    id: `${FOOTPRINTS}:load-1:A`, sourceId: 'A', projectId: 'p1', bbox: [-123, 49, -122.99, 49.01], geometry: { type: 'Polygon', coordinates: square }
  }]);
  const [feature] = await mapFeatures.projectFeatures({ layer: FOOTPRINTS, projectId: 'p1', access: staff(), mapAccess: { level: 0 } });
  assert.deepStrictEqual([feature.bbox, feature.geometry], [[-123, 49, -122.99, 49.01], undefined]);
  assert.ok(store.specs.every(({ spec }) => !spec.query.includes('c["geometry"]')));
});

test("a project's feature cut off by the 101-feature stop still comes back with every part", async (t) => {
  const line = n => ({ type: 'LineString', coordinates: [[-123 + n, 49], [-122.9 + n, 49]] });
  const part = (n, extra) => ({ id: `${FOOTPRINTS}:load-1:A~${n}`, sourceId: 'A', projectId: 'p1', part: n, geometry: line(n), ...extra });
  const others = Array.from({ length: 199 }, (_, i) => ({
    id: `${FOOTPRINTS}:load-1:B${i}`, sourceId: `B${i}`, projectId: 'p1', geometry: line(0)
  }));
  const later = Array.from({ length: 150 }, (_, i) => part(i + 1));
  // A's later parts sit past the first page, which the 101-feature stop never reads, and fill more
  // than one page of the geometry read.
  stored(t, FOOTPRINTS, [part(0), ...others, ...later]);
  const features = await mapFeatures.projectFeatures({ layer: FOOTPRINTS, projectId: 'p1', access: staff(), mapAccess: { level: 0 }, geometry: true });
  const a = features.find(f => f.sourceId === 'A');
  assert.strictEqual(features.length, 100);
  assert.deepStrictEqual(a.geometry.coordinates, [part(0), ...later].map(p => p.geometry.coordinates));
});

test('consultation areas need the map consultation entitlement', async (t) => {
  stored(t, AREAS, [{ id: `${AREAS}:load-1:G1`, sourceId: 'G1', contacts: [{ contactName: 'Test Contact' }] }], { requiredMapLevel: 1 });
  const read = mapAccess => mapFeatures.featureBySourceId({ layer: AREAS, sourceId: 'G1', access: staff(), mapAccess });
  assert.strictEqual(await read({ level: 0, admin: false }), null);
  assert.strictEqual((await read({ level: 1, admin: false })).sourceId, 'G1');
});

test('a spatial query carries the layer filter and leaves out invalid geometry', async (t) => {
  const store = stored(t, FOOTPRINTS, []);
  await mapFeatures.intersecting({ layer: FOOTPRINTS, geometry: { type: 'Polygon', coordinates: square }, access: staff(), mapAccess: { level: 0 } });
  const { spec } = store.specs.find(s => s.container === 'mapFeatures');
  assert.match(spec.query, /c\.layer = @layer/);
  assert.match(spec.query, /ST_INTERSECTS\(c\.geometry, @geometry\)/);
  assert.match(spec.query, /c\.geometryValid = false/);
});

// The cap counts positions as the build job does (shapely `get_num_coordinates`): a ring's closing
// position is one of them.
const closedRing = positions => {
  const ring = Array.from({ length: positions - 1 }, (_, i) => [-123 + i * 1e-5, 49 + (i % 2) * 1e-5]);
  return { type: 'Polygon', coordinates: [[...ring, ring[0]]] };
};
const intersect = geometry => mapFeatures.intersecting({ layer: FOOTPRINTS, geometry, access: staff(), mapAccess: { level: 0 } });

test('a query geometry of exactly 4,096 positions, closing one included, is accepted', async (t) => {
  const store = stored(t, FOOTPRINTS, []);
  await intersect(closedRing(4096));
  assert.strictEqual(store.specs.length > 0, true);
});

test('a query geometry of 4,097 positions is refused before any query', async (t) => {
  const store = stored(t, FOOTPRINTS, []);
  await assert.rejects(intersect(closedRing(4097)), err => err.code === 'geometry-too-large' && err.status === 400);
  assert.strictEqual(store.specs.length, 0);
});

/** Stored rows of a line `sourceId` split into `parts` LineStrings. */
const splitLine = (sourceId, parts) => mapFeatures.storedRowsOf({
  id: `${FOOTPRINTS}:load-1:${sourceId}`, layer: FOOTPRINTS, loadId: 'load-1', sourceId, level: 2,
  geometry: { type: 'MultiLineString', coordinates: Array.from({ length: parts }, (_, i) => [[-123, 49 + i * 1e-4], [-122.9, 49 + i * 1e-4]]) }
}, FOOTPRINTS, 'load-1');
/** Part 0 of every line first, then part 1, so one feature's parts land on different pages. */
const interleaved = lines => lines.flat().sort((a, b) => a.part - b.part);
const ids = n => Array.from({ length: n }, (_, i) => `L${i}`);

test('one matching line of 101 parts is one feature, not too many', async (t) => {
  stored(t, FOOTPRINTS, splitLine('L1', 101));
  const { features, tooMany } = await intersect({ type: 'Polygon', coordinates: square });
  assert.strictEqual(features.length, 1);
  assert.strictEqual(tooMany, false);
});

test('100 split lines across pages are all returned once and not too many', async (t) => {
  stored(t, FOOTPRINTS, interleaved(ids(100).map(id => splitLine(id, 3))));
  const { features, tooMany } = await intersect({ type: 'Polygon', coordinates: square });
  assert.strictEqual(new Set(features.map(f => f.id)).size, 100);
  assert.strictEqual(tooMany, false);
});

test('101 split lines are too many, with 100 distinct features returned', async (t) => {
  stored(t, FOOTPRINTS, interleaved(ids(101).map(id => splitLine(id, 2))));
  const { features, tooMany } = await intersect({ type: 'Polygon', coordinates: square });
  assert.strictEqual(new Set(features.map(f => f.id)).size, 100);
  assert.strictEqual(tooMany, true);
});

test('no map repository query puts an ST_ function inside an aggregate', () => {
  const dir = path.join(__dirname, '..', '..', 'src', 'repositories');
  const text = ['map-features.js', 'map-layers.js'].map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  assert.doesNotMatch(text, /\b(COUNT|SUM|AVG|MIN|MAX)\s*\([^)]*ST_/i);
});

test('a multi-part line is stored one LineString per part and read back whole', async (t) => {
  const geometry = { type: 'MultiLineString', coordinates: [[[-123, 49], [-122.9, 49]], [[-122, 49], [-121.9, 49.1]]] };
  const rows = mapFeatures.storedRowsOf({
    id: `${FOOTPRINTS}:load-1:L1`, layer: FOOTPRINTS, loadId: 'load-1', sourceId: 'L1', level: 2, geometry
  }, FOOTPRINTS, 'load-1');
  assert.deepStrictEqual(rows.map(r => [r.id, r.geometry.type]), [
    [`${FOOTPRINTS}:load-1:L1~0`, 'LineString'], [`${FOOTPRINTS}:load-1:L1~1`, 'LineString']
  ]);
  stored(t, FOOTPRINTS, rows.reverse());
  const found = await mapFeatures.featureBySourceId({ layer: FOOTPRINTS, sourceId: 'L1', access: staff(), mapAccess: { level: 0 } });
  assert.deepStrictEqual(found.geometry, geometry);
  assert.strictEqual(found.id, `${FOOTPRINTS}:load-1:L1`);
});

test('a build row whose id does not match its source id is refused', () => {
  assert.throws(() => mapFeatures.storedRowsOf({
    id: `${FOOTPRINTS}:load-1:OTHER`, layer: FOOTPRINTS, loadId: 'load-1', sourceId: 'A', level: 2
  }, FOOTPRINTS, 'load-1'), err => err.code === 'bad-row');
});
