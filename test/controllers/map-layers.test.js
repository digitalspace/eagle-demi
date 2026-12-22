'use strict';

// GET /map/layers and GET /map/features/:layer/:id, called as handlers. Fixtures are synthetic.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/config');
const kc = require('../../src/centre/keycloak-admin');
const audit = require('../../src/utils/audit');
const { mockRes } = require('../helpers/mock-res');
const { useEnv } = require('../helpers/sync-out-eagle');
const { mapStore } = require('../helpers/map-store');
const { stubDelegationKeys } = require('../helpers/delegation-key');
const { getMapLayers, getMapFeature } = require('../../src/controllers/map/layers');

const FOOTPRINTS = 'eao-project-features';
const AREAS = 'pip-consultation-areas';
const SUB = '0b0b0b0b-0000-4000-8000-000000000002';
const CONSULTATION = { id: 'g-c', name: 'CONSULTATION', path: '/MAP/CONSULTATION', attributes: { level: ['1'] } };

const STYLE = { paint: { 'line-color': ['match', ['get', 'label'], 'Sample Area 1', '#ff7f7f', '#000000'] }, minZoom: 6 };

/** Both layers committed at `load-2`; footprint F1 under project p1, consultation area G1 with contacts. */
function world(t, { groups = [], projects = [{ id: 'p1', read: ['staff'] }] } = {}) {
  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read', MAP_STORAGE_ACCOUNT: 'eaglemaptest' });
  const held = config.enrichmentSources;
  config.enrichmentSources = [FOOTPRINTS, AREAS];
  t.after(() => { config.enrichmentSources = held; });
  t.mock.method(kc, 'userGroups', async () => groups);
  stubDelegationKeys(t);
  const audits = [];
  t.mock.method(audit, 'auditEvent', (req, event) => audits.push(event));

  const store = mapStore(t, { projects });
  const descriptor = (layer, requiredMapLevel, archiveProjects) => ({
    id: layer, layer, currentVersion: 'load-2', previousVersion: 'load-1', requiredMapLevel, archiveProjects,
    archive: { bounds: [-123.5, 49, -122.9, 49.2], minZoom: 0, maxZoom: 12, sourceLayers: [layer] },
    sourceUpdatedAt: '2026-11-30T17:45:00.000Z', loadedAt: '2026-12-11T20:05:00.000Z', _etag: '"e0"'
  });
  store.layers.set(FOOTPRINTS, descriptor(FOOTPRINTS, 0, ['p1']));
  store.layers.set(AREAS, descriptor(AREAS, 1, []));
  store.features.set(`${FOOTPRINTS}:load-2:F1`, {
    id: `${FOOTPRINTS}:load-2:F1`, layer: FOOTPRINTS, loadId: 'load-2', sourceId: 'F1', projectId: 'p1', kind: 'footprint', read: ['staff']
  });
  store.features.set(`${AREAS}:load-2:G1`, {
    id: `${AREAS}:load-2:G1`, layer: AREAS, loadId: 'load-2', sourceId: 'G1', label: 'Test Area',
    contacts: [{ contactName: 'Test Contact' }], read: ['staff'],
    _etag: '"f0"', _rid: 'rid', _self: 'self', _ts: 1, _attachments: 'attachments/'
  });
  return { store, audits };
}

const caller = (user, params = {}) => ({ user: { sub: SUB, ...user }, query: {}, params });
const staff = params => caller({ realm_access: { roles: ['staff'] } }, params);

async function manifest(req) {
  const res = mockRes();
  await getMapLayers(req, res);
  return res;
}

const areasEntry = async req => (await manifest(req)).body.layers.find(entry => entry.layer === AREAS);

async function feature(req) {
  const res = mockRes();
  await getMapFeature(req, res);
  return res;
}

test('a key scoped to one project gets no staff layer', async (t) => {
  world(t);
  const res = await manifest(caller({ realm_access: { roles: ['staff'] }, projectScope: ['p1'] }));
  assert.deepStrictEqual(res.body.layers, []);
});

test('a level-3 IDIR caller gets no staff layer', async (t) => {
  world(t);
  const res = await manifest(caller({ identity_provider: 'idir', realm_access: { roles: [] } }));
  assert.deepStrictEqual(res.body.layers, []);
});

test('a staff link reads only the current version archive, read-only, for 60 minutes', async (t) => {
  world(t);
  const before = Date.now();
  const [entry] = (await manifest(staff())).body.layers;
  const url = new URL(entry.url);
  assert.strictEqual(url.pathname, `/tiles/${FOOTPRINTS}/load-2/staff.pmtiles`);
  assert.strictEqual(url.searchParams.get('sp'), 'r');
  assert.strictEqual(url.searchParams.get('sr'), 'b');
  const lifetime = Date.parse(url.searchParams.get('se')) - before;
  assert.ok(lifetime > 59 * 60000 && lifetime <= 60 * 60000 + 1000, `link lives ${lifetime} ms`);
});

test('the manifest carries the source and load times', async (t) => {
  world(t);
  const [entry] = (await manifest(staff())).body.layers;
  assert.strictEqual(entry.sourceUpdatedAt, '2026-11-30T17:45:00.000Z');
  assert.strictEqual(entry.loadedAt, '2026-12-11T20:05:00.000Z');
});

test('each manifest call writes one grant audit event', async (t) => {
  const { audits } = world(t, { groups: [CONSULTATION] });
  await manifest(staff());
  assert.deepStrictEqual(audits.map(e => [e.action, e.detail.layers.length]), [['map.tiles.grant', 2]]);
});

test('a project narrowed after the build marks the layer rebuilding for non-team staff', async (t) => {
  world(t, { projects: [{ id: 'p1', read: ['team'] }] });
  const [entry] = (await manifest(staff())).body.layers;
  assert.deepStrictEqual([entry.status, entry.url], ['rebuilding', null]);
  assert.strictEqual((await feature(staff({ layer: FOOTPRINTS, id: 'F1' }))).statusCode, 404);
});

test('a team member of the narrowed project still gets the link and the feature', async (t) => {
  world(t, { projects: [{ id: 'p1', read: ['team'] }] });
  const member = params => caller({ realm_access: { roles: ['staff', 'project:p1'] } }, params);
  const [entry] = (await manifest(member())).body.layers;
  assert.strictEqual(entry.status, 'ready');
  assert.ok(entry.url);
  assert.strictEqual((await feature(member({ layer: FOOTPRINTS, id: 'F1' }))).statusCode, 200);
});

test('a layer rebuilding for a caller withholds its style, and a team member still gets it', async (t) => {
  const { store } = world(t, { groups: [CONSULTATION], projects: [{ id: 'p1', read: ['team'] }] });
  Object.assign(store.layers.get(AREAS), { style: STYLE, archiveProjects: ['p1'] });
  const withheld = await areasEntry(staff());
  assert.deepStrictEqual([withheld.status, withheld.style], ['rebuilding', null]);
  const sent = await areasEntry(caller({ realm_access: { roles: ['staff', 'project:p1'] } }));
  assert.deepStrictEqual(sent.style, STYLE);
});

test('a layer with no row for the archive withholds its style', async (t) => {
  const { store } = world(t, { groups: [CONSULTATION] });
  const layer = store.layers.get(AREAS);
  layer.style = STYLE;
  layer.archive.sourceLayers = [];
  const entry = await areasEntry(staff());
  assert.deepStrictEqual([entry.status, entry.style], ['empty', null]);
});

test('a style on the footprints record is never returned', async (t) => {
  const { store } = world(t);
  store.layers.get(FOOTPRINTS).style = STYLE;
  const [entry] = (await manifest(staff())).body.layers;
  assert.deepStrictEqual([entry.layer, entry.status, entry.style], [FOOTPRINTS, 'ready', null]);
});

test('without consultation access the manifest omits consultation areas and their detail is 404', async (t) => {
  world(t);
  const { layers } = (await manifest(staff())).body;
  assert.deepStrictEqual(layers.map(entry => entry.layer), [FOOTPRINTS]);
  assert.strictEqual((await feature(staff({ layer: AREAS, id: 'G1' }))).statusCode, 404);
});

test('the consultation entry carries its stored style only for a caller with consultation access', async (t) => {
  const { store } = world(t, { groups: [CONSULTATION] });
  store.layers.get(AREAS).style = STYLE;
  assert.deepStrictEqual((await areasEntry(staff())).style, STYLE);
  t.mock.method(kc, 'userGroups', async () => []);
  const without = (await manifest(staff())).body.layers;
  assert.deepStrictEqual(without.map(entry => [entry.layer, entry.style]), [[FOOTPRINTS, null]]);
});

test('a contacts read with consultation access writes one audit event', async (t) => {
  const { audits } = world(t, { groups: [CONSULTATION] });
  const res = await feature(staff({ layer: AREAS, id: 'G1' }));
  assert.strictEqual(res.body.contacts[0].contactName, 'Test Contact');
  assert.deepStrictEqual(audits.map(e => [e.action, e.targetId]), [['map.contacts.read', `${AREAS}:load-2:G1`]]);
});

test('a feature read returns no Cosmos system field', async (t) => {
  world(t, { groups: [CONSULTATION] });
  const res = await feature(staff({ layer: AREAS, id: 'G1' }));
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(Object.keys(res.body).filter(key => key.startsWith('_')), []);
});

test('a level-3 caller sees no contacts and writes no contacts audit', async (t) => {
  const { audits } = world(t, { groups: [CONSULTATION] });
  const res = await feature(caller({ identity_provider: 'idir', realm_access: { roles: [] } }, { layer: AREAS, id: 'G1' }));
  assert.strictEqual(res.body && res.body.contacts, undefined);
  assert.strictEqual(audits.length, 0);
});

test('a layer missing from ENRICHMENT_SOURCES is in no manifest and has no features', async (t) => {
  world(t);
  config.enrichmentSources = [AREAS];
  assert.deepStrictEqual((await manifest(staff())).body.layers, []);
  assert.strictEqual((await feature(staff({ layer: FOOTPRINTS, id: 'F1' }))).statusCode, 404);
});
