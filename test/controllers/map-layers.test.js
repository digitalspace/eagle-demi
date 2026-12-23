'use strict';

// GET /map/layers and GET /map/features/:layer/:id, called as handlers, and who gets no consultation
// areas on those two and POST /map/whats-here. Fixtures are synthetic.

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
const { postWhatsHere } = require('../../src/controllers/map/whats-here');
const { logger } = require('../../src/utils/logger');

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
  t.mock.method(kc, 'recentUserGroups', async () => groups);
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
    contacts: [{ contactName: 'Test Contact' }], read: ['staff'], geometry: { type: 'Point', coordinates: [-123, 49] },
    _etag: '"f0"', _rid: 'rid', _self: 'self', _ts: 1, _attachments: 'attachments/'
  });
  return { store, audits };
}

const caller = (user, params = {}) => ({ user: { sub: SUB, ...user }, query: {}, params });
const IDIR = { iss: config.ssoIssuer, identity_provider: 'idir' };
/** A staff caller signed in with IDIR. */
const staff = params => caller({ ...IDIR, realm_access: { roles: ['staff'] } }, params);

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
  const sent = await areasEntry(caller({ ...IDIR, realm_access: { roles: ['staff', 'project:p1'] } }));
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

test('the consultation entry carries its link and stored style for a caller with the group and an IDIR sign-in', async (t) => {
  const { store } = world(t, { groups: [CONSULTATION] });
  store.layers.get(AREAS).style = STYLE;
  const entry = await areasEntry(staff());
  assert.strictEqual(new URL(entry.url).pathname, `/tiles/${AREAS}/load-2/staff.pmtiles`);
  assert.deepStrictEqual(entry.style, STYLE);
});

const MAP_ADMIN = { id: 'g-a', name: 'ADMIN', path: '/MAP/ADMIN', attributes: { level: ['2'] } };
const DST_ADMIN = { id: 'g-s', name: 'SUPER_USER', path: '/CENTRE/SUPER_USER', attributes: {} };
const LOCAL_SUB = '0b0b0b0b-0000-4000-8000-000000000009';
const person = (claims, roles = ['staff']) => ({ sub: SUB, iss: config.ssoIssuer, ...claims, realm_access: { roles } });
const NOT_IDIR = { identity_provider: 'bceidbasic' };

/** Callers who get no consultation areas: `[who, groups, user]`. */
const REFUSED = [
  ['a group member with a non-IDIR sign-in', [CONSULTATION], person(NOT_IDIR)],
  ['a group member with no identity claim, as a service account has', [CONSULTATION], person({})],
  ['a group member listed in DEMI_CENTRE_LOCAL_USERS', [CONSULTATION], person({ sub: LOCAL_SUB })],
  ['a map admin with a non-IDIR sign-in', [MAP_ADMIN], person(NOT_IDIR)],
  ['the DST admin with a non-IDIR sign-in', [DST_ADMIN], person(NOT_IDIR)],
  ['sysadmin with a non-IDIR sign-in', [], person(NOT_IDIR, ['staff', 'sysadmin'])],
  ['an API key with sysadmin', [], { preferred_username: 'key:sample', keyId: 'k-1', realm_access: { roles: ['sysadmin'] } }],
  ['an IDIR sign-in without a map group', [], person({ identity_provider: 'idir' })]
];

/** `world` with a consultation style stored and LOCAL_SUB a local centre user. */
function refusedWorld(t, groups) {
  const held = config.centreLocalUsers;
  config.centreLocalUsers = [LOCAL_SUB];
  t.after(() => { config.centreLocalUsers = held; });
  const w = world(t, { groups });
  w.store.layers.get(AREAS).style = STYLE;
  return w;
}

for (const [who, groups, user] of REFUSED) {
  test(`GET /map/layers leaves consultation areas out for ${who}`, async (t) => {
    refusedWorld(t, groups);
    const res = await manifest({ user, query: {}, params: {} });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body.layers.map(entry => [entry.layer, entry.style]), [[FOOTPRINTS, null]]);
  });

  test(`GET /map/features answers an area as an unknown id, with no audit, for ${who}`, async (t) => {
    const { audits } = refusedWorld(t, groups);
    const area = await feature({ user, query: {}, params: { layer: AREAS, id: 'G1' } });
    const unknown = await feature({ user, query: {}, params: { layer: FOOTPRINTS, id: 'NONE' } });
    assert.strictEqual(area.statusCode, 404);
    assert.deepStrictEqual(area.body, unknown.body);
    assert.deepStrictEqual(audits, []);
  });

  test(`POST /map/whats-here drops the consultation target and selection for ${who}`, async (t) => {
    refusedWorld(t, groups);
    const lasso = { geometry: { type: 'Polygon', coordinates: [[[-123.1, 48.9], [-122.9, 48.9], [-122.9, 49.1], [-123.1, 48.9]]] } };
    const res = mockRes();
    await postWhatsHere({ user, query: {}, body: { selections: [lasso, { layer: AREAS, id: 'G1' }], layers: [AREAS, FOOTPRINTS] } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body.layers.map(result => result.layer), [FOOTPRINTS]);
    assert.deepStrictEqual(res.body.unavailableSelections, [1]);
  });
}

test('a group member without an IDIR sign-in is logged by sub and reason only', async (t) => {
  world(t, { groups: [CONSULTATION] });
  const info = t.mock.method(logger, 'info', () => {});
  const named = { ...NOT_IDIR, name: 'Sample Person', preferred_username: 'sample', email: 'sample@example.test' };
  await manifest({ user: person(named), query: {}, params: {} });
  assert.deepStrictEqual(info.mock.calls.map(call => call.arguments),
    [['[map] consultation areas withheld', { sub: SUB, reason: 'not-idir' }]]);
});

test('no withheld line for a caller who sees the layer, one without the group, or a key', async (t) => {
  world(t, { groups: [CONSULTATION] });
  const info = t.mock.method(logger, 'info', () => {});
  await manifest(staff());
  kc.recentUserGroups.mock.mockImplementation(async () => []);
  await manifest({ user: person(NOT_IDIR), query: {}, params: {} });
  await manifest({ user: { keyId: 'k-1', realm_access: { roles: ['sysadmin'] } }, query: {}, params: {} });
  assert.strictEqual(info.mock.callCount(), 0);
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
  const res = await feature(caller({ ...IDIR, realm_access: { roles: [] } }, { layer: AREAS, id: 'G1' }));
  assert.strictEqual(res.body && res.body.contacts, undefined);
  assert.strictEqual(audits.length, 0);
});

test('a layer missing from ENRICHMENT_SOURCES is in no manifest and has no features', async (t) => {
  world(t);
  config.enrichmentSources = [AREAS];
  assert.deepStrictEqual((await manifest(staff())).body.layers, []);
  assert.strictEqual((await feature(staff({ layer: FOOTPRINTS, id: 'F1' }))).statusCode, 404);
});
