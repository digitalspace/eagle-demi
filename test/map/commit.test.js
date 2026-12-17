'use strict';

// The commit rules R1 to R5 for one `{loadId}` on `map-commit`, against an in-memory mapLayers and
// mapFeatures. Fixtures are synthetic.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const commit = require('../../src/map/commit');
const mapFeatures = require('../../src/repositories/map-features');
const { resolveAccess } = require('../../src/helpers/access-sql');
const { mapStore } = require('../helpers/map-store');

const LAYER = 'eao-project-features';
const NOW = Date.parse('2026-12-11T20:00:00Z');
const minutes = n => new Date(NOW + n * 60 * 1000).toISOString();
const staff = () => resolveAccess({ user: { realm_access: { roles: ['staff'] } } });

const square = [[[-123, 49], [-122.99, 49], [-122.99, 49.01], [-123, 49.01], [-123, 49]]];
const row = (loadId, sourceId, extra = {}) => ({
  id: `${LAYER}:${loadId}:${sourceId}`, layer: LAYER, loadId, sourceId, projectId: 'p1', kind: 'footprint',
  label: `Footprint ${sourceId}`, level: 2, geometry: { type: 'Polygon', coordinates: square }, contentHash: sourceId, ...extra
});
const report = (rows, extra = {}) => ({
  ok: true, layer: LAYER, counts: { rows }, sourceUpdatedAt: '2026-11-30T17:45:00.000Z',
  archive: { minZoom: 0, maxZoom: 12, bounds: [-123, 49, -122.99, 49.01], sourceLayers: [LAYER], projects: ['p1'] },
  warnings: [], ...extra
});
const LINK = { source: `${LAYER}/abc/EAO_PROJECT_DATA.gpkg`, projects: { 101: { projectId: 'p1', level: 4 } } };

/**
 * A layer whose current version is `load-1` (10 rows counted) and a built `load-2`. Build output and
 * queue are stubbed; returns the store plus what the stubs saw.
 */
function world(t, { descriptor = {}, load = {}, built = report(10), rows = [row('load-2', 'A')], projects, invalid } = {}) {
  const store = mapStore(t, { projects: projects || [{ id: 'p1', read: ['staff', 'idir', 'public'] }], invalid });
  store.layers.set(LAYER, {
    id: LAYER, type: 'layer', layer: LAYER, currentVersion: 'load-1', previousVersion: 'load-0',
    versionStartedAt: minutes(-120), rowCount: 10, commitLoad: null, commitLeaseUntil: null, requiredMapLevel: 0,
    _etag: '"e0"', ...descriptor
  });
  store.layers.set('load:load-2', {
    id: 'load:load-2', type: 'load', loadId: 'load-2', layer: LAYER, status: 'building', startedAt: minutes(-30), attempts: 0, ...load
  });
  store.features.set(`${LAYER}:load-1:A`, { ...row('load-1', 'A'), read: ['staff'] });
  const seen = { removed: [], written: {}, enqueued: [], hooks: {} };
  // Keyed on the whole blob name, so a read of another layer or load finds nothing and throws.
  const output = file => `${LAYER}/load-2/${file}`;
  const files = { [output('report.json')]: built, [output('link.json')]: LINK };
  const missing = key => new Error(`no build output ${key}`);
  t.mock.method(commit.storage, 'readJson', async (key) => {
    if (!Object.hasOwn(files, key)) throw missing(key);
    const file = key.split('/').pop();
    if (seen.hooks[file]) await seen.hooks[file]();
    return structuredClone(files[key]);
  });
  t.mock.method(commit.storage, 'readRows', async function* (key) {
    if (key !== output('features.ndjson')) throw missing(key);
    yield* structuredClone(rows);
  });
  t.mock.method(commit.storage, 'writeJson', async (key, value) => { seen.written[key] = value; });
  t.mock.method(commit.storage, 'removeArchive', async (layer, loadId) => { seen.removed.push(`${layer}/${loadId}`); });
  t.mock.method(commit.storage, 'enqueueBuild', async (loadId) => { seen.enqueued.push(loadId); });
  return { store, seen, descriptor: () => store.layers.get(LAYER), load: id => store.layers.get(`load:${id}`) };
}

test('a load commits: rows written as read[], version flipped, previous archive deleted, style kept', async (t) => {
  const style = { paint: { 'line-color': ['match', ['get', 'label'], 'Sample Area 1', '#ff7f7f', '#000000'] }, minZoom: 6 };
  const w = world(t, { descriptor: { style } });
  assert.strictEqual(await commit.commitLoad('load-2', NOW), 'committed');
  assert.deepStrictEqual(w.descriptor().style, style);
  assert.strictEqual(w.descriptor().currentVersion, 'load-2');
  assert.strictEqual(w.descriptor().previousVersion, 'load-1');
  assert.strictEqual(w.descriptor().commitLoad, null);
  assert.strictEqual(w.load('load-2').status, 'committed');
  assert.deepStrictEqual(w.store.features.get(`${LAYER}:load-2:A`).read, ['staff']);
  assert.deepStrictEqual(w.seen.removed, [`${LAYER}/load-1`]);
});

test('T1: a redelivered message for a load left committing with an expired lease finishes and flips', async (t) => {
  const w = world(t, {
    descriptor: { commitLoad: 'load-2', commitLeaseUntil: minutes(-1) },
    load: { status: 'committing', attempts: 1 }
  });
  assert.strictEqual(await commit.commitLoad('load-2', NOW), 'committed');
  assert.strictEqual(w.descriptor().currentVersion, 'load-2');
  assert.strictEqual(w.load('load-2').attempts, 2);
});

test('T2: a live lease for another load throws and writes no rows', async (t) => {
  const w = world(t, { descriptor: { commitLoad: 'load-9', commitLeaseUntil: minutes(10) } });
  await assert.rejects(commit.commitLoad('load-2', NOW), /committing load load-9/);
  assert.strictEqual(w.store.bulkCalls, 0);
  assert.strictEqual(w.load('load-2').status, 'building');
});

test('T3: currentVersion already this load, status committing: committed, previous archive deleted, no rows', async (t) => {
  const w = world(t, { descriptor: { currentVersion: 'load-2', previousVersion: 'load-1' }, load: { status: 'committing' } });
  assert.strictEqual(await commit.commitLoad('load-2', NOW), 'committed');
  assert.strictEqual(w.load('load-2').status, 'committed');
  assert.deepStrictEqual(w.seen.removed, [`${LAYER}/load-1`]);
  assert.strictEqual(w.store.bulkCalls, 0);
});

test('T4: a duplicate message for a committed load changes nothing', async (t) => {
  const w = world(t, { load: { status: 'committed' } });
  const before = structuredClone([...w.store.layers.values()]);
  assert.strictEqual(await commit.commitLoad('load-2', NOW), 'done');
  assert.deepStrictEqual([...w.store.layers.values()], before);
  assert.strictEqual(w.store.bulkCalls, 0);
  assert.deepStrictEqual(w.seen.removed, []);
});

test('T5: an older load arriving after a newer commit is superseded with no row writes', async (t) => {
  const w = world(t, { load: { startedAt: minutes(-300) } });
  assert.strictEqual(await commit.commitLoad('load-2', NOW), 'superseded');
  assert.strictEqual(w.load('load-2').status, 'superseded');
  assert.strictEqual(w.descriptor().currentVersion, 'load-1');
  assert.strictEqual(w.store.bulkCalls, 0);
});

test('T6: a project narrowed since the build enqueues a rebuild at the live level, then supersedes the load', async (t) => {
  const w = world(t, { projects: [{ id: 'p1', read: ['team'] }] });
  assert.strictEqual(await commit.commitLoad('load-2', NOW), 'superseded');
  const [rebuildId] = w.seen.enqueued;
  assert.strictEqual(w.load(rebuildId).status, 'building');
  assert.strictEqual(w.seen.written[`${LAYER}/${rebuildId}/link.json`].projects[101].level, 1);
  assert.strictEqual(w.load('load-2').status, 'superseded');
  assert.strictEqual(w.descriptor().currentVersion, 'load-1');
  assert.strictEqual(w.descriptor().commitLoad, null);
});

test('a rebuild of an approved shrinking load keeps its allowShrink and uploader', async (t) => {
  const w = world(t, {
    built: report(8), projects: [{ id: 'p1', read: ['team'] }], load: { allowShrink: true, uploadedBy: 'admin-1' }
  });
  await commit.commitLoad('load-2', NOW);
  const rebuild = w.load(w.seen.enqueued[0]);
  assert.strictEqual(rebuild.allowShrink, true);
  assert.strictEqual(rebuild.uploadedBy, 'admin-1');
});

test('T6: when the rebuild enqueue throws, the load stays committing and the message throws', async (t) => {
  const w = world(t, { projects: [{ id: 'p1', read: ['team'] }] });
  commit.storage.enqueueBuild.mock.mockImplementation(async () => { throw new Error('queue down'); });
  await assert.rejects(commit.commitLoad('load-2', NOW), /queue down/);
  assert.strictEqual(w.load('load-2').status, 'committing');
  assert.strictEqual(w.descriptor().currentVersion, 'load-1');
});

test('T7: the flip fails on a stale etag and nothing else changes', async (t) => {
  const w = world(t);
  w.seen.hooks['link.json'] = async () => { w.store.bumpEtag(LAYER); };
  await assert.rejects(commit.commitLoad('load-2', NOW), err => err.code === 412);
  assert.strictEqual(w.descriptor().currentVersion, 'load-1');
  assert.strictEqual(w.load('load-2').status, 'committing');
  assert.deepStrictEqual(w.seen.removed, []);
});

test('85 percent of the current rows is refused, writes no rows and releases the lease', async (t) => {
  const w = world(t, { built: report(85), descriptor: { rowCount: 100 } });
  assert.strictEqual(await commit.commitLoad('load-2', NOW), 'refused');
  assert.strictEqual(w.load('load-2').status, 'refused');
  assert.strictEqual(w.load('load-2').reason.code, 'shrink');
  assert.strictEqual(w.descriptor().commitLoad, null);
  assert.strictEqual(w.store.bulkCalls, 0);
});

test('a load record with allowShrink passes the shrink guard', async (t) => {
  const w = world(t, { built: report(8), load: { allowShrink: true } });
  assert.strictEqual(await commit.commitLoad('load-2', NOW), 'committed');
  assert.strictEqual(w.descriptor().currentVersion, 'load-2');
});

test('a report with ok false fails the load with its error and writes no rows', async (t) => {
  const error = { code: 'missing-field', message: 'EAOPoly has no field GISAdjuste' };
  const w = world(t, { built: { ok: false, layer: LAYER, loadId: 'load-2', error } });
  assert.strictEqual(await commit.commitLoad('load-2', NOW), 'failed');
  assert.deepStrictEqual(w.load('load-2').reason, error);
  assert.strictEqual(w.load('load-2').report.ok, false);
  assert.strictEqual(w.descriptor().commitLoad, null);
  assert.strictEqual(w.store.bulkCalls, 0);
});

test('invalid geometry is marked on the row and counted on the load', async (t) => {
  const w = world(t, { rows: [row('load-2', 'A'), row('load-2', 'B')], invalid: [`${LAYER}:load-2:B`] });
  await commit.commitLoad('load-2', NOW);
  assert.strictEqual(w.store.features.get(`${LAYER}:load-2:B`).geometryValid, false);
  assert.strictEqual(w.store.features.get(`${LAYER}:load-2:A`).geometryValid, true);
  assert.strictEqual(w.load('load-2').counts.invalidGeometry, 1);
});

test('during a commit a read returns the previous version; after the flip, the new one', async (t) => {
  const w = world(t, { rows: [row('load-2', 'A', { label: 'new' })] });
  const read = () => mapFeatures.featureBySourceId({ layer: LAYER, sourceId: 'A', access: staff(), mapAccess: { level: 0 } });
  let during;
  w.seen.hooks['link.json'] = async () => { during = await read(); };
  await commit.commitLoad('load-2', NOW);
  assert.strictEqual(during.loadId, 'load-1');
  assert.strictEqual((await read()).label, 'new');
});

test('a message naming no valid load id is dropped', async (t) => {
  const w = world(t);
  assert.strictEqual(await commit.commitMessage('{"loadId":"../x"}'), 'invalid');
  assert.strictEqual(w.load('load-2').status, 'building');
});
