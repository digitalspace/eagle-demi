'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createKeycloakAdmin } = require('../../src/centre/keycloak-admin');
const { createKeycloakManage } = require('../../src/centre/keycloak-manage');
const { logger } = require('../../src/utils/logger');
const { useEnv } = require('../helpers/sync-out-eagle');

const USER = 'f8fb05eb-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const GROUP = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

const READ_ONLY = {
  DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read', DEMI_CENTRE_KC_READ_CLIENT_SECRET: 'test-only',
  DEMI_CENTRE_KC_MANAGE_CLIENT_ID: '', DEMI_CENTRE_KC_MANAGE_CLIENT_SECRET: ''
};
const WITH_MANAGE = { ...READ_ONLY, DEMI_CENTRE_KC_MANAGE_CLIENT_ID: 'demi-centre-manage', DEMI_CENTRE_KC_MANAGE_CLIENT_SECRET: 'test-only' };

/** A fake Keycloak that records every request; admin calls answer `status` with no body. */
function fakeKeycloak(t, env, { status = 204 } = {}) {
  useEnv(t, env);
  const sent = [];
  const fetch = async (url, init = {}) => {
    if (url.endsWith('/protocol/openid-connect/token')) {
      sent.push({ token: true });
      return new Response(JSON.stringify({ access_token: 'token-1', expires_in: 300 }), { status: 200 });
    }
    const path = url.slice(url.indexOf('/admin/realms/')).replace(/^\/admin\/realms\/[^/]+/, '');
    sent.push({ method: init.method, path, body: init.body && JSON.parse(init.body) });
    return new Response(null, { status });
  };
  const kc = createKeycloakManage({ admin: createKeycloakAdmin({ fetch, now: () => 1_000_000 }) });
  return { kc, sent, admin: () => sent.filter(call => !call.token) };
}

test('a manage call with only the read client configured sends nothing', async (t) => {
  const { kc, sent } = fakeKeycloak(t, READ_ONLY);
  await assert.rejects(kc.setUserEnabled(USER, false), /manage client is not configured/);
  assert.deepStrictEqual(sent, []);
});

test('group membership is added with PUT and removed with DELETE on the user group path', async (t) => {
  const { kc, admin } = fakeKeycloak(t, WITH_MANAGE);
  assert.strictEqual(await kc.addUserToGroup(USER, GROUP), null);
  assert.strictEqual(await kc.removeUserFromGroup(USER, GROUP), null);
  assert.deepStrictEqual(admin().map(({ method, path }) => `${method} ${path}`),
    [`PUT /users/${USER}/groups/${GROUP}`, `DELETE /users/${USER}/groups/${GROUP}`]);
});

test('the user update sends a body holding only enabled', async (t) => {
  const { kc, admin } = fakeKeycloak(t, WITH_MANAGE);
  await kc.setUserEnabled(USER, false);
  assert.deepStrictEqual(admin(), [{ method: 'PUT', path: `/users/${USER}`, body: { enabled: false } }]);
});

test('an enabled value that is not a boolean is refused before any request', async (t) => {
  const { kc, sent } = fakeKeycloak(t, WITH_MANAGE);
  await assert.rejects(kc.setUserEnabled(USER, 'false'), /true or false/);
  assert.deepStrictEqual(sent, []);
});

test('an id that is not a Keycloak id never reaches the URL', async (t) => {
  const { kc, sent } = fakeKeycloak(t, WITH_MANAGE);
  await assert.rejects(kc.setUserEnabled(`${USER}/role-mappings`, true), /user id is not a Keycloak id/);
  await assert.rejects(kc.addUserToGroup(USER, `../../groups/${GROUP}`), /group id is not a Keycloak id/);
  await assert.rejects(kc.removeUserFromGroup(`${USER}?x=1`, GROUP), /user id is not a Keycloak id/);
  assert.deepStrictEqual(sent, []);
});

test('a failed manage call logs one error line naming the call and status', async (t) => {
  const error = t.mock.method(logger, 'error', () => {});
  const { kc } = fakeKeycloak(t, WITH_MANAGE, { status: 403 });
  await assert.rejects(kc.removeUserFromGroup(USER, GROUP), err => err.status === 403);
  assert.deepStrictEqual(error.mock.calls.map(call => call.arguments[0]),
    ['[demi-api] centre keycloak group-remove failed status=403']);
});
