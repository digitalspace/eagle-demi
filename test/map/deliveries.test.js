'use strict';

// The `mapSettle` tick: scan verdicts on deliveries, timeouts, the sweeper, row cleanup and the narrowing
// check, against an in-memory mapLayers, mapFeatures and map account. Fixtures are synthetic.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const deliveries = require('../../src/map/deliveries');
const scan = require('../../src/map/scan');
const commit = require('../../src/map/commit');
const mapFeatures = require('../../src/repositories/map-features');
const cosmos = require('../../src/db/cosmos-nosql');
const { readForLevel } = require('../../src/helpers/access-sql');
const { mapStore } = require('../helpers/map-store');
const { useEnv } = require('../helpers/sync-out-eagle');
const { fakeAccount, recordLogs } = require('../intake/fakes');

const LAYER = 'eao-project-features';
const NOW = Date.parse('2026-12-11T20:00:00Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const ago = ms => new Date(NOW - ms).toISOString();
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const KEPT = `${LAYER}/${'a'.repeat(64)}/EAO.gpkg`;

/** A delivery uploaded 10 minutes ago and tagged by Defender a minute later, unless `scanTime` says otherwise. */
function uploaded(result, { scanTime = ago(9 * MINUTE) } = {}) {
  const tags = result === undefined ? {} : { 'Malware Scanning scan result': result, 'Malware Scanning scan time UTC': scanTime };
  return { bytes: Buffer.from(`GPKG ${result}`), etag: '"0x2"', lastModified: new Date(NOW - 10 * MINUTE), tags };
}

const delivery = (loadId, extra = {}) => ({
  loadId, status: 'scanning', startedAt: ago(10 * MINUTE), fileName: 'EAO.gpkg', blob: `deliveries/${loadId}/EAO.gpkg`,
  allowShrink: false, uploadedBy: 'gis.admin', ...extra
});
const featureRow = (loadId, sourceId) => ({ id: `${LAYER}:${loadId}:${sourceId}`, layer: LAYER, loadId, sourceId, projectId: 'p1' });

/** A layer whose current version is `load-1`, plus `loads`, `rows` and `incoming` blobs. Storage writes are recorded. */
function world(t, { loads = [], rows = [], incoming = {}, descriptor = {}, projects } = {}) {
  useEnv(t, { MAP_STORAGE_ACCOUNT: 'eaglemaptest' });
  const store = mapStore(t, {
    projects: projects || [
      { id: 'p1', trackProjectId: 101, read: readForLevel(2) },
      { id: 'p2', trackProjectId: 202, read: ['compliance'] },
      { id: 'p3', read: readForLevel(4) }
    ]
  });
  store.layers.set(LAYER, {
    id: LAYER, type: 'layer', layer: LAYER, currentVersion: 'load-1', previousVersion: null, versionStartedAt: ago(48 * HOUR),
    archiveProjects: ['p1'], commitLoad: null, commitLeaseUntil: null, requiredMapLevel: 0, _etag: '"e0"', ...descriptor
  });
  const all = [{ loadId: 'load-1', status: 'committed', startedAt: ago(48 * HOUR), source: KEPT, digest: 'a'.repeat(64) }, ...loads];
  for (const load of all) store.layers.set(`load:${load.loadId}`, { id: `load:${load.loadId}`, type: 'load', layer: LAYER, attempts: 0, ...load });
  for (const row of rows) store.features.set(row.id, row);

  const account = fakeAccount(incoming);
  account.containers.sources = new Map();
  t.mock.method(scan, 'incoming', () => account.blobs.quarantine());
  const seen = { written: {}, builds: [], commits: [], apiReads: [] };
  t.mock.method(deliveries.storage, 'writeJson', async (key, value) => { seen.written[key] = value; });
  t.mock.method(deliveries.storage, 'enqueueBuild', async (loadId) => { seen.builds.push(loadId); });
  t.mock.method(deliveries.storage, 'enqueueCommit', async (loadId) => { seen.commits.push(loadId); });
  t.mock.method(deliveries.storage, 'digestOf', async (blob) => {
    seen.apiReads.push(blob);
    return sha(account.containers.incoming.get(blob).bytes);
  });
  t.mock.method(deliveries.storage, 'keep', async (blob, _stat, source) => {
    seen.apiReads.push(blob);
    account.containers.sources.set(source, account.containers.incoming.get(blob));
  });
  t.mock.method(deliveries.storage, 'removeIncoming', async (blob) => { account.containers.incoming.delete(blob); });
  const scanned = [];
  t.mock.method(cosmos, 'queryValue', async (_container, spec) => { scanned.push(spec.parameters); return 1234; });
  const logs = recordLogs(t);
  const load = id => store.layers.get(`load:${id}`);
  const newLoads = () => [...store.layers.values()].filter(item => item.type === 'load' && item.rebuildOf);
  return { store, account, seen, logs, load, newLoads, scanned, tick: () => deliveries.settleTick(NOW) };
}

test('a clean delivery is kept in sources by digest, linked and queued for its build', async (t) => {
  const blob = uploaded('No threats found');
  const w = world(t, { loads: [delivery('d-1')], incoming: { 'deliveries/d-1/EAO.gpkg': blob } });
  await w.tick();

  const source = `${LAYER}/${sha(blob.bytes)}/EAO.gpkg`;
  assert.strictEqual(w.load('d-1').status, 'building');
  assert.strictEqual(w.load('d-1').source, source);
  assert.strictEqual(w.load('d-1').scanSizeBytes, blob.bytes.length);
  assert.ok(w.account.containers.sources.has(source));
  assert.strictEqual(w.account.containers.incoming.has('deliveries/d-1/EAO.gpkg'), false);
  // The sealed project and the one without a Track id link nothing.
  assert.deepStrictEqual(w.seen.written[`${LAYER}/d-1/link.json`], { source, projects: { 101: { projectId: 'p1', level: 2 } } });
  assert.deepStrictEqual(w.seen.builds, ['d-1']);
});

test('nothing reads a delivery before a clean verdict', async (t) => {
  const w = world(t, {
    loads: [delivery('waiting'), delivery('stale'), delivery('bad')],
    incoming: {
      'deliveries/waiting/EAO.gpkg': uploaded(undefined),
      'deliveries/stale/EAO.gpkg': uploaded('No threats found', { scanTime: ago(11 * MINUTE) }),
      'deliveries/bad/EAO.gpkg': uploaded('Malicious')
    }
  });
  await w.tick();
  assert.deepStrictEqual(w.seen.apiReads, []);
  assert.deepStrictEqual(w.seen.builds, []);
  assert.strictEqual(w.load('waiting').status, 'scanning');
  assert.strictEqual(w.load('stale').status, 'scanning');
});

test('an unclean delivery ends in quarantine and the load is refused', async (t) => {
  const w = world(t, { loads: [delivery('bad')], incoming: { 'deliveries/bad/EAO.gpkg': uploaded('Malicious') } });
  await w.tick();
  assert.strictEqual(w.load('bad').status, 'refused');
  assert.strictEqual(w.load('bad').reason.code, 'malicious');
  assert.ok(w.account.containers.quarantine.has('deliveries/bad/EAO.gpkg'));
  assert.strictEqual(w.account.containers.incoming.has('deliveries/bad/EAO.gpkg'), false);
});

test('a load scanning for 6 hours fails as scan-timeout, its untagged file quarantined', async (t) => {
  const w = world(t, {
    loads: [delivery('slow', { startedAt: ago(6 * HOUR) }), delivery('none', { startedAt: ago(6 * HOUR) }),
      delivery('young', { startedAt: ago(6 * HOUR - MINUTE) })],
    incoming: { 'deliveries/slow/EAO.gpkg': uploaded(undefined), 'deliveries/young/EAO.gpkg': uploaded(undefined) }
  });
  await w.tick();
  assert.deepStrictEqual(['slow', 'none', 'young'].map(id => [w.load(id).status, w.load(id).reason?.code]),
    [['failed', 'scan-timeout'], ['failed', 'scan-timeout'], ['scanning', undefined]]);
  assert.ok(w.account.containers.quarantine.has('deliveries/slow/EAO.gpkg'));
});

test('a delivery whose build enqueue fails goes back to scanning and is retried on the next tick', async (t) => {
  const w = world(t, { loads: [delivery('d-1')], incoming: { 'deliveries/d-1/EAO.gpkg': uploaded('No threats found') } });
  const sent = [];
  t.mock.method(deliveries.storage, 'enqueueBuild', async (loadId) => {
    if (sent.push(loadId) === 1) throw new Error('queue unavailable');
  });
  await w.tick();
  assert.strictEqual(w.load('d-1').status, 'scanning');
  assert.ok(w.account.containers.incoming.has('deliveries/d-1/EAO.gpkg'));
  await w.tick();
  assert.strictEqual(w.load('d-1').status, 'building');
  assert.deepStrictEqual(sent, ['d-1', 'd-1']);
});

test('a building load past the job timeout fails; a stalled commit is queued again, then fails after 5 attempts', async (t) => {
  const w = world(t, {
    loads: [
      { loadId: 'late', status: 'building', startedAt: ago(2 * HOUR), buildingAt: ago(71 * MINUTE) },
      { loadId: 'ok', status: 'building', startedAt: ago(2 * HOUR), buildingAt: ago(69 * MINUTE) },
      { loadId: 'stuck', status: 'committing', startedAt: ago(3 * HOUR), attempts: 2 },
      { loadId: 'spent', status: 'committing', startedAt: ago(3 * HOUR), attempts: 5 }
    ],
    descriptor: { commitLoad: 'stuck', commitLeaseUntil: ago(MINUTE) }
  });
  await w.tick();
  assert.strictEqual(w.load('late').reason.code, 'build-timeout');
  assert.strictEqual(w.load('ok').status, 'building');
  assert.deepStrictEqual(w.seen.commits, ['stuck']);
  assert.strictEqual(w.load('spent').status, 'failed');
});

test('a committing load under a live lease is left alone', async (t) => {
  const w = world(t, {
    loads: [{ loadId: 'busy', status: 'committing', startedAt: ago(HOUR), attempts: 1 }],
    descriptor: { commitLoad: 'busy', commitLeaseUntil: new Date(NOW + MINUTE).toISOString() }
  });
  await w.tick();
  assert.deepStrictEqual(w.seen.commits, []);
});

test('rows of finished loads that are not current are deleted; current and committing rows stay', async (t) => {
  const kept = ['load-1', 'c'];
  const gone = ['load-0', 's', 'f', 'r'];
  const w = world(t, {
    loads: [
      { loadId: 'load-0', status: 'committed', startedAt: ago(72 * HOUR) },
      { loadId: 's', status: 'superseded', startedAt: ago(5 * HOUR) },
      { loadId: 'f', status: 'failed', startedAt: ago(5 * HOUR) },
      { loadId: 'r', status: 'refused', startedAt: ago(5 * HOUR) },
      { loadId: 'c', status: 'committing', startedAt: ago(HOUR), attempts: 1 }
    ],
    rows: [...kept, ...gone].flatMap(id => [featureRow(id, 'A'), featureRow(id, 'B~0')]),
    descriptor: { commitLoad: 'c', commitLeaseUntil: new Date(NOW + MINUTE).toISOString() }
  });
  await w.tick();
  const left = new Set([...w.store.features.values()].map(row => row.loadId));
  assert.deepStrictEqual([...left].sort(), [...kept].sort());
  assert.deepStrictEqual(gone.map(id => typeof w.load(id).rowsClearedAt), gone.map(() => 'string'));
  assert.strictEqual(w.load('load-1').rowsClearedAt, undefined);
});

test('an interrupted row delete is finished on the next tick', async (t) => {
  const w = world(t, {
    loads: [{ loadId: 'load-0', status: 'committed', startedAt: ago(72 * HOUR) }],
    rows: [featureRow('load-0', 'A'), featureRow('load-0', 'B')]
  });
  const real = mapFeatures.deleteRows;
  let calls = 0;
  t.mock.method(mapFeatures, 'deleteRows', async (...args) => {
    calls += 1;
    if (calls === 1) throw new Error('bulk delete failed');
    return real(...args);
  });
  await w.tick();
  assert.strictEqual(w.store.features.size, 2);
  assert.strictEqual(w.load('load-0').rowsClearedAt, undefined);
  await w.tick();
  assert.strictEqual(w.store.features.size, 0);
  assert.strictEqual(typeof w.load('load-0').rowsClearedAt, 'string');
});

const narrowedProjects = [{ id: 'p1', trackProjectId: 101, read: readForLevel(1) }];

test('a narrowed archive project starts a rebuild from the current version kept delivery', async (t) => {
  const w = world(t, { projects: narrowedProjects });
  await w.tick();
  const [rebuilt] = w.newLoads();
  assert.strictEqual(rebuilt.rebuildOf, 'load-1');
  assert.strictEqual(rebuilt.source, KEPT);
  assert.deepStrictEqual(w.seen.written[`${LAYER}/${rebuilt.loadId}/link.json`], { source: KEPT, projects: { 101: { projectId: 'p1', level: 1 } } });
  assert.deepStrictEqual(w.seen.builds, [rebuilt.loadId]);
});

test('the narrowing check starts nothing while the layer has a load scanning, building or committing', async (t) => {
  const inFlight = {
    scanning: delivery('d-1'),
    building: { loadId: 'b-1', status: 'building', startedAt: ago(MINUTE), buildingAt: ago(MINUTE) },
    committing: { loadId: 'c-1', status: 'committing', startedAt: ago(HOUR), attempts: 1 }
  };
  for (const [status, load] of Object.entries(inFlight)) {
    await t.test(status, async (st) => {
      const w = world(st, {
        projects: narrowedProjects, loads: [load],
        descriptor: { commitLoad: 'c-1', commitLeaseUntil: new Date(NOW + MINUTE).toISOString() }
      });
      await w.tick();
      assert.deepStrictEqual(w.newLoads(), []);
      assert.deepStrictEqual(w.seen.builds, []);
    });
  }
});

test('a narrowing rebuild that failed or was refused is not started again', async (t) => {
  for (const status of ['failed', 'refused']) {
    await t.test(status, async (st) => {
      const w = world(st, {
        projects: narrowedProjects,
        loads: [{ loadId: 'rb-1', status, rebuildOf: 'load-1', startedAt: ago(HOUR), rowsClearedAt: ago(HOUR) }]
      });
      await w.tick();
      assert.deepStrictEqual(w.newLoads().map(load => load.loadId), ['rb-1']);
      assert.deepStrictEqual(w.seen.builds, []);
    });
  }
});

test('no row is deleted in a tick that could not read every layer descriptor', async (t) => {
  const w = world(t, {
    loads: [{ loadId: 'load-0', status: 'committed', startedAt: ago(72 * HOUR) }],
    rows: [featureRow('load-1', 'A'), featureRow('load-0', 'A')]
  });
  const read = cosmos.readItem;
  t.mock.method(cosmos, 'readItem', async (container, id, key) => {
    if (id === LAYER) throw new Error('descriptor read failed');
    return read(container, id, key);
  });
  await w.tick();
  assert.strictEqual(w.store.features.size, 2);
  assert.strictEqual(w.load('load-1').rowsClearedAt, undefined);
});

test('each tick logs the month-to-date scanned bytes the cap alert reads', async (t) => {
  const w = world(t);
  await w.tick();
  assert.deepStrictEqual(w.logs.info.filter(l => l.message.startsWith('[map-settle] month-to-date')).map(l => l.message),
    ['[map-settle] month-to-date scannedBytes=1234']);
  assert.deepStrictEqual(w.scanned[0].filter(p => p.name !== '@type').map(p => p.value), ['2026-12-01', '2027-01-01']);
});

test('the report summary, warnings capped at 1,000, is on the load record after the commit', async (t) => {
  const w = world(t, { loads: [{ loadId: 'load-2', status: 'building', startedAt: ago(HOUR) }] });
  const warnings = Array.from({ length: 1001 }, (_, i) => ({ code: 'repaired-geometry', sourceId: `S${i}` }));
  const report = {
    ok: true, layer: LAYER, counts: { rows: 1 }, sourceDigest: 'b'.repeat(64), warnings,
    archive: { minZoom: 0, maxZoom: 12, bounds: [-123, 49, -122.9, 49.1], sourceLayers: [LAYER], projects: ['p1'] }
  };
  const files = { 'report.json': report, 'link.json': { source: KEPT, projects: { 101: { projectId: 'p1', level: 2 } } } };
  t.mock.method(commit.storage, 'readJson', async key => structuredClone(files[key.split('/').pop()]));
  t.mock.method(commit.storage, 'readRows', async function* () {
    yield { ...featureRow('load-2', 'A'), level: 2, geometry: { type: 'Point', coordinates: [-123, 49] } };
  });
  t.mock.method(commit.storage, 'removeArchive', async () => {});
  assert.strictEqual(await commit.commitLoad('load-2', NOW), 'committed');
  const summary = w.load('load-2').report;
  assert.strictEqual(summary.warningCount, 1001);
  assert.strictEqual(summary.warnings.length, 1000);
  assert.strictEqual(summary.sourceDigest, 'b'.repeat(64));
});
