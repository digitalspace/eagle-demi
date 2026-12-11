'use strict';

// POST /admin/map/layers/:key/deliveries and /rebuild: map admins only, listed layers only, one audit
// event per write. Fixtures are synthetic.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const kc = require('../../src/centre/keycloak-admin');
const config = require('../../src/config');
const audit = require('../../src/utils/audit');
const deliveries = require('../../src/map/deliveries');
const { mockRes } = require('../helpers/mock-res');
const { useEnv } = require('../helpers/sync-out-eagle');
const { mapStore } = require('../helpers/map-store');
const { createDelivery, rebuildLayer } = require('../../src/controllers/map/admin-deliveries');

const FOOTPRINTS = 'eao-project-features';
const AREAS = 'pip-consultation-areas';
const SUB = '0b0b0b0b-0000-4000-8000-000000000001';
const MAP_ADMIN = { id: 'g-admin', name: 'ADMIN', path: '/MAP/ADMIN', attributes: { level: ['2'] } };
const OLD_SOURCE = `${FOOTPRINTS}/${'c'.repeat(64)}/EAO.gpkg`;

function world(t, { groups = [MAP_ADMIN], listed = [FOOTPRINTS, AREAS], loads = [] } = {}) {
  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read', MAP_STORAGE_ACCOUNT: 'eaglemaptest' });
  const held = config.enrichmentSources;
  config.enrichmentSources = listed;
  t.after(() => { config.enrichmentSources = held; });
  t.mock.method(kc, 'userGroups', async () => groups);
  const store = mapStore(t);
  store.layers.set(FOOTPRINTS, {
    id: FOOTPRINTS, type: 'layer', layer: FOOTPRINTS, currentVersion: 'load-1', commitLoad: null, commitLeaseUntil: null, _etag: '"e0"'
  });
  for (const load of [
    { loadId: 'load-0', status: 'committed', source: OLD_SOURCE, uploadedBy: 'gis.first', startedAt: '2026-11-01T00:00:00Z' },
    { loadId: 'load-1', status: 'committed', source: `${FOOTPRINTS}/${'d'.repeat(64)}/EAO.gpkg`, startedAt: '2026-12-01T00:00:00Z' },
    ...loads
  ]) store.layers.set(`load:${load.loadId}`, { id: `load:${load.loadId}`, type: 'load', layer: FOOTPRINTS, ...load });
  const audits = [];
  t.mock.method(audit, 'auditEvent', (_req, event) => audits.push(event));
  const seen = { written: {}, builds: [] };
  t.mock.method(deliveries.storage, 'uploadUrl', async blob => `https://eaglemaptest.blob.core.windows.net/incoming/${blob}?sig`);
  t.mock.method(deliveries.storage, 'writeJson', async (key, value) => { seen.written[key] = value; });
  t.mock.method(deliveries.storage, 'enqueueBuild', async loadId => { seen.builds.push(loadId); });
  const loadRecords = () => [...store.layers.values()].filter(item => item.type === 'load');
  return { store, audits, seen, loadRecords };
}

const request = (layer, body) => ({
  user: { sub: SUB, preferred_username: 'gis.admin', realm_access: { roles: ['staff'] } },
  params: { key: layer }, query: {}, body
});
const DELIVERY = { fileName: 'EAO_PROJECT_DATA.gpkg', size: 1048576 };

test('a staff caller without map admin gets 403 on both routes', async (t) => {
  const w = world(t, { groups: [] });
  const upload = mockRes();
  const again = mockRes();
  await createDelivery(request(FOOTPRINTS, DELIVERY), upload);
  await rebuildLayer(request(FOOTPRINTS, {}), again);
  assert.deepStrictEqual([upload.statusCode, again.statusCode], [403, 403]);
  assert.strictEqual(w.loadRecords().length, 2);
});

test('a delivery for a layer missing from ENRICHMENT_SOURCES answers 404 and creates no load', async (t) => {
  const w = world(t, { listed: [FOOTPRINTS] });
  const res = mockRes();
  await createDelivery(request(AREAS, DELIVERY), res);
  assert.strictEqual(res.statusCode, 404);
  assert.strictEqual(w.loadRecords().length, 2);
  assert.deepStrictEqual(w.audits, []);
});

test('allowShrink on an upload is stored on the scanning load and audited', async (t) => {
  const w = world(t);
  const res = mockRes();
  await createDelivery(request(FOOTPRINTS, { ...DELIVERY, allowShrink: true }), res);
  assert.strictEqual(res.statusCode, 201);
  const load = w.store.layers.get(`load:${res.body.loadId}`);
  assert.strictEqual(load.status, 'scanning');
  assert.strictEqual(load.allowShrink, true);
  assert.strictEqual(load.uploadedBy, 'gis.admin');
  assert.strictEqual(load.blob, `deliveries/${res.body.loadId}/EAO_PROJECT_DATA.gpkg`);
  assert.match(res.body.uploadUrl, new RegExp(`/incoming/deliveries/${res.body.loadId}/`));
  assert.deepStrictEqual(w.audits.map(e => [e.action, e.targetId, e.detail.allowShrink]), [['map.delivery.create', res.body.loadId, true]]);
});

test('a file name that is not a plain .gpkg name answers 400', async (t) => {
  const w = world(t);
  for (const fileName of ['../EAO.gpkg', 'EAO.zip', 'a/b.gpkg']) {
    const res = mockRes();
    await createDelivery(request(FOOTPRINTS, { ...DELIVERY, fileName }), res);
    assert.strictEqual(res.statusCode, 400, fileName);
  }
  assert.strictEqual(w.loadRecords().length, 2);
});

test('a rebuild of an older load creates a new load from that load kept delivery', async (t) => {
  const w = world(t);
  const res = mockRes();
  await rebuildLayer(request(FOOTPRINTS, { loadId: 'load-0', allowShrink: true }), res);
  assert.strictEqual(res.statusCode, 202);
  const load = w.store.layers.get(`load:${res.body.loadId}`);
  assert.deepStrictEqual([load.rebuildOf, load.source, load.status, load.allowShrink, load.uploadedBy, load.requestedBy],
    ['load-0', OLD_SOURCE, 'building', true, 'gis.first', 'gis.admin']);
  assert.strictEqual(w.seen.written[`${FOOTPRINTS}/${res.body.loadId}/link.json`].source, OLD_SOURCE);
  assert.deepStrictEqual(w.seen.builds, [res.body.loadId]);
  assert.deepStrictEqual(w.audits.map(e => [e.action, e.detail.rebuildOf]), [['map.layer.rebuild', 'load-0']]);
});

test('a rebuild with no load id rebuilds the current version', async (t) => {
  const w = world(t);
  const res = mockRes();
  await rebuildLayer(request(FOOTPRINTS, undefined), res);
  assert.strictEqual(res.statusCode, 202);
  assert.strictEqual(w.store.layers.get(`load:${res.body.loadId}`).rebuildOf, 'load-1');
});

test('a rebuild while the layer has a load in flight answers 409 and starts nothing', async (t) => {
  const w = world(t, { loads: [{ loadId: 'd-1', status: 'scanning', startedAt: '2026-12-11T19:55:00Z' }] });
  const res = mockRes();
  await rebuildLayer(request(FOOTPRINTS, { loadId: 'load-0' }), res);
  assert.strictEqual(res.statusCode, 409);
  assert.deepStrictEqual(w.seen.builds, []);
  assert.strictEqual(w.loadRecords().length, 3);
});
