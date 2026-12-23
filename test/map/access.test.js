'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const kc = require('../../src/centre/keycloak-admin');
const { logger } = require('../../src/utils/logger');
const { mockRes } = require('../helpers/mock-res');
const { useEnv } = require('../helpers/sync-out-eagle');
const { mapAccessOf, requireMapAdmin } = require('../../src/map/access');
const { accessLevels } = require('../../src/controllers/centre-users');

const SUB = '0b0b0b0b-0000-4000-8000-000000000001';

const group = (path, attrs = {}) => ({
  id: `g-${path}`,
  name: path.split('/').pop(),
  path: `/${path}`,
  attributes: Object.fromEntries(Object.entries(attrs).map(([key, value]) => [key, [String(value)]]))
});
const CONSULTATION = group('MAP/CONSULTATION', { level: 1, display_name: 'Consultation areas' });
const MAP_ADMIN = group('MAP/ADMIN', { level: 2, display_name: 'Map admin' });
const DST_ADMIN = group('CENTRE/SUPER_USER');

const signedIn = (roles, claims) => ({ user: { sub: SUB, iss: 'https://keycloak.example.test', realm_access: { roles }, ...claims } });
/** A staff caller signed in with IDIR. */
const staff = (roles = ['staff']) => signedIn(roles, { identity_provider: 'idir' });

/** Read client on; both group reads answer `groups`, or run it when it is a function. */
function keycloak(t, groups) {
  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read' });
  const read = typeof groups === 'function' ? groups : async () => groups;
  t.mock.method(kc, 'userGroups', read);
  t.mock.method(kc, 'recentUserGroups', read);
}

/** Consultation access and whether requireMapAdmin lets the request through. */
async function check(req) {
  const { consultation } = await mapAccessOf(req);
  const res = mockRes();
  let admitted = false;
  await requireMapAdmin(req, res, () => { admitted = true; });
  return { consultation, admin: admitted };
}

test('a MAP/CONSULTATION member reads consultation areas but is no map admin', async (t) => {
  keycloak(t, [CONSULTATION]);
  assert.deepStrictEqual(await check(staff()), { consultation: true, admin: false });
});

test('a MAP/ADMIN member reads consultation areas and is a map admin', async (t) => {
  keycloak(t, [MAP_ADMIN]);
  assert.deepStrictEqual(await check(staff()), { consultation: true, admin: true });
});

test('the DST admin and the sysadmin role each get consultation access and map admin', async (t) => {
  keycloak(t, [DST_ADMIN]);
  assert.deepStrictEqual(await check(staff()), { consultation: true, admin: true });
  keycloak(t, []);
  assert.deepStrictEqual(await check(staff(['staff', 'sysadmin'])), { consultation: true, admin: true });
});

test('without an IDIR sign-in a map admin, the DST admin and sysadmin stay map admins but read no consultation areas', async (t) => {
  const claims = { identity_provider: 'bceidbasic' };
  keycloak(t, [MAP_ADMIN]);
  assert.deepStrictEqual(await check(signedIn(['staff'], claims)), { consultation: false, admin: true });
  keycloak(t, [DST_ADMIN]);
  assert.deepStrictEqual(await check(signedIn(['staff'], claims)), { consultation: false, admin: true });
  keycloak(t, []);
  assert.deepStrictEqual(await check(signedIn(['staff', 'sysadmin'], claims)), { consultation: false, admin: true });
});

test('a staff role with no map group gets neither', async (t) => {
  keycloak(t, []);
  const req = staff();
  const res = mockRes();
  await requireMapAdmin(req, res, () => assert.fail('admitted'));
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual((await mapAccessOf(req)).consultation, false);
});

test('a Keycloak read that throws gives no consultation access and no error', async (t) => {
  keycloak(t, async () => { throw Object.assign(new Error('centre keycloak user-groups failed status=503'), { status: 503 }); });
  const warn = t.mock.method(logger, 'warn', () => {});
  assert.deepStrictEqual(await mapAccessOf(staff()), { level: 0, consultation: false, admin: false });
  assert.strictEqual(warn.mock.callCount(), 1);
});

test('a map admin removed in the last minute still views, but an admin write is refused', async (t) => {
  keycloak(t, []);
  t.mock.method(kc, 'recentUserGroups', async () => [MAP_ADMIN]);
  assert.deepStrictEqual(await check(staff()), { consultation: true, admin: false });
});

test('the epic_map access levels list Consultation areas (1) and Map admin (2) for a map admin', async (t) => {
  keycloak(t, [MAP_ADMIN]);
  t.mock.method(kc, 'appGroup', async name => ({ id: `g-${name}`, name, path: `/${name}`, subGroups: [MAP_ADMIN, CONSULTATION] }));
  const res = mockRes();
  await accessLevels({ user: { sub: SUB }, params: { app: 'epic_map' } }, res);
  assert.deepStrictEqual(res.body.map(row => [row.displayName, row.level]), [['Consultation areas', 1], ['Map admin', 2]]);
});
