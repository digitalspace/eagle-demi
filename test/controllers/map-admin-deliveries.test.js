'use strict';

// POST /admin/map/layers/:key/deliveries and /rebuild, PUT /admin/map/layers/:key/style: map admins
// only, listed layers only, one audit event per write. Fixtures are synthetic.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const kc = require('../../src/centre/keycloak-admin');
const config = require('../../src/config');
const cosmos = require('../../src/db/cosmos-nosql');
const audit = require('../../src/utils/audit');
const deliveries = require('../../src/map/deliveries');
const { mockRes } = require('../helpers/mock-res');
const { useEnv } = require('../helpers/sync-out-eagle');
const { mapStore } = require('../helpers/map-store');
const { logger } = require('../../src/utils/logger');
const { MAX_CLASSES } = require('../../src/map/layer-style');
const { createDelivery, rebuildLayer, putLayerStyle } = require('../../src/controllers/map/admin-deliveries');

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
  for (const layer of [FOOTPRINTS, AREAS]) {
    store.layers.set(layer, { id: layer, type: 'layer', layer, currentVersion: 'load-1', commitLoad: null, commitLeaseUntil: null, _etag: '"e0"' });
  }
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

// Not an IDIR sign-in: the admin routes need the map admin group only.
const request = (layer, body) => ({
  user: {
    sub: SUB, iss: config.ssoIssuer, identity_provider: 'bceidbasic', preferred_username: 'gis.admin', realm_access: { roles: ['staff'] }
  },
  params: { key: layer }, query: {}, body
});
const DELIVERY = { fileName: 'EAO_PROJECT_DATA.gpkg', size: 1048576 };

// The shape EPIC.map's style route gives: one colour and one width per area name.
const SOURCE_FIELD = 'cnsltn_area_name';
const NAMES = ['Sample Area 1', 'Sample Area 2'];
const colours = (field = SOURCE_FIELD) => ['match', ['get', field], NAMES[0], '#FF7F7F', NAMES[1], '#005ce6', '#000000'];
const widths = (field = SOURCE_FIELD) => ['match', ['get', field], NAMES[0], 1.5, NAMES[1], 2, 1];
const style = (paint = {}, minZoom = 6) => ({ paint: { 'line-color': colours(), 'line-width': widths(), ...paint }, minZoom });

/** Every audit event and log line the call writes, as one string. */
function trail(t, audits) {
  const lines = [];
  for (const level of ['info', 'warn', 'error', 'debug']) t.mock.method(logger, level, (...args) => { lines.push(args); });
  return () => JSON.stringify([audits, lines]);
}

test('a staff caller without map admin gets 403 on every admin layer route', async (t) => {
  const w = world(t, { groups: [] });
  const upload = mockRes();
  const again = mockRes();
  const styled = mockRes();
  await createDelivery(request(FOOTPRINTS, DELIVERY), upload);
  await rebuildLayer(request(FOOTPRINTS, {}), again);
  await putLayerStyle(request(AREAS, style()), styled);
  assert.deepStrictEqual([upload.statusCode, again.statusCode, styled.statusCode], [403, 403, 403]);
  assert.strictEqual(w.loadRecords().length, 2);
  assert.strictEqual(w.store.layers.get(AREAS).style, undefined);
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

test('a map admin with no IDIR sign-in stores a style matched on the tile label; answer and audit hold the class count only', async (t) => {
  const w = world(t);
  const written = trail(t, w.audits);
  const res = mockRes();
  await putLayerStyle(request(AREAS, style()), res);
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body, { layer: AREAS, classes: 2 });
  const stored = w.store.layers.get(AREAS);
  assert.deepStrictEqual(stored.style.paint['line-color'].slice(0, 2), ['match', ['get', 'label']]);
  assert.deepStrictEqual(stored.style.paint['line-width'].slice(0, 2), ['match', ['get', 'label']]);
  assert.deepStrictEqual(stored.style.paint['line-color'].slice(2), colours().slice(2));
  assert.strictEqual(stored.style.minZoom, 6);
  assert.strictEqual(stored.currentVersion, 'load-1');
  assert.deepStrictEqual(w.audits.map(e => [e.action, e.targetId, e.detail]), [['map.layer.style', AREAS, { layer: AREAS, classes: 2 }]]);
  assert.doesNotMatch(written(), /Sample Area|#FF7F7F|cnsltn/);
});

test('a style for the footprints layer answers 404 and stores nothing', async (t) => {
  const w = world(t);
  const written = trail(t, w.audits);
  const res = mockRes();
  await putLayerStyle(request(FOOTPRINTS, style()), res);
  assert.strictEqual(res.statusCode, 404);
  assert.strictEqual(w.store.layers.get(FOOTPRINTS).style, undefined);
  assert.doesNotMatch(written(), /Sample Area/);
});

test('a style for a layer missing from ENRICHMENT_SOURCES answers 404, stores nothing and is not audited', async (t) => {
  const w = world(t, { listed: [FOOTPRINTS] });
  const res = mockRes();
  await putLayerStyle(request(AREAS, style()), res);
  assert.strictEqual(res.statusCode, 404);
  assert.strictEqual(w.store.layers.get(AREAS).style, undefined);
  assert.deepStrictEqual(w.audits, []);
});

test('a style that is not line colour and width matched on one field answers 400 and stores nothing', async (t) => {
  const w = world(t);
  const written = trail(t, w.audits);
  const many = ['match', ['get', SOURCE_FIELD], ...Array.from({ length: MAX_CLASSES + 1 }, (_, i) => [`Sample Area ${i}`, '#000000']).flat(), '#000000'];
  const bad = {
    'extra paint property': style({ 'line-opacity': 0.8 }),
    'named colour': style({ 'line-color': ['match', ['get', SOURCE_FIELD], NAMES[0], 'red', '#000000'] }),
    'width out of range': style({ 'line-width': ['match', ['get', SOURCE_FIELD], NAMES[0], 99, 1] }),
    'width on another field': style({ 'line-width': widths('other_field') }),
    'repeated label': style({ 'line-color': ['match', ['get', SOURCE_FIELD], NAMES[0], '#000000', NAMES[0], '#ffffff', '#000000'] }),
    'not a match': style({ 'line-color': '#000000' }),
    'too many classes': style({ 'line-color': many }),
    'minZoom out of range': style({}, 30),
    'extra top-level field': { ...style(), layout: {} }
  };
  for (const [name, body] of Object.entries(bad)) {
    const res = mockRes();
    await putLayerStyle(request(AREAS, body), res);
    assert.strictEqual(res.statusCode, 400, name);
    assert.doesNotMatch(res.body.error, /Sample Area|#[0-9a-f]{3}|other_field|cnsltn/i, name);
  }
  assert.strictEqual(w.store.layers.get(AREAS).style, undefined);
  assert.doesNotMatch(written(), /Sample Area/);
});

test('a style sent while a load holds the commit lease answers 409 and leaves the descriptor alone', async (t) => {
  const w = world(t);
  const leased = { ...w.store.layers.get(AREAS), commitLoad: 'load-2', commitLeaseUntil: new Date(Date.now() + 60000).toISOString() };
  w.store.layers.set(AREAS, leased);
  const res = mockRes();
  await putLayerStyle(request(AREAS, style()), res);
  assert.strictEqual(res.statusCode, 409);
  assert.strictEqual(w.store.layers.get(AREAS)._etag, leased._etag);
});

test('a commit lease that ran out does not block a style', async (t) => {
  const w = world(t);
  Object.assign(w.store.layers.get(AREAS), { commitLoad: 'load-2', commitLeaseUntil: new Date(Date.now() - 60000).toISOString() });
  const res = mockRes();
  await putLayerStyle(request(AREAS, style()), res);
  assert.strictEqual(res.statusCode, 200);
  assert.ok(w.store.layers.get(AREAS).style);
});

test('a style sent while another write changes the layer answers 409', async (t) => {
  world(t);
  t.mock.method(cosmos, 'replace', async () => { throw Object.assign(new Error('etag mismatch'), { code: 412 }); });
  const res = mockRes();
  await putLayerStyle(request(AREAS, style()), res);
  assert.strictEqual(res.statusCode, 409);
});
