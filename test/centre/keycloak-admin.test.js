'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createKeycloakAdmin } = require('../../src/centre/keycloak-admin');
const { logger } = require('../../src/utils/logger');
const { useEnv } = require('../helpers/sync-out-eagle');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

/**
 * A fake Keycloak: token mints answer `expires_in` 300 and are counted, admin paths answer from
 * `routes` (path and query after /admin/realms/<realm> -> Response). Every admin URL is recorded.
 */
function fakeKeycloak(t, routes, { expiresIn = 300, tokenBody } = {}) {
  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read', DEMI_CENTRE_KC_READ_CLIENT_SECRET: 'test-only' });
  const seen = { mints: 0, admin: [] };
  let clock = 1_000_000;
  const fetch = async (url) => {
    if (url.endsWith('/protocol/openid-connect/token')) {
      seen.mints += 1;
      return json(tokenBody || { access_token: `token-${seen.mints}`, expires_in: expiresIn });
    }
    const path = url.slice(url.indexOf('/admin/realms/')).replace(/^\/admin\/realms\/[^/]+/, '');
    seen.admin.push(path);
    const route = routes[path];
    return route ? route() : json({ error: 'not found' }, 404);
  };
  const kc = createKeycloakAdmin({ fetch, now: () => clock });
  return { kc, seen, advance: ms => { clock += ms; } };
}

test('a 401 re-mints the token once, then fails with that status', async (t) => {
  t.mock.method(logger, 'error', () => {});
  const { kc, seen } = fakeKeycloak(t, { '/users/abc/groups?briefRepresentation=false': () => json({}, 401) });
  await assert.rejects(kc.userGroups('abc'), err => err.status === 401);
  assert.strictEqual(seen.mints, 2);
});

test('a failed call logs one error line naming the call and status', async (t) => {
  const error = t.mock.method(logger, 'error', () => {});
  const { kc } = fakeKeycloak(t, { '/users/abc/groups?briefRepresentation=false': () => json({}, 503) });
  await assert.rejects(kc.userGroups('abc'));
  assert.deepStrictEqual(error.mock.calls.map(call => call.arguments[0]),
    ['[demi-api] centre keycloak user-groups failed status=503']);
});

test('a token answer without access_token logs and throws that reason, never the secret', async (t) => {
  const error = t.mock.method(logger, 'error', () => {});
  const { kc } = fakeKeycloak(t, {}, { tokenBody: { token_type: 'Bearer' } });
  const err = await kc.userGroups('abc').catch(e => e);
  assert.match(err.cause.message, /no access_token/);
  const [line, meta] = error.mock.calls[0].arguments;
  assert.strictEqual(line, '[demi-api] centre keycloak token failed status=200');
  assert.match(meta.error, /no access_token/);
  assert.doesNotMatch(JSON.stringify(error.mock.calls.map(call => call.arguments)), /test-only/);
});

test('the token is reused until 30 s before it expires', async (t) => {
  const { kc, seen, advance } = fakeKeycloak(t, { '/users/u1': () => json({ id: 'u1' }) }, { expiresIn: 60 });
  await kc.getUser('u1');
  advance(29_000);
  await kc.getUser('u1');
  assert.strictEqual(seen.mints, 1);
  advance(2_000);
  await kc.getUser('u1');
  assert.strictEqual(seen.mints, 2);
});

test('the app group and its children are cached for 300 s', async (t) => {
  const { kc, seen, advance } = fakeKeycloak(t, {
    '/group-by-path/TRACK': () => json({ id: 'g-track', name: 'TRACK', path: '/TRACK' }),
    '/groups/g-track/children?briefRepresentation=false&max=100': () => json([{ id: 'g-user', name: 'USER' }])
  });
  const first = await kc.appGroup('TRACK');
  assert.deepStrictEqual(first.subGroups.map(g => g.name), ['USER']);
  advance(299_000);
  await kc.appGroup('TRACK');
  assert.strictEqual(seen.admin.filter(p => p.startsWith('/group-by-path')).length, 1);
  advance(2_000);
  await kc.appGroup('TRACK');
  assert.strictEqual(seen.admin.filter(p => p.startsWith('/group-by-path')).length, 2);
});

const CENTRE_UUID = '3f2b8c1e-5d4a-4e6b-9c7d-0a1b2c3d4e5f';

test('client roles are read through the configured epic-centre uuid, with no client lookup', async (t) => {
  useEnv(t, { DEMI_CENTRE_KC_CLIENT_UUID: CENTRE_UUID });
  const { kc, seen } = fakeKeycloak(t, {
    [`/users/abc/role-mappings/clients/${CENTRE_UUID}/composite`]: () => json([{ name: 'edit_app_url' }])
  });
  assert.deepStrictEqual(await kc.userClientRoles('abc'), ['edit_app_url']);
  assert.deepStrictEqual(seen.admin.filter(p => p.startsWith('/clients')), []);
});

test('an unset or malformed epic-centre uuid reads no client roles, makes no call and warns once', async (t) => {
  const warn = t.mock.method(logger, 'warn', () => {});
  useEnv(t, { DEMI_CENTRE_KC_CLIENT_UUID: '' });
  const { kc, seen } = fakeKeycloak(t, {});
  assert.deepStrictEqual(await kc.userClientRoles('abc'), []);
  process.env.DEMI_CENTRE_KC_CLIENT_UUID = '../../users';
  assert.deepStrictEqual(await kc.userClientRoles('abc'), []);
  assert.deepStrictEqual(seen.admin, []);
  assert.strictEqual(warn.mock.callCount(), 1);
});

test('a user is read by Keycloak id', async (t) => {
  const { kc } = fakeKeycloak(t, { '/users/f8fb05eb': () => json({ id: 'f8fb05eb', username: 'abc@idir', enabled: true }) });
  assert.strictEqual((await kc.getUser('f8fb05eb')).username, 'abc@idir');
});

test('a missing user reads as null', async (t) => {
  const { kc } = fakeKeycloak(t, {});
  assert.strictEqual(await kc.getUser('gone'), null);
});

test('group members are read by group id', async (t) => {
  const { kc } = fakeKeycloak(t, { '/groups/g-admin/members': () => json([{ id: 'u1', email: 'a@gov.bc.ca' }]) });
  assert.deepStrictEqual((await kc.groupMembers('g-admin')).map(u => u.email), ['a@gov.bc.ca']);
});
