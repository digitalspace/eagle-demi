'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/config');
const cosmos = require('../../src/db/cosmos-nosql');
const kc = require('../../src/centre/keycloak-admin');
const { APPS } = require('../../src/centre/catalog');
const { mockRes } = require('../helpers/mock-res');
const { useEnv } = require('../helpers/sync-out-eagle');
const audit = require('../../src/utils/audit');
const { applications, me, isCentreUser, recordExport } = require('../../src/controllers/centre');
const { recordLogin } = require('../../src/controllers/eao-analytics');
const { resolveAccess } = require('../../src/helpers/access-sql');

// Two users the eagle-admin-console mapper gives the same preferred_username; only sub differs.
const A = { preferred_username: 'Automated', sub: 'f8fb05eb-293b-408d-a2eb-b73851cdfcc8', azp: 'eagle-admin-console' };
const B = { preferred_username: 'Automated', sub: 'b60d1a25-6386-4a5c-bb3c-263a81ff95aa', azp: 'eagle-admin-console' };

// The shape `users/{sub}/groups?briefRepresentation=false` returns.
const group = (path, attributes = {}) => ({
  id: `id-${path}`,
  name: path.split('/').pop(),
  path,
  attributes: Object.fromEntries(Object.entries(attributes).map(([k, v]) => [k, [v]]))
});
const readClientOn = t => useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read' });

const list = async (user) => {
  const res = mockRes();
  await applications({ user }, res);
  assert.strictEqual(res.statusCode, 200);
  return Object.fromEntries(res.body.map(app => [app.name, app]));
};

test('each user writes and reads only their own login rows; without the read client every active app is listed', async (t) => {
  // A stand-in container: upsert keyed on (userId, id), query answers only the @user partition.
  const store = new Map();
  t.mock.method(cosmos, 'readItem', async () => null);
  t.mock.method(cosmos, 'upsert', async (container, item) => { store.set(`${item.userId}/${item.id}`, item); return item; });
  t.mock.method(cosmos, 'query', async (container, spec) => {
    const user = (spec.parameters.find(p => p.name === '@user') || {}).value;
    return { items: [...store.values()].filter(row => user === undefined || row.userId === user) };
  });
  const post = (user, app) => recordLogin({ user, body: { user_auth_guid: 'Automated', app_name: app } }, mockRes());

  await post(A, 'epic_track');
  await post(A, 'eagle_centre');
  await post(B, 'epic_engage');
  assert.strictEqual(store.size, 3, 'one row per user and app');

  const forA = await list(A);
  const forB = await list(B);
  assert.deepStrictEqual(Object.keys(forA), APPS.filter(app => app.active).map(app => app.name));
  assert.ok(Object.values(forA).every(app => app.access === 'unknown' && app.accessLevel === null));
  assert.ok(forA.epic_track.lastAccessed);
  assert.strictEqual(forA.epic_engage.lastAccessed, null, 'B\'s row is not A\'s');
  assert.ok(forB.epic_engage.lastAccessed);
  assert.strictEqual(forB.epic_track.lastAccessed, null, 'A\'s row is not B\'s');
});

test('with the read client on, tiles are the apps the user holds a level in plus the public ones', async (t) => {
  readClientOn(t);
  t.mock.method(cosmos, 'query', async () => ({ items: [] }));
  t.mock.method(cosmos, 'readItem', async () => null);
  const asked = [];
  t.mock.method(kc, 'userGroups', async (sub) => {
    asked.push(sub);
    return [group('/TRACK/USER', { level: '1', display_name: 'User' }), group('/SUBMIT/UNNAMED', { level: '2' })];
  });
  const tiles = await list(A);
  assert.deepStrictEqual(asked, [A.sub]);
  assert.deepStrictEqual(Object.keys(tiles), ['document_search', 'epic_track', 'intranet']);
  assert.strictEqual(tiles.epic_track.access, 'granted');
  assert.strictEqual(tiles.epic_track.accessLevel, 'User');
  assert.strictEqual(tiles.intranet.access, 'public');
});

test('a Keycloak failure answers 502 instead of falling back to every app', async (t) => {
  readClientOn(t);
  t.mock.method(kc, 'userGroups', async () => { throw Object.assign(new Error('centre keycloak user-groups failed status=503'), { status: 503 }); });
  const res = mockRes();
  await applications({ user: A }, res);
  assert.strictEqual(res.statusCode, 502);
  assert.ok(res.body.error);
});

test('on test every listed app launches at an https URL', async (t) => {
  t.mock.method(cosmos, 'query', async () => ({ items: [] }));
  t.mock.method(cosmos, 'readItem', async () => null);
  const previous = config.environmentName;
  config.environmentName = 'test';
  t.after(() => { config.environmentName = previous; });
  const res = mockRes();
  await applications({ user: A }, res);
  assert.ok(res.body.length > 0);
  for (const app of res.body) {
    assert.strictEqual(new URL(app.launchUrl).protocol, 'https:', app.name);
  }
});

const meUser = (roles, claims) => ({ sub: A.sub, preferred_username: 'ABC123@idir', name: 'A B', email: 'a@b.ca', realm_access: { roles }, ...claims });
const callMe = async (roles, claims = {}) => {
  const res = mockRes();
  await me({ user: meUser(roles, claims) }, res);
  assert.strictEqual(res.statusCode, 200);
  return res.body;
};
const centreRoles = (...roles) => ({ resource_access: { 'epic-centre': { roles } } });
const IDIR = { identity_provider: 'idir' };
// A local Keycloak login: no IDIR claim or name.
const LOCAL = { preferred_username: 'centre-local' };

test('GET /centre/me without the read client derives capabilities from realm roles only', async () => {
  assert.deepStrictEqual(await callMe([]), {
    username: 'abc123@idir', name: 'A B', email: 'a@b.ca', capabilities: [], adminApps: [], userTypes: ['other-idir'], searchLevel: 'public'
  });
  assert.deepStrictEqual((await callMe(['staff'])).capabilities, ['ops']);
  assert.deepStrictEqual((await callMe(['demi-admin'])).capabilities, ['ops']);
  assert.deepStrictEqual((await callMe(['sysadmin'])).capabilities, ['ops', 'eagle-admin']);
});

test('GET /centre/me without the read client grants ssl-view from the token with no Keycloak call', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('no Keycloak call'));
  const body = await callMe([], centreRoles('view_ssl_info'));
  assert.deepStrictEqual(body.capabilities, ['ssl-view']);
  assert.strictEqual(fetch.mock.callCount(), 0);
});

test('GET /centre/me lists every administered app for the DST admin', async (t) => {
  readClientOn(t);
  t.mock.method(kc, 'recentUserGroups', async () => [group('/CENTRE/SUPER_USER')]);
  // A realm role of the same name is not the epic-centre client role.
  const body = await callMe(['ai_search_user']);
  assert.deepStrictEqual(body.capabilities, ['access-admin', 'dst-admin']);
  assert.deepStrictEqual(body.adminApps, APPS.filter(app => app.adminPath).map(app => app.name));
  assert.strictEqual(body.searchLevel, 'public', 'Keycloak groups never raise the read level');
});

const LEVEL_NAMES = [undefined, 'admin', 'staff', 'idir', 'public'];
const expectSearchLevel = async (roles, claims, expected) => {
  const body = await callMe(roles, claims);
  assert.strictEqual(body.searchLevel, expected);
  assert.strictEqual(body.searchLevel, LEVEL_NAMES[resolveAccess({ user: meUser(roles, claims) }).level]);
  assert.ok(!('accessLevel' in body), 'accessLevel names an app group on tiles, not this');
};

for (const [label, roles, expected] of [
  ['sysadmin', ['sysadmin'], 'admin'],
  ['demi-admin', ['demi-admin'], 'admin'],
  ['staff', ['staff'], 'staff'],
  ['compliance', ['compliance'], 'staff'],
  ['an IDIR login with no role', [], 'idir']
]) {
  test(`GET /centre/me gives ${label} the search level ${expected}, the level data reads use`, () => expectSearchLevel(roles, IDIR, expected));
}

test('GET /centre/me gives a DEMI_CENTRE_LOCAL_USERS user with no recognised role the search level public', async (t) => {
  config.centreLocalUsers.push(A.sub);
  t.after(() => config.centreLocalUsers.pop());
  assert.ok(isCentreUser({ ...meUser([], LOCAL), id: A.sub }), 'centreSession admits this user');
  await expectSearchLevel(['offline_access'], LOCAL, 'public');
});

test('GET /centre/me grants ai-search from the epic-centre client role in the token', async (t) => {
  readClientOn(t);
  t.mock.method(kc, 'recentUserGroups', async () => [group('/TRACK/INSTANCE_ADMIN')]);
  const body = await callMe([], centreRoles('ai_search_user'));
  assert.deepStrictEqual(body.capabilities, ['access-admin', 'ai-search']);
  assert.deepStrictEqual(body.adminApps, ['epic_track']);
});

const EXPORT_BODY = { kind: 'documents', rows: 120, columns: 6, scope: 'all' };
const callExport = (t, body) => {
  const audits = [];
  t.mock.method(audit, 'auditEvent', (req, event) => { audits.push(event); });
  const res = mockRes();
  recordExport({ user: A, body }, res);
  return { res, audits };
};

for (const [what, body] of [
  ['an extra keywords key', { ...EXPORT_BODY, keywords: 'secret' }],
  ['an extra ids key', { ...EXPORT_BODY, ids: ['p1'] }],
  ['scope missing', { kind: 'documents', rows: 120, columns: 6 }],
  ['no body', undefined],
  ['an array body', []],
  ['a string body', 'documents']
]) {
  test(`POST /centre/exports answers 400 and audits nothing for ${what}`, (t) => {
    const { res, audits } = callExport(t, body);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(audits.length, 0);
  });
}

for (const kind of ['users', 'project-records', 'Documents', '', 7, null]) {
  test(`POST /centre/exports answers 400 and audits nothing for kind ${JSON.stringify(kind)}`, (t) => {
    const { res, audits } = callExport(t, { ...EXPORT_BODY, kind });
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(audits.length, 0);
  });
}

for (const [field, value] of [
  ['rows', -1], ['rows', 1.5], ['rows', NaN], ['rows', Infinity], ['rows', '10'], ['rows', null],
  ['columns', -1], ['columns', 2.5]
]) {
  test(`POST /centre/exports answers 400 and audits nothing for ${field} ${String(value)}`, (t) => {
    const { res, audits } = callExport(t, { ...EXPORT_BODY, [field]: value });
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(audits.length, 0);
  });
}

for (const scope of ['page', 'ALL', '', 1, null]) {
  test(`POST /centre/exports answers 400 and audits nothing for scope ${JSON.stringify(scope)}`, (t) => {
    const { res, audits } = callExport(t, { ...EXPORT_BODY, scope });
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(audits.length, 0);
  });
}

for (const kind of ['projects', 'documents', 'updates', 'notifications', 'comment-periods', 'organizations', 'contacts', 'passages']) {
  test(`POST /centre/exports audits a ${kind} export with only kind, rows, columns and scope`, (t) => {
    const { res, audits } = callExport(t, { kind, rows: 0, columns: 5, scope: 'selected' });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body, { recorded: true });
    assert.strictEqual(audits.length, 1);
    assert.strictEqual(audits[0].action, 'centre.search.export');
    assert.deepStrictEqual(audits[0].detail, { kind, rows: 0, columns: 5, scope: 'selected' });
  });
}
