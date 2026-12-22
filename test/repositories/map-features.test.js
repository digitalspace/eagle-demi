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
const { logger } = require('../../src/utils/logger');
const cosmos = require('../../src/db/cosmos-nosql');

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
  const { features: [feature] } = await mapFeatures.projectFeatures({ layer: FOOTPRINTS, projectId: 'p1', access: staff(), mapAccess: { level: 0 } });
  assert.deepStrictEqual([feature.bbox, feature.geometry], [[-123, 49, -122.99, 49.01], undefined]);
  assert.ok(store.specs.every(({ spec }) => !spec.query.includes('c["geometry"]')));
});

const projectRead = (extra = {}) => mapFeatures.projectFeatures({ layer: FOOTPRINTS, projectId: 'p1', access: staff(), mapAccess: { level: 0 }, ...extra });
const plainRows = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({
  id: `${FOOTPRINTS}:load-1:B${i}`, sourceId: `B${i}`, projectId: 'p1', ...extra
}));

test('a project of 427 features returns all 427 and complete true', async (t) => {
  stored(t, FOOTPRINTS, plainRows(427));
  const { features, complete } = await projectRead();
  assert.strictEqual(new Set(features.map(f => f.sourceId)).size, 427);
  assert.strictEqual(complete, true);
});

test('geometry=true returns every feature of a 200-feature project with its geometry, a part split across pages whole', async (t) => {
  const line = n => ({ type: 'LineString', coordinates: [[-123 + n, 49], [-122.9 + n, 49]] });
  const part = n => ({ id: `${FOOTPRINTS}:load-1:A~${n}`, sourceId: 'A', projectId: 'p1', part: n, geometry: line(n) });
  const later = Array.from({ length: 150 }, (_, i) => part(i + 1));
  // A's later parts sit two pages after its first one.
  stored(t, FOOTPRINTS, [part(0), ...plainRows(199, { geometry: line(0) }), ...later]);
  const { features, complete } = await projectRead({ geometry: true });
  assert.strictEqual(features.length, 200);
  assert.ok(features.every(f => f.geometry));
  assert.deepStrictEqual(features.find(f => f.sourceId === 'A').geometry.coordinates, [part(0), ...later].map(p => p.geometry.coordinates));
  assert.strictEqual(complete, true);
});

test('past the row bound the answer has complete false and a warn is logged', async (t) => {
  const warn = t.mock.method(logger, 'warn', () => {});
  stored(t, FOOTPRINTS, []);
  // A plain pager over 20,001 rows: the store's per-page filter makes this read take seconds.
  const rows = plainRows(20001);
  const storeQuery = cosmos.query;
  t.mock.method(cosmos, 'query', async (container, spec, options = {}) => {
    if (container !== 'mapFeatures') return storeQuery(container, spec, options);
    const from = Number(options.continuationToken || 0);
    const to = from + options.maxItemCount;
    return { items: rows.slice(from, to), continuationToken: to < rows.length ? String(to) : undefined };
  });
  const { features, complete } = await projectRead();
  assert.strictEqual(complete, false);
  assert.strictEqual(features.length, 20000);
  assert.strictEqual(warn.mock.callCount(), 1);
});

test('features come newest dateReceived first, missing dates last, then label, then sourceId', async (t) => {
  const row = (sourceId, dateReceived, label) => ({ id: `${FOOTPRINTS}:load-1:${sourceId}`, sourceId, projectId: 'p1', dateReceived, label });
  stored(t, FOOTPRINTS, [
    row('S6', undefined, 'a'), row('S4', '2024-05-01', 'b'), row('S5', '2023-01-01', 'a'),
    row('S2', '2024-05-01', 'b'), row('S3', '2024-05-01', 'a'), row('S1', '2025-01-01', 'z')
  ]);
  const { features } = await projectRead();
  assert.deepStrictEqual(features.map(f => f.sourceId), ['S1', 'S3', 'S2', 'S4', 'S5', 'S6']);
});

const G1 = { id: `${AREAS}:load-1:G1`, sourceId: 'G1', contacts: [{ contactName: 'Test Contact' }] };
const readArea = mapAccess => mapFeatures.featureBySourceId({ layer: AREAS, sourceId: 'G1', access: staff(), mapAccess });
const ENTITLED = { level: 1, consultation: true, admin: false };
const ADMIN_ONLY = { level: 2, consultation: false, admin: true };

test('consultation areas open on the consultation entitlement, never on map admin alone', async (t) => {
  stored(t, AREAS, [G1], { requiredMapLevel: 1 });
  assert.strictEqual(await readArea(ADMIN_ONLY), null);
  assert.strictEqual((await readArea(ENTITLED)).sourceId, 'G1');
});

test('a stored consultation record with no level stays closed without the entitlement', async (t) => {
  const store = stored(t, AREAS, [G1]);
  delete store.layers.get(AREAS).requiredMapLevel;
  assert.strictEqual(await readArea(ADMIN_ONLY), null);
});

test('a stored level above 1 closes the layer to everyone', async (t) => {
  stored(t, AREAS, [G1], { requiredMapLevel: 2 });
  assert.strictEqual(await readArea({ level: 2, consultation: true, admin: true }), null);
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

test("a project's split-part rows across many pages merge into one feature each", async (t) => {
  stored(t, FOOTPRINTS, interleaved(ids(150).map(id => splitLine(id, 3))).map(row => ({ ...row, projectId: 'p1' })));
  const { features } = await projectRead();
  assert.deepStrictEqual(features.map(f => f.id).sort(), ids(150).map(id => `${FOOTPRINTS}:load-1:${id}`).sort());
});

test("a project's split feature read without geometry is invalid when a later part is", async (t) => {
  const [first, second] = splitLine('L1', 2).map(row => ({ ...row, projectId: 'p1' }));
  stored(t, FOOTPRINTS, [first, { ...second, geometryValid: false }]);
  const { features: [feature] } = await projectRead();
  assert.strictEqual(feature.geometryValid, false);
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
