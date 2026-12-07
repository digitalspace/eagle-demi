'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createKeycloakAdmin } = require('../../src/centre/keycloak-admin');
const { logger } = require('../../src/utils/logger');
const { useEnv } = require('../helpers/sync-out-eagle');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

const USER = '0b0b0b0b-0000-4000-8000-000000000001';
const TRACK = '0b0b0b0b-0000-4000-8000-00000000000a';
const ADMINS = '0b0b0b0b-0000-4000-8000-00000000000b';

/**
 * A fake Keycloak: token mints answer `expires_in` 300 and are counted, admin paths answer from
 * `routes` (path and query after /admin/realms/<realm> -> Response). Every admin URL is recorded.
 */
function fakeKeycloak(t, routes, { expiresIn = 300, tokenBody } = {}) {
  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read', DEMI_CENTRE_KC_READ_CLIENT_SECRET: 'test-only' });
  const seen = { mints: 0, admin: [], adminInits: [] };
  let clock = 1_000_000;
  const fetch = async (url, init) => {
    if (url.endsWith('/protocol/openid-connect/token')) {
      seen.mints += 1;
      return json(tokenBody || { access_token: `token-${seen.mints}`, expires_in: expiresIn });
    }
    const path = url.slice(url.indexOf('/admin/realms/')).replace(/^\/admin\/realms\/[^/]+/, '');
    seen.admin.push(path);
    seen.adminInits.push(init);
    const route = routes[path];
    return route ? route() : json({ error: 'not found' }, 404);
  };
  const kc = createKeycloakAdmin({ fetch, now: () => clock });
  return { kc, seen, advance: ms => { clock += ms; } };
}

test('a 401 re-mints the token once, then fails with that status', async (t) => {
  t.mock.method(logger, 'error', () => {});
  const { kc, seen } = fakeKeycloak(t, { [`/users/${USER}/groups?briefRepresentation=false`]: () => json({}, 401) });
  await assert.rejects(kc.userGroups(USER), err => err.status === 401);
  assert.strictEqual(seen.mints, 2);
});

test('a failed call logs one error line naming the call and status', async (t) => {
  const error = t.mock.method(logger, 'error', () => {});
  const { kc } = fakeKeycloak(t, { [`/users/${USER}/groups?briefRepresentation=false`]: () => json({}, 503) });
  await assert.rejects(kc.userGroups(USER));
  assert.deepStrictEqual(error.mock.calls.map(call => call.arguments[0]),
    ['[demi-api] centre keycloak user-groups failed status=503']);
});

test('a token answer without access_token logs and throws that reason, never the secret', async (t) => {
  const error = t.mock.method(logger, 'error', () => {});
  const { kc } = fakeKeycloak(t, {}, { tokenBody: { token_type: 'Bearer' } });
  const err = await kc.userGroups(USER).catch(e => e);
  assert.match(err.cause.message, /no access_token/);
  const [line, meta] = error.mock.calls[0].arguments;
  assert.strictEqual(line, '[demi-api] centre keycloak token failed status=200');
  assert.match(meta.error, /no access_token/);
  assert.doesNotMatch(JSON.stringify(error.mock.calls.map(call => call.arguments)), /test-only/);
});

test('an Admin API call never follows a redirect with the token', async (t) => {
  const { kc, seen } = fakeKeycloak(t, { [`/users/${USER}`]: () => json({ id: USER }) });
  await kc.getUser(USER);
  assert.strictEqual(seen.adminInits[0].redirect, 'error');
});

test('the token is reused until 30 s before it expires', async (t) => {
  const { kc, seen, advance } = fakeKeycloak(t, { [`/users/${USER}`]: () => json({ id: USER }) }, { expiresIn: 60 });
  await kc.getUser(USER);
  advance(29_000);
  await kc.getUser(USER);
  assert.strictEqual(seen.mints, 1);
  advance(2_000);
  await kc.getUser(USER);
  assert.strictEqual(seen.mints, 2);
});

test('the app group and its children are cached for 300 s', async (t) => {
  const { kc, seen, advance } = fakeKeycloak(t, {
    '/group-by-path/TRACK': () => json({ id: TRACK, name: 'TRACK', path: '/TRACK' }),
    [`/groups/${TRACK}/children?briefRepresentation=false&max=100`]: () => json([{ id: ADMINS, name: 'USER' }])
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

test('a missing app group rejects with status 404 and logs no error', async (t) => {
  const error = t.mock.method(logger, 'error', () => {});
  const { kc } = fakeKeycloak(t, {});
  await assert.rejects(kc.appGroup('PUBLIC'), err => err.status === 404);
  assert.strictEqual(error.mock.callCount(), 0);
});

test('a user is read by Keycloak id', async (t) => {
  const { kc } = fakeKeycloak(t, { [`/users/${USER}`]: () => json({ id: USER, username: 'abc@idir', enabled: true }) });
  assert.strictEqual((await kc.getUser(USER)).username, 'abc@idir');
});

test('a missing user reads as null', async (t) => {
  const { kc } = fakeKeycloak(t, {});
  assert.strictEqual(await kc.getUser(USER), null);
});

const MEMBERS = `/groups/${ADMINS}/members?max=2000`;

test('group members are read by group id', async (t) => {
  const { kc } = fakeKeycloak(t, { [MEMBERS]: () => json([{ id: USER, email: 'a@gov.bc.ca' }]) });
  assert.deepStrictEqual((await kc.groupMembers(ADMINS)).map(u => u.email), ['a@gov.bc.ca']);
});

test('group members are cached for 60 s', async (t) => {
  const { kc, seen, advance } = fakeKeycloak(t, { [MEMBERS]: () => json([]) });
  await kc.groupMembers(ADMINS);
  advance(59_000);
  await kc.groupMembers(ADMINS);
  assert.strictEqual(seen.admin.filter(p => p === MEMBERS).length, 1);
  advance(2_000);
  await kc.groupMembers(ADMINS);
  assert.strictEqual(seen.admin.filter(p => p === MEMBERS).length, 2);
});

test('forgetting a group drops its cached members', async (t) => {
  const { kc, seen } = fakeKeycloak(t, { [MEMBERS]: () => json([]) });
  await kc.groupMembers(ADMINS);
  kc.forgetGroupMembers(ADMINS);
  await kc.groupMembers(ADMINS);
  assert.strictEqual(seen.admin.filter(p => p === MEMBERS).length, 2);
});

test('an id that is not a Keycloak id never reaches a URL', async (t) => {
  const { kc, seen } = fakeKeycloak(t, {});
  assert.strictEqual(await kc.getUser('..'), null);
  await assert.rejects(kc.userGroups('../clients'));
  await assert.rejects(kc.groupMembers(`${ADMINS}/..`));
  assert.deepStrictEqual(seen.admin, []);
});

test('the submit client never reaches the Admin API, not even for a token', async (t) => {
  const { kc, seen } = fakeKeycloak(t, { [`/users/${USER}`]: () => json({ id: USER }) });
  useEnv(t, { DEMI_CENTRE_KC_SUBMIT_CLIENT_ID: 'demi-centre-submit' });
  await assert.rejects(kc.adminCall('submit', 'user', `/users/${USER}`), /not for the Admin API/);
  assert.deepStrictEqual([seen.mints, seen.admin], [0, []]);
});

test('a page that comes back full logs one warn line', async (t) => {
  const warn = t.mock.method(logger, 'warn', () => {});
  const rows = Array.from({ length: 2000 }, () => ({ id: USER }));
  const { kc } = fakeKeycloak(t, { [MEMBERS]: () => json(rows) });
  await kc.groupMembers(ADMINS);
  assert.deepStrictEqual(warn.mock.calls.map(call => call.arguments[0]),
    ['[demi-api] centre keycloak group-members returned 2000 rows, the most asked for; any more are missing']);
});
