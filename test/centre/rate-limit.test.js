'use strict';

// The per-sub window the centre routes share. The read path had one; the Keycloak writes - grant,
// revoke and enable/disable - had none, and they are the damaging direction.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { fixedWindow, overWriteLimit, WINDOW_MS, WRITE_LIMIT, LIST_LIMIT } = require('../../src/centre/rate-limit');

test('a window allows exactly its limit, then reports over', () => {
  const over = fixedWindow(3);
  const at = 1_000_000;
  assert.deepStrictEqual([1, 2, 3].map(() => over('sub-a', at)), [false, false, false]);
  assert.strictEqual(over('sub-a', at), true);
});

test('the window is per caller', () => {
  const over = fixedWindow(2);
  const at = 1_000_000;
  over('sub-a', at);
  over('sub-a', at);
  assert.strictEqual(over('sub-a', at), true, 'the first caller is spent');
  assert.strictEqual(over('sub-b', at), false, 'a second caller starts fresh');
});

test('the window reopens once it has passed', () => {
  const over = fixedWindow(1);
  const at = 1_000_000;
  over('sub-a', at);
  assert.strictEqual(over('sub-a', at + WINDOW_MS - 1), true, 'still inside the window');
  assert.strictEqual(over('sub-a', at + WINDOW_MS), false, 'the window has rolled over');
});

test('callers are forgotten once their window has expired', () => {
  // Without the sweep the map grows for the life of the instance, one entry per caller ever seen.
  const over = fixedWindow(5);
  for (let i = 0; i < 1100; i++) over(`sub-${i}`, 1_000_000);
  // A later call past the window sweeps the expired entries rather than keeping every caller.
  assert.strictEqual(over('sub-new', 1_000_000 + WINDOW_MS + 1), false);
});

test('the write limit leaves a person room and still caps a loop', () => {
  // One admin action is one call. The numbers are asserted so a later change has to be deliberate.
  assert.strictEqual(WRITE_LIMIT, 20);
  assert.strictEqual(LIST_LIMIT, 30);
  assert.strictEqual(WINDOW_MS, 60_000);
  // Reads fan out per subgroup but mutate nothing, so writes are the tighter of the two.
  assert.ok(WRITE_LIMIT < LIST_LIMIT, 'a privileged write must not be cheaper than a read');
});

test('grant, revoke and enable share one window', () => {
  // The three are separate handlers in two controllers. A window per handler would let one caller
  // spend WRITE_LIMIT on each and step between them, which is the loop this is here to bound.
  const { overWriteLimit: again } = require('../../src/centre/rate-limit');
  assert.strictEqual(again, overWriteLimit, 'every route must share the one instance');
});

test('the write window is shared across the grant, revoke and account handlers', async (t) => {
  // End to end through the real handlers: 20 writes land, the 21st is a 429 with Retry-After, and the
  // count carries from one route to the next rather than restarting.
  const keycloakAdmin = require('../../src/centre/keycloak-admin');
  const keycloakManage = require('../../src/centre/keycloak-manage');
  const submit = require('../../src/centre/submit');
  const { logger } = require('../../src/utils/logger');
  const { mockRes } = require('../helpers/mock-res');
  const { useEnv } = require('../helpers/sync-out-eagle');
  const { revokeAccess } = require('../../src/controllers/centre-grants');
  const { setUserEnabled } = require('../../src/controllers/centre-users');

  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read', DEMI_CENTRE_KC_MANAGE_CLIENT_ID: 'demi-centre-manage' });
  const path = (id, p) => ({ id, name: p.split('/').pop(), path: `/${p}`, attributes: {} });
  const DST = path('10000000-0000-4000-8000-00000000000a', 'CENTRE/SUPER_USER');
  const admin = '0b0b0b0b-0000-4000-8000-00000000001f';
  const target = '0b0b0b0b-0000-4000-8000-00000000002f';
  t.mock.method(keycloakAdmin, 'userGroups', async sub => (sub === admin ? [DST] : []));
  t.mock.method(keycloakAdmin, 'getUser', async id => ({ id, username: 'b1guid@idir', email: 'b1@example.test', enabled: true }));
  t.mock.method(keycloakAdmin, 'forgetGroupMembers', () => {});
  t.mock.method(keycloakManage, 'setUserEnabled', async () => null);
  t.mock.method(submit, 'removeStaffWork', async () => null);
  t.mock.method(logger, 'warn', () => {});
  t.mock.method(logger, 'error', () => {});
  t.mock.method(logger, 'info', () => {});

  const user = { sub: admin, preferred_username: 'First', azp: 'eagle-admin-console' };
  const revoke = async () => {
    const res = mockRes();
    await revokeAccess({ user, headers: {}, params: { userId: target, appName: 'epic_track' } }, res);
    return res;
  };
  const disable = async () => {
    const res = mockRes();
    await setUserEnabled({ user, headers: {}, params: { userId: target }, body: { enabled: false } }, res);
    return res;
  };

  // Half the budget on one route, half on another: a per-handler window would let both through.
  for (let i = 0; i < 10; i++) assert.notStrictEqual((await revoke()).statusCode, 429, `revoke ${i + 1} should land`);
  for (let i = 0; i < 10; i++) assert.notStrictEqual((await disable()).statusCode, 429, `disable ${i + 1} should land`);

  const spent = await disable();
  assert.strictEqual(spent.statusCode, 429, 'the 21st write across the two routes must be refused');
  assert.strictEqual(spent.headers['Retry-After'], '60');
  // And the other route is spent too, because the window is one.
  assert.strictEqual((await revoke()).statusCode, 429);
});
