'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/config');
const kc = require('../../src/centre/keycloak-admin');
const rateLimit = require('../../src/centre/rate-limit');
const kcManage = require('../../src/centre/keycloak-manage');
const { logger } = require('../../src/utils/logger');
const { AUDIT_STREAM } = require('../../src/utils/audit');
const { mockRes } = require('../helpers/mock-res');
const { useEnv } = require('../helpers/sync-out-eagle');
const { recordEvents } = require('../helpers/record-events');
const { listUsers, getUser, setUserEnabled, accessLevels } = require('../../src/controllers/centre-users');

const group = (path, attrs = {}) => ({
  id: `g-${path}`,
  name: path.split('/').pop(),
  path: `/${path}`,
  attributes: Object.fromEntries(Object.entries(attrs).map(([key, value]) => [key, [String(value)]]))
});
const DST_ADMIN = group('CENTRE/SUPER_USER');
const TRACK_ADMIN = group('TRACK/INSTANCE_ADMIN');
const TRACK_USER = group('TRACK/USER', { level: 1, display_name: 'User' });
const TRACK_HIDDEN = group('TRACK/SUPPORT', { level: 3, display_name: 'Support', hide_in_centre: 'true' });
const SUBMIT_STAFF = group('SUBMIT/STAFF', { level: 2, display_name: 'Staff' });
const APP_GROUPS = { TRACK: [TRACK_USER, TRACK_HIDDEN], SUBMIT: [SUBMIT_STAFF] };

const ADMIN = { id: '0a0a0a0a-0000-4000-8000-000000000001', username: 'admin01@idir', firstName: 'Pat', lastName: 'Lee', email: 'pat.lee@example.test', enabled: true };
const TARGET = { id: '0a0a0a0a-0000-4000-8000-000000000002', username: 'target02@idir', firstName: 'Test', lastName: 'Target', email: 'target@example.test', enabled: true };
const SERVICE = { id: '0a0a0a0a-0000-4000-8000-000000000003', username: 'service-account-demi', enabled: true };
const LOCAL = { id: '0a0a0a0a-0000-4000-8000-000000000004', username: 'automated', enabled: true };

const token = (sub, preferredUsername) => ({ sub, preferred_username: preferredUsername, iss: 'https://kc.test/realms/eao-epic' });

/** A Keycloak stand-in: `memberships` maps user id to direct groups; Keycloak writes are recorded. */
function directory(t, memberships) {
  // Process-wide windows: without this each case inherits the previous one's count.
  rateLimit.overListLimit.reset();
  rateLimit.overWriteLimit.reset();
  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read', DEMI_CENTRE_KC_MANAGE_CLIENT_ID: 'demi-centre-manage' });
  t.mock.method(logger, 'warn', () => {});
  const users = [ADMIN, TARGET, SERVICE, LOCAL];
  const groupsOf = id => memberships[id] || [];
  t.mock.method(kc, 'userGroups', async id => groupsOf(id));
  t.mock.method(kc, 'getUser', async id => users.find(user => user.id === id) || null);
  t.mock.method(kc, 'searchUsers', async () => users);
  t.mock.method(kc, 'appGroup', async (name) => {
    if (!APP_GROUPS[name]) throw Object.assign(new Error('no such group'), { status: 404 });
    return { id: `g-${name}`, name, path: `/${name}`, subGroups: APP_GROUPS[name] };
  });
  t.mock.method(kc, 'groupMembers', async gid => users.filter(user => groupsOf(user.id).some(g => g.id === gid)));
  return t.mock.method(kcManage, 'setUserEnabled', async () => null);
}

async function call(handler, user, { params = {}, query = {}, body } = {}) {
  const res = mockRes();
  await handler({ user, params, query, body, headers: {} }, res);
  return res;
}

const appNames = row => row.access.map(access => access.appName);

// Every list call needs a term now: an empty search returned the whole IDIR directory.
const LIST = { query: { search: 'lee' } };

test('a caller who administers no app cannot list users', async (t) => {
  directory(t, { [ADMIN.id]: [TRACK_USER] });
  const res = await call(listUsers, token(ADMIN.id, ADMIN.username), LIST);
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual(kc.searchUsers.mock.callCount(), 0);
});

test('the user list answers 429 past 30 calls a minute per caller, then serves again after the window', async (t) => {
  const sub = '0a0a0a0a-0000-4000-8000-000000000009';
  directory(t, { [sub]: [TRACK_ADMIN] });
  t.mock.timers.enable({ apis: ['Date'], now: 5_000_000 });
  const caller = token(sub, 'limited09@idir');
  const first = await Promise.all(Array.from({ length: 30 }, () => call(listUsers, caller, LIST)));
  assert.deepStrictEqual([...new Set(first.map(res => res.statusCode))], [200]);
  assert.strictEqual((await call(listUsers, caller, LIST)).statusCode, 429);
  t.mock.timers.tick(60_000);
  assert.strictEqual((await call(listUsers, caller, LIST)).statusCode, 200);
});

test('the user list holds only @idir usernames, each row with its Keycloak id', async (t) => {
  directory(t, { [ADMIN.id]: [TRACK_ADMIN] });
  const res = await call(listUsers, token(ADMIN.id, ADMIN.username), LIST);
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body.map(row => [row.id, row.username]),
    [[ADMIN.id, ADMIN.username], [TARGET.id, TARGET.username]]);
});

test('an app admin sees list rows only for the apps they administer', async (t) => {
  directory(t, { [ADMIN.id]: [TRACK_ADMIN], [TARGET.id]: [TRACK_USER, SUBMIT_STAFF] });
  const res = await call(listUsers, token(ADMIN.id, ADMIN.username), LIST);
  const row = res.body.find(r => r.id === TARGET.id);
  assert.deepStrictEqual(row.access, [{ appName: 'epic_track', groupName: 'USER', displayName: 'User', level: 1 }]);
});

test('user detail shows an app admin only their apps, and the DST admin every app', async (t) => {
  const memberships = { [TARGET.id]: [TRACK_USER, SUBMIT_STAFF] };
  directory(t, memberships);
  memberships[ADMIN.id] = [TRACK_ADMIN];
  const asTrackAdmin = await call(getUser, token(ADMIN.id, ADMIN.username), { params: { userId: TARGET.id } });
  assert.deepStrictEqual(appNames(asTrackAdmin.body), ['epic_track']);
  memberships[ADMIN.id] = [DST_ADMIN];
  const asDstAdmin = await call(getUser, token(ADMIN.id, ADMIN.username), { params: { userId: TARGET.id } });
  assert.deepStrictEqual(appNames(asDstAdmin.body), ['epic_track', 'epic_submit']);
});

test('a non-admin reads their own detail by sub, whatever preferred_username says', async (t) => {
  directory(t, { [TARGET.id]: [TRACK_USER, SUBMIT_STAFF] });
  const res = await call(getUser, token(TARGET.id, 'Test'), { params: { userId: TARGET.id } });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(appNames(res.body), ['epic_track', 'epic_submit']);
});

test('a matching preferred_username with another sub does not read a user as self', async (t) => {
  directory(t, { [TARGET.id]: [TRACK_USER] });
  const res = await call(getUser, token(ADMIN.id, TARGET.username), { params: { userId: TARGET.id } });
  assert.strictEqual(res.statusCode, 403);
});

test('an app admin cannot read the detail of an account that is not a centre user', async (t) => {
  directory(t, { [ADMIN.id]: [TRACK_ADMIN] });
  const res = await call(getUser, token(ADMIN.id, ADMIN.username), { params: { userId: SERVICE.id } });
  assert.strictEqual(res.statusCode, 404);
});

test('an app admin reads the detail of a local centre user, who has no @idir name', async (t) => {
  directory(t, { [ADMIN.id]: [TRACK_ADMIN] });
  const previous = config.centreLocalUsers;
  config.centreLocalUsers = [LOCAL.id];
  t.after(() => { config.centreLocalUsers = previous; });
  const res = await call(getUser, token(ADMIN.id, ADMIN.username), { params: { userId: LOCAL.id } });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.id, LOCAL.id);
});

test('an app admin who is not the DST admin cannot turn an account off', async (t) => {
  const writes = directory(t, { [ADMIN.id]: [TRACK_ADMIN] });
  const res = await call(setUserEnabled, token(ADMIN.id, ADMIN.username),
    { params: { userId: TARGET.id }, body: { enabled: false } });
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual(writes.mock.callCount(), 0);
});

test('the DST admin cannot turn their own account off, matched by sub alone', async (t) => {
  const writes = directory(t, { [ADMIN.id]: [DST_ADMIN] });
  const res = await call(setUserEnabled, token(ADMIN.id, 'Admin'),
    { params: { userId: ADMIN.id }, body: { enabled: false } });
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual(writes.mock.callCount(), 0);
});

test('an upper-case copy of the caller\'s own id is still self', async (t) => {
  const writes = directory(t, { [ADMIN.id]: [DST_ADMIN] });
  const res = await call(setUserEnabled, token(ADMIN.id, 'Admin'),
    { params: { userId: ADMIN.id.toUpperCase() }, body: { enabled: false } });
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual(writes.mock.callCount(), 0);
});

test('the DST admin turns another account off: only enabled reaches Keycloak, and it is audited', async (t) => {
  const writes = directory(t, { [ADMIN.id]: [DST_ADMIN] });
  const rows = recordEvents(t);
  // Same preferred_username as the target, another sub: not self.
  const res = await call(setUserEnabled, token(ADMIN.id, TARGET.username),
    { params: { userId: TARGET.id }, body: { enabled: false } });
  assert.strictEqual(res.statusCode, 204);
  assert.deepStrictEqual(writes.mock.calls.map(c => c.arguments), [[TARGET.id, false]]);
  const audit = await rows(AUDIT_STREAM);
  assert.deepStrictEqual(audit.map(row => [row.Action, row.Outcome, row.TargetId]), [['centre.user.disable', 'success', TARGET.id]]);
  const { actorName, actorEmail, targetName, targetEmail, username } = audit[0].Detail;
  assert.deepStrictEqual({ actorName, actorEmail, targetName, targetEmail, username },
    { actorName: 'Pat Lee', actorEmail: 'pat.lee@example.test', targetName: 'Test Target', targetEmail: 'target@example.test', username: 'target02@idir' });
});

test('a DST admin cannot turn another DST admin off, and the refusal is logged', async (t) => {
  const writes = directory(t, { [ADMIN.id]: [DST_ADMIN], [TARGET.id]: [DST_ADMIN] });
  const res = await call(setUserEnabled, token(ADMIN.id, ADMIN.username),
    { params: { userId: TARGET.id }, body: { enabled: false } });
  assert.strictEqual(res.statusCode, 403);
  assert.deepStrictEqual(res.body, { error: 'Forbidden. Another DST admin\'s account cannot be turned off.' });
  assert.strictEqual(writes.mock.callCount(), 0);
  assert.deepStrictEqual(logger.warn.mock.calls.map(c => c.arguments[0]),
    [`[demi-api] centre user-enabled refused sub=${ADMIN.id} reason=target-dst-admin`]);
});

test('a DST admin turns another DST admin on', async (t) => {
  const writes = directory(t, { [ADMIN.id]: [DST_ADMIN], [TARGET.id]: [DST_ADMIN] });
  const res = await call(setUserEnabled, token(ADMIN.id, ADMIN.username),
    { params: { userId: TARGET.id }, body: { enabled: true } });
  assert.strictEqual(res.statusCode, 204);
  assert.deepStrictEqual(writes.mock.calls.map(c => c.arguments), [[TARGET.id, true]]);
});

test('a PATCH body with any key besides enabled is refused before Keycloak', async (t) => {
  const writes = directory(t, { [ADMIN.id]: [DST_ADMIN] });
  const res = await call(setUserEnabled, token(ADMIN.id, ADMIN.username),
    { params: { userId: TARGET.id }, body: { enabled: true, firstName: 'Changed' } });
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(writes.mock.callCount(), 0);
});

test('an account that is not an IDIR user cannot be turned off', async (t) => {
  const writes = directory(t, { [ADMIN.id]: [DST_ADMIN] });
  const res = await call(setUserEnabled, token(ADMIN.id, ADMIN.username),
    { params: { userId: SERVICE.id }, body: { enabled: false } });
  assert.strictEqual(res.statusCode, 404);
  assert.strictEqual(writes.mock.callCount(), 0);
});

test('PATCH answers 503 while the manage client is not configured', async (t) => {
  const writes = directory(t, { [ADMIN.id]: [DST_ADMIN] });
  useEnv(t, { DEMI_CENTRE_KC_MANAGE_CLIENT_ID: '' });
  const res = await call(setUserEnabled, token(ADMIN.id, ADMIN.username),
    { params: { userId: TARGET.id }, body: { enabled: false } });
  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(writes.mock.callCount(), 0);
});

test('a failed Keycloak write answers 502 and is audited as a failure', async (t) => {
  const writes = directory(t, { [ADMIN.id]: [DST_ADMIN] });
  writes.mock.mockImplementation(async () => { throw Object.assign(new Error('centre keycloak user-enabled failed status=403'), { status: 403 }); });
  const rows = recordEvents(t);
  const res = await call(setUserEnabled, token(ADMIN.id, ADMIN.username),
    { params: { userId: TARGET.id }, body: { enabled: true } });
  assert.strictEqual(res.statusCode, 502);
  const audit = await rows(AUDIT_STREAM);
  assert.deepStrictEqual(audit.map(row => [row.Action, row.Outcome, row.Detail.status, row.Detail.reason, row.Detail.actorName]),
    [['centre.user.enable', 'failure', 403, 'keycloak-refused', 'Pat Lee']]);
});

test('access levels list the named, non-hidden subgroups for an admin of the app', async (t) => {
  directory(t, { [ADMIN.id]: [TRACK_ADMIN] });
  const res = await call(accessLevels, token(ADMIN.id, ADMIN.username), { params: { app: 'epic_track' } });
  assert.deepStrictEqual(res.body, [{ groupName: 'USER', displayName: 'User', level: 1 }]);
});

test('access levels of an app the caller does not administer are refused', async (t) => {
  directory(t, { [ADMIN.id]: [TRACK_ADMIN] });
  const res = await call(accessLevels, token(ADMIN.id, ADMIN.username), { params: { app: 'epic_submit' } });
  assert.strictEqual(res.statusCode, 403);
});

test('access levels answer 404 for an app whose group the realm lacks', async (t) => {
  directory(t, { [ADMIN.id]: [DST_ADMIN] });
  const res = await call(accessLevels, token(ADMIN.id, ADMIN.username), { params: { app: 'epic_public' } });
  assert.strictEqual(res.statusCode, 404);
});

test('the user list requires a search of at least three characters', async (t) => {
  // The minimum screens-access.md specifies, enforced on the server: a shorter term is answered 400
  // and the Keycloak search is never reached, so it cannot run unfiltered.
  directory(t, { [ADMIN.id]: [TRACK_ADMIN] });
  const caller = token(ADMIN.id, ADMIN.username);

  for (const search of ['', '  ', 'l', 'le', ' le ']) {
    const res = await call(listUsers, caller, { query: { search } });
    assert.strictEqual(res.statusCode, 400, `search=${JSON.stringify(search)} should be refused`);
    assert.match(res.body.error, /at least 3 characters/);
  }
  // No search parameter behaves as the empty one, not as "no filter".
  assert.strictEqual((await call(listUsers, caller, { query: {} })).statusCode, 400);

  assert.strictEqual(kc.searchUsers.mock.callCount(), 0, 'a refused search must not reach Keycloak');
});

test('three characters are enough, and the term is trimmed before it is sent', async (t) => {
  directory(t, { [ADMIN.id]: [TRACK_ADMIN] });
  const res = await call(listUsers, token(ADMIN.id, ADMIN.username), { query: { search: '  lee  ' } });

  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(kc.searchUsers.mock.calls[0].arguments, ['lee']);
});
