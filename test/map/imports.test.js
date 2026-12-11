'use strict';

// Imported map layers: the settle step, the import job's done message and the owner-only routes, against
// an in-memory `userdata` container, map account and queue. Fixtures are synthetic.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const imports = require('../../src/map/imports');
const scan = require('../../src/map/scan');
const { completeImport } = require('../../src/map/import-complete');
const cosmos = require('../../src/db/cosmos-nosql');
const queueClient = require('../../src/jobs/queue-client');
const audit = require('../../src/utils/audit');
const controller = require('../../src/controllers/map/imports');
const { mockRes } = require('../helpers/mock-res');
const { useEnv } = require('../helpers/sync-out-eagle');
const { fakeAccount, recordLogs } = require('../intake/fakes');

const NOW = Date.parse('2026-12-11T20:00:00Z');
const MINUTE = 60 * 1000;
const ago = ms => new Date(NOW - ms).toISOString();
const ALICE = '0a0a0a0a-0000-4000-8000-000000000001';
const BOB = '0b0b0b0b-0000-4000-8000-000000000002';
const ID = '11111111-2222-4333-8444-555555555555';

/** An upload made 10 minutes ago and tagged by Defender a minute later. */
function uploaded(result, { scanTime = ago(9 * MINUTE) } = {}) {
  const tags = result === undefined ? {} : { 'Malware Scanning scan result': result, 'Malware Scanning scan time UTC': scanTime };
  return { bytes: Buffer.from(`{"type":"FeatureCollection"} ${result}`), etag: '"0x2"', lastModified: new Date(NOW - 10 * MINUTE), tags };
}

const record = (importId, userId, extra = {}) => ({
  id: `mapImport:${importId}`, userId, type: 'mapImport', importId, name: 'Sites', fileName: 'sites.geojson', size: 100,
  blob: `imports/${importId}/sites.geojson`, status: 'scanning', createdAt: ago(10 * MINUTE), ...extra
});

/** `userdata` rows keyed by partition and id; patch honours the `c.status = '<x>'` condition the code sends. */
function userdataStore(t, rows) {
  const items = new Map(rows.map(row => [`${row.userId}|${row.id}`, structuredClone(row)]));
  const key = (id, partition) => `${partition}|${id}`;
  const inPartition = partition => [...items.values()].filter(row => partition === undefined || row.userId === partition);
  t.mock.method(cosmos, 'readItem', async (c, id, partition) => structuredClone(items.get(key(id, partition)) || null));
  t.mock.method(cosmos, 'upsert', async (c, item) => { items.set(key(item.id, item.userId), structuredClone(item)); return item; });
  t.mock.method(cosmos, 'remove', async (c, id, partition) => items.delete(key(id, partition)));
  t.mock.method(cosmos, 'query', async (c, spec, opts = {}) => {
    const open = (spec.parameters.find(p => p.name === '@open') || {}).value;
    return { items: inPartition(opts.partitionKey).filter(row => !open || (row.type === 'mapImport' && open.includes(row.status))).map(row => structuredClone(row)) };
  });
  t.mock.method(cosmos, 'queryValue', async (c, spec, opts) => inPartition(opts.partitionKey).filter(row => row.type === 'mapImport').length);
  t.mock.method(cosmos, 'patch', async (c, id, partition, operations, condition) => {
    const row = items.get(key(id, partition));
    if (!row) throw Object.assign(new Error('Not Found'), { code: 404 });
    const wanted = condition && condition.match(/c\.status = '([a-z]+)'/);
    if (wanted && row.status !== wanted[1]) throw Object.assign(new Error('Precondition Failed'), { code: 412 });
    for (const { path, value } of operations) row[path.slice(1)] = value;
    return structuredClone(row);
  });
  return { get: (userId, importId) => items.get(key(`mapImport:${importId}`, userId)), items };
}

/** Imports on, with `rows` stored, `incoming` blobs in the map account, and every blob and queue call recorded. */
function world(t, { rows = [], incoming = {} } = {}) {
  useEnv(t, { MAP_STORAGE_ACCOUNT: 'eaglemaptest', MAP_IMPORT_QUEUE: 'map-import', AzureWebJobsStorage__accountName: 'demifunctest' });
  const store = userdataStore(t, rows);
  const account = fakeAccount(incoming);
  account.containers.imports = new Map();
  t.mock.method(scan, 'incoming', () => account.blobs.quarantine());
  const seen = { sent: [], apiReads: [], removed: [], links: [] };
  t.mock.method(queueClient, 'queueClientFor', ({ name }) => ({ sendMessage: async (text) => { seen.sent.push([name, JSON.parse(text)]); } }));
  t.mock.method(imports.storage, 'keep', async (blob, _stat, source) => {
    seen.apiReads.push(blob);
    account.containers.imports.set(source, account.containers.incoming.get(blob));
  });
  t.mock.method(imports.storage, 'removeIncoming', async (blob) => { seen.removed.push(`incoming/${blob}`); account.containers.incoming.delete(blob); });
  t.mock.method(imports.storage, 'removeImportBlob', async (key) => { seen.removed.push(`imports/${key}`); account.containers.imports.delete(key); });
  t.mock.method(imports.storage, 'uploadUrl', async (blob) => `https://eaglemaptest.blob.core.windows.net/incoming/${blob}?sig=redacted`);
  const audits = [];
  t.mock.method(audit, 'auditEvent', (req, event) => audits.push(event));
  const logs = recordLogs(t);
  return { store, account, seen, audits, logs, tick: () => imports.settleTick(NOW) };
}

const caller = (sub, extra = {}) => ({ user: { sub, realm_access: { roles: ['staff'] } }, query: {}, params: {}, ...extra });

async function call(handler, req) {
  const res = mockRes();
  await handler(req, res);
  return res;
}

test('a clean upload is copied to the import source and queued on map-import, never map-build', async (t) => {
  const w = world(t, { rows: [record(ID, ALICE)], incoming: { [`imports/${ID}/sites.geojson`]: uploaded('No threats found') } });
  await w.tick();

  assert.strictEqual(w.store.get(ALICE, ID).status, 'building');
  assert.ok(w.account.containers.imports.has(`${ID}/source/sites.geojson`));
  assert.strictEqual(w.account.containers.incoming.has(`imports/${ID}/sites.geojson`), false);
  assert.deepStrictEqual(w.seen.sent, [['map-import', { importId: ID, userId: ALICE }]]);
});

test('nothing reads or builds an import before a clean verdict, and an infected one is quarantined', async (t) => {
  const ids = ['21111111-2222-4333-8444-555555555555', '31111111-2222-4333-8444-555555555555', '41111111-2222-4333-8444-555555555555'];
  const w = world(t, {
    rows: ids.map(id => record(id, ALICE)),
    incoming: {
      [`imports/${ids[0]}/sites.geojson`]: uploaded(undefined),
      [`imports/${ids[1]}/sites.geojson`]: uploaded('No threats found', { scanTime: ago(11 * MINUTE) }),
      [`imports/${ids[2]}/sites.geojson`]: uploaded('Malicious')
    }
  });
  await w.tick();

  assert.deepStrictEqual(w.seen.apiReads, []);
  assert.deepStrictEqual(w.seen.sent, []);
  assert.deepStrictEqual(ids.map(id => w.store.get(ALICE, id).status), ['scanning', 'scanning', 'refused']);
  assert.strictEqual(w.store.get(ALICE, ids[2]).reason, 'malicious');
  assert.ok(w.account.containers.quarantine.has(`imports/${ids[2]}/sites.geojson`));
});

test('a done message finds the import in its owner partition, and a repeat changes nothing', async (t) => {
  const w = world(t, { rows: [record(ID, ALICE, { status: 'building', buildingAt: ago(5 * MINUTE) })] });
  const ready = { importId: ID, userId: ALICE, status: 'ready', reason: null, message: null, counts: { features: 12, dropped: 0, repaired: 1 }, bounds: [-124, 48, -122, 50] };

  assert.strictEqual(await completeImport(JSON.stringify(ready), NOW), 'ready');
  assert.strictEqual(await completeImport(JSON.stringify({ ...ready, status: 'failed', reason: 'outside-bc', counts: null, bounds: null }), NOW + MINUTE), 'ignored');
  assert.strictEqual(await completeImport(JSON.stringify({ ...ready, userId: BOB }), NOW), 'ignored');

  const saved = w.store.get(ALICE, ID);
  assert.strictEqual(saved.status, 'ready');
  assert.deepStrictEqual(saved.counts, ready.counts);
  assert.strictEqual(saved.finishedAt, new Date(NOW).toISOString());
});

test('another user cannot list, link, rename or delete an import', async (t) => {
  const w = world(t, { rows: [record(ID, ALICE, { status: 'ready' })] });
  const link = t.mock.method(imports.storage, 'importLink', async importId =>
    ({ url: `https://eaglemaptest.blob.core.windows.net/imports/${importId}/tiles.pmtiles?sig=redacted`, expiresAt: ago(-60 * MINUTE) }));

  const bobList = await call(controller.listImports, caller(BOB));
  assert.deepStrictEqual(bobList.body, { imports: [] });
  const params = { id: ID };
  assert.strictEqual((await call(controller.updateImport, caller(BOB, { params, body: { name: 'Mine' } }))).statusCode, 404);
  assert.strictEqual((await call(controller.deleteImport, caller(BOB, { params }))).statusCode, 404);
  assert.strictEqual(w.store.get(ALICE, ID).name, 'Sites');
  assert.deepStrictEqual(w.seen.removed, []);
  assert.deepStrictEqual(w.audits, []);

  const aliceList = await call(controller.listImports, caller(ALICE));
  assert.strictEqual(aliceList.headers['cache-control'], 'private, no-store');
  assert.match(aliceList.body.imports[0].url, new RegExp(`/imports/${ID}/tiles\\.pmtiles\\?`));
  assert.deepStrictEqual(link.mock.calls.map(c => c.arguments[0]), [ID]);
});

test('delete removes the upload, the source, every output and then the import', async (t) => {
  const w = world(t, { rows: [record(ID, ALICE, { status: 'ready' })] });
  const res = await call(controller.deleteImport, caller(ALICE, { params: { id: ID } }));

  assert.strictEqual(res.statusCode, 204);
  assert.deepStrictEqual(w.seen.removed.sort(), [
    `imports/${ID}/features.fgb`, `imports/${ID}/result.json`, `imports/${ID}/source/sites.geojson`,
    `imports/${ID}/tiles.pmtiles`, `incoming/imports/${ID}/sites.geojson`
  ]);
  assert.strictEqual(w.store.get(ALICE, ID), undefined);
  assert.deepStrictEqual(w.audits.map(a => a.action), ['map.import.delete']);
});

test('the import id is made by the server, and the per-user cap holds', async (t) => {
  const w = world(t, {
    rows: Array.from({ length: imports.MAX_IMPORTS - 1 }, (_, i) => record(`${String(i).padStart(8, '0')}-2222-4333-8444-555555555555`, ALICE))
  });
  const body = { fileName: 'sites.geojson', size: 100 };

  assert.strictEqual((await call(controller.createImport, caller(ALICE, { body: { ...body, id: ID } }))).statusCode, 400);
  const created = await call(controller.createImport, caller(ALICE, { body }));
  assert.strictEqual(created.statusCode, 201);
  assert.notStrictEqual(created.body.id, ID);
  assert.strictEqual(w.store.get(ALICE, created.body.id).status, 'scanning');
  assert.match(created.body.uploadUrl, new RegExp(`/incoming/imports/${created.body.id}/sites\\.geojson\\?`));
  assert.strictEqual((await call(controller.createImport, caller(ALICE, { body }))).statusCode, 409);
});
