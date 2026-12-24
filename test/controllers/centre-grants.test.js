'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/config');
const keycloakAdmin = require('../../src/centre/keycloak-admin');
const keycloakManage = require('../../src/centre/keycloak-manage');
const mail = require('../../src/centre/mail');
const accessRequests = require('../../src/repositories/access-requests');
const audit = require('../../src/utils/audit');
const rateLimit = require('../../src/centre/rate-limit');
const { logger } = require('../../src/utils/logger');
const { mockRes } = require('../helpers/mock-res');
const { captureFetch } = require('../helpers/capture-fetch');
const { useEnv } = require('../helpers/sync-out-eagle');
const { grantAccess, revokeAccess, listAccessRequests, rejectAccessRequest } = require('../../src/controllers/centre-grants');

const TRACK_ADMIN = '00000000-0000-4000-8000-0000000000a1';
const PUBLIC_ADMIN = '00000000-0000-4000-8000-0000000000a2';
const DST_ADMIN = '00000000-0000-4000-8000-0000000000a3';
const OTHER_DST_ADMIN = '00000000-0000-4000-8000-0000000000a4';
const STAFF = '00000000-0000-4000-8000-0000000000b1';
const OTHER_STAFF = '00000000-0000-4000-8000-0000000000b2';
const SERVICE_ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const LOCAL_USER = '00000000-0000-4000-8000-0000000000c2';
const SUBMIT_URL = 'https://submit.example.test';

const group = (id, path, attributes = {}) => ({
  id,
  name: path.split('/').pop(),
  path: `/${path}`,
  attributes: Object.fromEntries(Object.entries(attributes).map(([k, v]) => [k, [v]]))
});

const G = {
  track: group('10000000-0000-4000-8000-000000000001', 'TRACK'),
  trackViewer: group('10000000-0000-4000-8000-000000000002', 'TRACK/VIEWER', { level: '1', display_name: 'Viewer' }),
  trackEditor: group('10000000-0000-4000-8000-000000000003', 'TRACK/EDITOR', { level: '2', display_name: 'Editor' }),
  trackHidden: group('10000000-0000-4000-8000-000000000004', 'TRACK/SYSTEM', { level: '9', display_name: 'System', hide_in_centre: 'true' }),
  trackAdmin: group('10000000-0000-4000-8000-000000000005', 'TRACK/INSTANCE_ADMIN'),
  submitStaff: group('10000000-0000-4000-8000-000000000006', 'SUBMIT/STAFF', { level: '1', display_name: 'Staff' }),
  complianceViewer: group('10000000-0000-4000-8000-000000000007', 'COMPLIANCE/VIEWER', { level: '1', display_name: 'Viewer' }),
  publicAdmin: group('10000000-0000-4000-8000-000000000008', 'PUBLIC/INSTANCE_ADMIN'),
  publicViewer: group('10000000-0000-4000-8000-000000000009', 'PUBLIC/VIEWER', { level: '1', display_name: 'Viewer' }),
  dst: group('10000000-0000-4000-8000-00000000000a', 'CENTRE/SUPER_USER', { level: '9', display_name: 'DST admin' }),
  centreUser: group('10000000-0000-4000-8000-00000000000b', 'CENTRE/USER', { level: '1', display_name: 'User' })
};
const APP_GROUPS = {
  TRACK: { id: G.track.id, subGroups: [G.trackViewer, G.trackEditor, G.trackHidden, G.trackAdmin] },
  SUBMIT: { id: 'g-submit', subGroups: [G.submitStaff] },
  COMPLIANCE: { id: 'g-compliance', subGroups: [G.complianceViewer] },
  PUBLIC: { id: 'g-public', subGroups: [G.publicAdmin, G.publicViewer] },
  CENTRE: { id: 'g-centre', subGroups: [G.centreUser, G.dst] }
};
const ALL_GROUPS = Object.values(G);

const request = (appName, userId, createdAt, fields = {}) =>
  ({ id: `pending:${appName}:${userId}`, appName, userId, username: `${userId.slice(-2)}guid@idir`, status: 'PENDING', createdAt, ...fields });

/**
 * Keycloak and the accessRequests repository as in-memory state. `members` maps user id to the
 * groups they hold; the manage calls change it. `afterWrite(op, groupId, join)` acts as a concurrent admin.
 */
function setup(t, {
  env = {}, staffGroups = [G.track, G.trackViewer, G.publicViewer], requests = [], submit = () => ({ status: 200 }),
  failOn = null, decideLoses = false, afterWrite = () => {}
} = {}) {
  useEnv(t, {
    DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read',
    DEMI_CENTRE_KC_MANAGE_CLIENT_ID: 'demi-centre-manage',
    DEMI_CENTRE_KC_SUBMIT_CLIENT_ID: 'demi-centre-submit',
    DEMI_CENTRE_SUBMIT_API_URL: SUBMIT_URL,
    DEMI_CENTRE_MAIL: 'true',
    ...env
  });
  // Process-wide windows: without this each case inherits the previous one's count.
  rateLimit.overWriteLimit.reset();
  const members = new Map([
    [TRACK_ADMIN, [G.track, G.trackAdmin]],
    [PUBLIC_ADMIN, [G.publicAdmin]],
    [DST_ADMIN, [G.dst]],
    [OTHER_DST_ADMIN, [G.dst, G.track, G.trackViewer]],
    [STAFF, [...staffGroups]],
    [OTHER_STAFF, [G.track, G.trackViewer]],
    [SERVICE_ACCOUNT, [G.track]],
    [LOCAL_USER, [G.track]]
  ]);
  const users = {
    [TRACK_ADMIN]: { id: TRACK_ADMIN, username: 'a1guid@idir', firstName: 'Pat', lastName: 'Lee', email: 'pat.lee@example.test' },
    [STAFF]: { id: STAFF, username: 'b1guid@idir', firstName: 'Sam', lastName: 'Staff', email: 'staff@example.test' },
    [OTHER_STAFF]: { id: OTHER_STAFF, username: 'b2guid@idir', email: 'other@example.test' },
    [SERVICE_ACCOUNT]: { id: SERVICE_ACCOUNT, username: 'service-account-demi', email: '' },
    [LOCAL_USER]: { id: LOCAL_USER, username: 'automated', email: '' },
    [DST_ADMIN]: { id: DST_ADMIN, username: 'a3guid@idir', email: 'dst@example.test' },
    [OTHER_DST_ADMIN]: { id: OTHER_DST_ADMIN, username: 'a4guid@idir', email: 'dst2@example.test' }
  };
  const store = new Map(requests.map(row => [row.id, row]));

  const writes = [];
  const targetReads = [];
  t.mock.method(keycloakAdmin, 'userGroups', async (sub) => {
    if (sub === STAFF || sub === OTHER_STAFF) targetReads.push(`groups ${sub}`);
    return members.get(sub) || [];
  });
  t.mock.method(keycloakAdmin, 'appGroup', async (name) => APP_GROUPS[name]);
  t.mock.method(keycloakAdmin, 'getUser', async (id) => { targetReads.push(`user ${id}`); return users[id] || null; });
  t.mock.method(keycloakAdmin, 'clientToken', async (kind) => `${kind}-token`);
  const join = (userId, groupId) => {
    if (!members.get(userId).some(held => held.id === groupId)) {
      members.set(userId, [...members.get(userId), ALL_GROUPS.find(candidate => candidate.id === groupId)]);
    }
  };
  const failure = op => Object.assign(new Error(`centre keycloak ${op} failed status=500`), { status: 500 });
  t.mock.method(keycloakManage, 'removeUserFromGroup', async (userId, groupId) => {
    if (failOn === 'remove') throw failure('group-remove');
    writes.push(`remove ${groupId}`);
    members.set(userId, members.get(userId).filter(held => held.id !== groupId));
    afterWrite('remove', groupId, groupToAdd => join(userId, groupToAdd));
  });
  t.mock.method(keycloakManage, 'addUserToGroup', async (userId, groupId) => {
    if (failOn === 'add') throw failure('group-add');
    writes.push(`add ${groupId}`);
    join(userId, groupId);
    afterWrite('add', groupId, groupToAdd => join(userId, groupToAdd));
  });
  const forgotten = [];
  t.mock.method(keycloakAdmin, 'forgetGroupMembers', (groupId) => { forgotten.push(groupId); });
  // The users whose groups the API holds a kept answer for.
  const kept = new Set(members.keys());
  t.mock.method(keycloakAdmin, 'forgetUserGroups', (userId) => { kept.delete(userId); });

  t.mock.method(accessRequests, 'findById', async (id, appName) => {
    targetReads.push(`request ${id}`);
    const row = store.get(id);
    return row && (!appName || row.appName === appName) ? row : null;
  });
  t.mock.method(accessRequests, 'list', async ({ appName, status, userId }) => [...store.values()]
    .filter(row => (!appName || row.appName === appName) && (!status || row.status === status) && (!userId || row.userId === userId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  t.mock.method(accessRequests, 'decide', async (pending, { status, decidedBy }) => {
    if (decideLoses || !store.has(pending.id)) throw Object.assign(new Error('gone'), { statusCode: 404 });
    store.delete(pending.id);
    const decided = { ...pending, id: `decided-${store.size}-${pending.userId}`, status, decidedAt: '2026-12-04T00:00:00.000Z', decidedBy };
    store.set(decided.id, decided);
    return decided;
  });
  t.mock.method(accessRequests, 'reopen', async (decided, pending) => {
    store.delete(decided.id);
    store.set(pending.id, pending);
  });

  const audits = [];
  t.mock.method(audit, 'auditEvent', (req, event) => { audits.push(event); });
  const sent = [];
  t.mock.method(mail, 'sendMail', async (templateId, to, data) => { sent.push({ templateId, to, data }); return 'sent'; });
  const warnings = [];
  t.mock.method(logger, 'warn', (line) => { warnings.push(line); });
  t.mock.method(logger, 'error', () => {});
  t.mock.method(logger, 'info', () => {});

  const submitCalls = captureFetch(t, submit);

  const held = userId => members.get(userId).map(g => g.path).sort();
  const stopFailing = () => { failOn = null; };
  return { held, writes, forgotten, kept, targetReads, audits, sent, warnings, store, submitCalls, stopFailing };
}

const caller = sub => ({ sub, preferred_username: 'First', azp: 'eagle-admin-console' });
const BEARER = { authorization: 'Bearer caller-token' };

async function grant(callerSub, userId, body) {
  const res = mockRes();
  await grantAccess({ user: caller(callerSub), headers: BEARER, params: { userId }, body }, res);
  return res;
}

async function revoke(callerSub, userId, appName) {
  const res = mockRes();
  await revokeAccess({ user: caller(callerSub), headers: BEARER, params: { userId, appName } }, res);
  return res;
}

async function list(callerSub, query = {}) {
  const res = mockRes();
  await listAccessRequests({ user: caller(callerSub), query }, res);
  return res;
}

async function reject(callerSub, id) {
  const res = mockRes();
  await rejectAccessRequest({ user: caller(callerSub), params: { id } }, res);
  return res;
}

test('a grant leaves the user in only the chosen subgroup of that app and keeps the app group and other apps', async (t) => {
  const { held, writes, forgotten, audits } = setup(t);

  const res = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR' });

  assert.strictEqual(res.statusCode, 204);
  assert.deepStrictEqual(held(STAFF), ['/PUBLIC/VIEWER', '/TRACK', '/TRACK/EDITOR']);
  assert.deepStrictEqual(writes, [`remove ${G.trackViewer.id}`, `add ${G.trackEditor.id}`]);
  assert.deepStrictEqual(forgotten, [G.trackViewer.id, G.trackEditor.id]);
  assert.deepStrictEqual(audits.map(event => [event.action, event.targetId]), [['centre.access.grant', STAFF]]);
});

test('a grant to a user with no level in the app drops that user\'s kept groups and no one else\'s', async (t) => {
  const { kept } = setup(t, { staffGroups: [] });
  await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR' });
  assert.deepStrictEqual([kept.has(STAFF), kept.has(OTHER_STAFF)], [false, true]);
});

test('a revoke drops the user\'s kept groups', async (t) => {
  const { kept } = setup(t);
  await revoke(TRACK_ADMIN, STAFF, 'epic_track');
  assert.strictEqual(kept.has(STAFF), false);
});

test('a grant row names the admin and the user from Keycloak, not from the token', async (t) => {
  const { audits } = setup(t);

  await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR' });

  const { actorName, actorEmail, targetName, targetEmail, username } = audits[0].detail;
  assert.deepStrictEqual({ actorName, actorEmail, targetName, targetEmail, username },
    { actorName: 'Pat Lee', actorEmail: 'pat.lee@example.test', targetName: 'Sam Staff', targetEmail: 'staff@example.test', username: 'b1guid@idir' });
});

test('a grant whose admin lookup fails still answers 204, and its row has no admin name', async (t) => {
  const { audits, held } = setup(t);
  const getUser = keycloakAdmin.getUser;
  t.mock.method(keycloakAdmin, 'getUser', async (id) => {
    if (id === TRACK_ADMIN) throw Object.assign(new Error('centre keycloak user failed status=503'), { status: 503 });
    return getUser(id);
  });

  const res = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR' });

  assert.strictEqual(res.statusCode, 204);
  assert.ok(held(STAFF).includes('/TRACK/EDITOR'));
  assert.strictEqual(audits[0].outcome, undefined);
  assert.strictEqual('actorName' in audits[0].detail, false);
  assert.strictEqual(audits[0].detail.targetName, 'Sam Staff');
});

test('a revoke row names the user from Keycloak', async (t) => {
  const { audits } = setup(t);

  await revoke(TRACK_ADMIN, STAFF, 'epic_track');

  const { actorName, targetName, targetEmail, username } = audits[0].detail;
  assert.deepStrictEqual({ actorName, targetName, targetEmail, username },
    { actorName: 'Pat Lee', targetName: 'Sam Staff', targetEmail: 'staff@example.test', username: 'b1guid@idir' });
});

test('the DST admin cannot grant epic_compliance', async (t) => {
  const { writes, targetReads, warnings } = setup(t);

  const res = await grant(DST_ADMIN, STAFF, { appName: 'epic_compliance', groupName: 'VIEWER' });

  assert.strictEqual(res.statusCode, 403);
  assert.deepStrictEqual(writes, []);
  assert.deepStrictEqual(targetReads, []);
  assert.ok(warnings.includes(`[demi-api] centre grant refused sub=${DST_ADMIN} reason=dst-compliance`));
});

test('an admin of one app can neither grant nor revoke another, and the target is not read', async (t) => {
  const { writes, targetReads, audits } = setup(t);

  const granted = await grant(PUBLIC_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR' });
  const revoked = await revoke(PUBLIC_ADMIN, STAFF, 'epic_track');

  assert.strictEqual(granted.statusCode, 403);
  assert.strictEqual(revoked.statusCode, 403);
  assert.deepStrictEqual(writes, []);
  assert.deepStrictEqual(targetReads, []);
  assert.deepStrictEqual(audits, []);
});

test('a hidden subgroup is not grantable', async (t) => {
  const { writes } = setup(t);

  const res = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'SYSTEM' });

  assert.strictEqual(res.statusCode, 403);
  assert.deepStrictEqual(writes, []);
});

test('revoke removes every subgroup of the app and keeps the app group mapping', async (t) => {
  const { held, audits } = setup(t, { staffGroups: [G.track, G.trackViewer, G.trackAdmin, G.publicViewer] });

  const res = await revoke(TRACK_ADMIN, STAFF, 'epic_track');

  assert.strictEqual(res.statusCode, 204);
  assert.deepStrictEqual(held(STAFF), ['/PUBLIC/VIEWER', '/TRACK']);
  assert.deepStrictEqual(audits.map(event => [event.action, event.targetId]), [['centre.access.revoke', STAFF]]);
});

test('a Track revoke asks Submit to drop the staff work of the target username with the submit token', async (t) => {
  const { submitCalls: calls } = setup(t);

  await revoke(TRACK_ADMIN, STAFF, 'epic_track');

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, `${SUBMIT_URL}/api/staff-user-works/user/b1guid%40idir`);
  assert.strictEqual(calls[0].init.method, 'DELETE');
  assert.strictEqual(calls[0].init.headers.Authorization, 'Bearer submit-token');
});

test('a Submit grant creates the Submit staff user with the submit token and follows no redirect', async (t) => {
  const { submitCalls: calls } = setup(t, { submit: () => ({ status: 201 }) });

  const res = await grant(DST_ADMIN, STAFF, { appName: 'epic_submit', groupName: 'STAFF' });

  assert.strictEqual(res.statusCode, 204);
  assert.strictEqual(calls[0].url, `${SUBMIT_URL}/api/staff/staff-user/`);
  assert.deepStrictEqual(calls[0].body, { email: 'staff@example.test', group_name: 'SUBMIT/STAFF' });
  assert.strictEqual(calls[0].init.headers.Authorization, 'Bearer submit-token');
  assert.strictEqual(calls[0].init.redirect, 'error');
});

test('a failing Submit call does not fail the revoke', async (t) => {
  const { held, warnings } = setup(t, { submit: () => ({ ok: false, status: 503 }) });

  const res = await revoke(TRACK_ADMIN, STAFF, 'epic_track');

  assert.strictEqual(res.statusCode, 204);
  assert.deepStrictEqual(held(STAFF), ['/PUBLIC/VIEWER', '/TRACK']);
  assert.ok(warnings.includes('[demi-api] centre submit failed op=remove-staff-work status=503'));
});

for (const [reason, env] of [
  ['submit-off', { DEMI_CENTRE_SUBMIT_API_URL: '' }],
  ['submit-url-not-https', { DEMI_CENTRE_SUBMIT_API_URL: 'http://submit.example.test' }],
  ['submit-client-unset', { DEMI_CENTRE_KC_SUBMIT_CLIENT_ID: '' }]
]) {
  test(`with ${reason} the grant succeeds, sends nothing to Submit and logs the skip`, async (t) => {
    const { held, warnings, submitCalls: calls } = setup(t, { env });

    const res = await grant(DST_ADMIN, STAFF, { appName: 'epic_submit', groupName: 'STAFF' });

    assert.strictEqual(res.statusCode, 204);
    assert.ok(held(STAFF).includes('/SUBMIT/STAFF'));
    assert.strictEqual(calls.length, 0);
    assert.ok(warnings.includes(`[demi-api] centre submit skipped reason=${reason} op=create-staff-user`));
  });
}

test('a grant with a pending request for that user approves it and mails the grant', async (t) => {
  const { store, sent, audits } = setup(t, { requests: [request('epic_track', STAFF, '2026-12-01T00:00:00.000Z')] });

  const res = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR', accessRequestId: `pending:epic_track:${STAFF}` });

  assert.strictEqual(res.statusCode, 204);
  assert.deepStrictEqual([...store.values()].map(row => [row.status, row.decidedBy]), [['APPROVED', TRACK_ADMIN]]);
  assert.deepStrictEqual(sent.map(m => [m.templateId, m.to, m.data.accessLevel]), [['centre-access-granted', 'staff@example.test', 'Editor']]);
  assert.strictEqual(audits.length, 1);
});

test('a grant naming another user\'s or another app\'s request changes nothing', async (t) => {
  const { store, writes } = setup(t, {
    requests: [request('epic_track', OTHER_STAFF, '2026-12-01T00:00:00.000Z'), request('epic_public', STAFF, '2026-12-01T00:00:00.000Z')]
  });

  const otherUser = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR', accessRequestId: `pending:epic_track:${OTHER_STAFF}` });
  const otherApp = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR', accessRequestId: `pending:epic_public:${STAFF}` });

  assert.strictEqual(otherUser.statusCode, 400);
  assert.strictEqual(otherApp.statusCode, 404);
  assert.deepStrictEqual(writes, []);
  assert.deepStrictEqual([...store.values()].map(row => row.status), ['PENDING', 'PENDING']);
});

test('a grant naming a decided request changes nothing', async (t) => {
  const decided = request('epic_track', STAFF, '2026-12-01T00:00:00.000Z', { id: 'r-1', status: 'REJECTED', decidedAt: '2026-12-02T00:00:00.000Z' });
  const { writes, sent } = setup(t, { requests: [decided] });

  const res = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR', accessRequestId: 'r-1' });

  assert.strictEqual(res.statusCode, 409);
  assert.deepStrictEqual(writes, []);
  assert.deepStrictEqual(sent, []);
});

test('reject decides a pending request, writes one audit row and mails the requester', async (t) => {
  // A username renamed since the request: the row takes Keycloak's.
  const { store, audits, sent } = setup(t, { requests: [request('epic_track', STAFF, '2026-12-01T00:00:00.000Z', { username: 'old@idir' })] });

  const res = await reject(TRACK_ADMIN, `pending:epic_track:${STAFF}`);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.status, 'REJECTED');
  assert.strictEqual(res.body.decidedBy, TRACK_ADMIN);
  assert.deepStrictEqual([...store.values()].map(row => row.status), ['REJECTED']);
  assert.deepStrictEqual(audits.map(event => event.action), ['centre.access-request.reject']);
  const { actorName, userId, targetName, targetEmail, username } = audits[0].detail;
  assert.deepStrictEqual({ actorName, userId, targetName, targetEmail, username },
    { actorName: 'Pat Lee', userId: STAFF, targetName: 'Sam Staff', targetEmail: 'staff@example.test', username: 'b1guid@idir' });
  assert.deepStrictEqual(sent.map(m => [m.templateId, m.to]), [['centre-access-denied', 'staff@example.test']]);
});

test('a reject whose requester lookup fails still rejects, and its row keeps the request\'s username', async (t) => {
  const { audits, sent } = setup(t, { requests: [request('epic_track', STAFF, '2026-12-01T00:00:00.000Z', { username: 'requested@idir' })] });
  const getUser = keycloakAdmin.getUser;
  t.mock.method(keycloakAdmin, 'getUser', async (id) => {
    if (id === STAFF) throw Object.assign(new Error('centre keycloak user failed status=0'), { status: 0 });
    return getUser(id);
  });

  const res = await reject(TRACK_ADMIN, `pending:epic_track:${STAFF}`);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(audits[0].detail.username, 'requested@idir');
  assert.strictEqual('targetName' in audits[0].detail, false);
  assert.deepStrictEqual(sent, []);
});

test('reject refuses a decided request', async (t) => {
  const decided = request('epic_track', STAFF, '2026-12-01T00:00:00.000Z', { id: 'r-1', status: 'APPROVED' });
  const { store, audits } = setup(t, { requests: [decided] });

  const res = await reject(TRACK_ADMIN, 'r-1');

  assert.strictEqual(res.statusCode, 409);
  assert.deepStrictEqual([...store.values()].map(row => row.status), ['APPROVED']);
  assert.deepStrictEqual(audits, []);
});

test('reject of another app\'s request answers as for a missing one', async (t) => {
  const { store, audits } = setup(t, { requests: [request('epic_track', OTHER_STAFF, '2026-12-02T00:00:00.000Z')] });

  const otherApp = await reject(PUBLIC_ADMIN, `pending:epic_track:${OTHER_STAFF}`);
  const missing = await reject(PUBLIC_ADMIN, 'pending:epic_public:nobody');

  assert.strictEqual(otherApp.statusCode, 404);
  assert.deepStrictEqual(otherApp.body, missing.body);
  assert.deepStrictEqual([...store.values()].map(row => row.status), ['PENDING']);
  assert.deepStrictEqual(audits, []);
});

test('reject by a caller who administers no app is refused before the request is read', async (t) => {
  const { targetReads } = setup(t, { requests: [request('epic_track', OTHER_STAFF, '2026-12-02T00:00:00.000Z')] });

  const res = await reject(STAFF, `pending:epic_track:${OTHER_STAFF}`);

  assert.strictEqual(res.statusCode, 403);
  assert.deepStrictEqual(targetReads.filter(read => read.startsWith('request')), []);
});

test('the request list holds only the apps the caller administers, all of them for the DST admin', async (t) => {
  setup(t, {
    requests: [
      request('epic_track', STAFF, '2026-12-01T00:00:00.000Z'),
      request('epic_public', STAFF, '2026-12-03T00:00:00.000Z'),
      request('epic_compliance', OTHER_STAFF, '2026-12-02T00:00:00.000Z')
    ]
  });

  const trackAdmin = await list(TRACK_ADMIN);
  const dstAdmin = await list(DST_ADMIN);
  const staff = await list(STAFF);

  assert.deepStrictEqual(trackAdmin.body.map(row => row.appName), ['epic_track']);
  assert.deepStrictEqual(dstAdmin.body.map(row => row.appName), ['epic_public', 'epic_compliance', 'epic_track']);
  assert.deepStrictEqual(Object.keys(trackAdmin.body[0]).sort(), ['appName', 'createdAt', 'id', 'status', 'userId', 'username']);
  assert.strictEqual(staff.statusCode, 403);
});

test('the request list passes the status and userId filters on, for an app admin and for the DST admin', async (t) => {
  setup(t, {
    requests: [
      request('epic_track', STAFF, '2026-12-01T00:00:00.000Z'),
      request('epic_track', STAFF, '2026-11-01T00:00:00.000Z', { id: 'r-1', status: 'APPROVED' }),
      request('epic_track', OTHER_STAFF, '2026-12-02T00:00:00.000Z')
    ]
  });
  const filters = { status: 'PENDING', userId: STAFF };

  const trackAdmin = await list(TRACK_ADMIN, filters);
  const dstAdmin = await list(DST_ADMIN, filters);

  assert.deepStrictEqual(trackAdmin.body.map(row => row.id), [`pending:epic_track:${STAFF}`]);
  assert.deepStrictEqual(dstAdmin.body.map(row => row.id), [`pending:epic_track:${STAFF}`]);
});

test('a grant body with a field it does not take answers 400 and changes nothing', async (t) => {
  const { writes, store } = setup(t, { requests: [request('epic_track', STAFF, '2026-12-01T00:00:00.000Z')] });

  const res = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR', accessRequestID: `pending:epic_track:${STAFF}` });

  assert.strictEqual(res.statusCode, 400);
  assert.deepStrictEqual(writes, []);
  assert.deepStrictEqual([...store.values()].map(row => row.status), ['PENDING']);
});

test('an access request id with a character Cosmos refuses in an id answers 400 before any read', async (t) => {
  const { writes, targetReads } = setup(t);

  const res = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR', accessRequestId: 'pending:epic_track/x#y' });

  assert.strictEqual(res.statusCode, 400);
  assert.deepStrictEqual([writes, targetReads], [[], []]);
});

test('an unnamed admin subgroup is not grantable', async (t) => {
  const { writes } = setup(t);

  const res = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'INSTANCE_ADMIN' });

  assert.strictEqual(res.statusCode, 403);
  assert.deepStrictEqual(writes, []);
});

test('only an IDIR user can be granted access', async (t) => {
  const { writes } = setup(t);

  const res = await grant(TRACK_ADMIN, SERVICE_ACCOUNT, { appName: 'epic_track', groupName: 'VIEWER' });

  assert.strictEqual(res.statusCode, 404);
  assert.deepStrictEqual(writes, []);
});

test('a listed local user, who has no IDIR name, can be granted access', async (t) => {
  const { held } = setup(t);
  const previous = config.centreLocalUsers;
  config.centreLocalUsers = [LOCAL_USER];
  t.after(() => { config.centreLocalUsers = previous; });

  const res = await grant(TRACK_ADMIN, LOCAL_USER, { appName: 'epic_track', groupName: 'VIEWER' });

  assert.strictEqual(res.statusCode, 204);
  assert.ok(held(LOCAL_USER).includes('/TRACK/VIEWER'));
});

test('granting the level the user already holds keeps it and removes nothing', async (t) => {
  const { held, writes } = setup(t);

  const res = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'VIEWER' });

  assert.strictEqual(res.statusCode, 204);
  assert.deepStrictEqual(held(STAFF), ['/PUBLIC/VIEWER', '/TRACK', '/TRACK/VIEWER']);
  assert.deepStrictEqual(writes.filter(write => write.startsWith('remove')), []);
});

test('an upper-case user id acts on the same user', async (t) => {
  const { held, audits } = setup(t);

  const res = await grant(TRACK_ADMIN, STAFF.toUpperCase(), { appName: 'epic_track', groupName: 'EDITOR' });

  assert.strictEqual(res.statusCode, 204);
  assert.ok(held(STAFF).includes('/TRACK/EDITOR'));
  assert.strictEqual(audits[0].targetId, STAFF);
});

test('a failed Keycloak write in a grant answers 502 and audits the failure', async (t) => {
  const { audits } = setup(t, { failOn: 'add' });

  const res = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR' });

  assert.strictEqual(res.statusCode, 502);
  assert.strictEqual(res.body.error, 'Keycloak could not complete the request.');
  assert.deepStrictEqual(audits.map(event => [event.action, event.outcome]), [['centre.access.grant', 'failure']]);
});

test('a grant for an app whose group the realm lacks answers 404 and writes nothing', async (t) => {
  const { writes } = setup(t);
  t.mock.method(keycloakAdmin, 'appGroup', async () => { throw Object.assign(new Error('missing'), { status: 404 }); });

  const res = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR' });

  assert.strictEqual(res.statusCode, 404);
  assert.deepStrictEqual(writes, []);
});

test('a failed Keycloak write puts the approved request back to pending, and the retry grants it', async (t) => {
  const { store, sent, audits, held, stopFailing } = setup(t, { failOn: 'add', requests: [request('epic_track', STAFF, '2026-12-01T00:00:00.000Z')] });
  const body = { appName: 'epic_track', groupName: 'EDITOR', accessRequestId: `pending:epic_track:${STAFF}` };

  const failed = await grant(TRACK_ADMIN, STAFF, body);

  assert.notStrictEqual(failed.statusCode, 204);
  assert.deepStrictEqual([...store.values()].map(row => [row.id, row.status]), [[`pending:epic_track:${STAFF}`, 'PENDING']]);
  assert.deepStrictEqual(audits[0].detail.removed, ['VIEWER']);
  assert.deepStrictEqual(sent, []);

  stopFailing();
  const retry = await grant(TRACK_ADMIN, STAFF, body);

  assert.strictEqual(retry.statusCode, 204);
  assert.deepStrictEqual([...store.values()].map(row => row.status), ['APPROVED']);
  assert.ok(held(STAFF).includes('/TRACK/EDITOR'));
});

test('a failed Keycloak write in a revoke answers 502 and audits the failure', async (t) => {
  const { audits } = setup(t, { failOn: 'remove' });

  const res = await revoke(TRACK_ADMIN, STAFF, 'epic_track');

  assert.strictEqual(res.statusCode, 502);
  assert.deepStrictEqual(audits.map(event => [event.action, event.outcome, event.detail.status, event.detail.reason, event.detail.actorName]),
    [['centre.access.revoke', 'failure', 500, 'keycloak-unavailable', 'Pat Lee']]);
});

test('a grant whose request was decided by someone else meanwhile changes nothing', async (t) => {
  const { writes, audits } = setup(t, { decideLoses: true, requests: [request('epic_track', STAFF, '2026-12-01T00:00:00.000Z')] });

  const res = await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR', accessRequestId: `pending:epic_track:${STAFF}` });

  assert.strictEqual(res.statusCode, 409);
  assert.deepStrictEqual(writes, []);
  assert.deepStrictEqual(audits, []);
});

test('a grant removes a subgroup a concurrent grant added during it', async (t) => {
  const afterWrite = (op, groupId, join) => { if (op === 'add' && groupId === G.trackEditor.id) join(G.trackViewer.id); };
  const { held } = setup(t, { staffGroups: [G.track], afterWrite });

  await grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR' });

  assert.deepStrictEqual(held(STAFF), ['/TRACK', '/TRACK/EDITOR']);
});

test('two concurrent grants that remove each other\'s level both answer 409 and audit a failure', async (t) => {
  const { held, audits } = setup(t, { staffGroups: [G.track] });

  const [editor, viewer] = await Promise.all([
    grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'EDITOR' }),
    grant(TRACK_ADMIN, STAFF, { appName: 'epic_track', groupName: 'VIEWER' })
  ]);

  assert.deepStrictEqual(held(STAFF), ['/TRACK']);
  assert.deepStrictEqual([editor.statusCode, viewer.statusCode], [409, 409]);
  assert.deepStrictEqual(audits.map(event => [event.outcome, event.detail.reason]), [['failure', 'conflict'], ['failure', 'conflict']]);
});

test('a revoke removes a subgroup a concurrent grant added during it', async (t) => {
  const afterWrite = (op, groupId, join) => { if (op === 'remove' && groupId === G.trackViewer.id) join(G.trackEditor.id); };
  const { held } = setup(t, { afterWrite });

  await revoke(TRACK_ADMIN, STAFF, 'epic_track');

  assert.deepStrictEqual(held(STAFF), ['/PUBLIC/VIEWER', '/TRACK']);
});

const ANOTHER_DST = { success: false, error: 'Another DST admin\'s access cannot be changed here.' };

test('a grant that would take another DST admin out of the DST admin group is refused before its request, Keycloak or mail', async (t) => {
  const { writes, store, sent, audits, warnings, submitCalls } = setup(t, {
    requests: [request('epic_centre', OTHER_DST_ADMIN, '2026-12-01T00:00:00.000Z')]
  });

  const res = await grant(DST_ADMIN, OTHER_DST_ADMIN,
    { appName: 'epic_centre', groupName: 'USER', accessRequestId: `pending:epic_centre:${OTHER_DST_ADMIN}` });

  assert.strictEqual(res.statusCode, 403);
  assert.deepStrictEqual(res.body, ANOTHER_DST);
  assert.deepStrictEqual(writes, []);
  assert.deepStrictEqual([...store.values()].map(row => row.status), ['PENDING']);
  assert.deepStrictEqual([sent, audits, submitCalls], [[], [], []]);
  assert.ok(warnings.includes(`[demi-api] centre grant refused sub=${DST_ADMIN} reason=target-dst-admin`));
});

test('a revoke of another DST admin\'s EPIC.centre access is refused before any Keycloak write', async (t) => {
  const { writes, audits, warnings, held } = setup(t);

  const res = await revoke(DST_ADMIN, OTHER_DST_ADMIN, 'epic_centre');

  assert.strictEqual(res.statusCode, 403);
  assert.deepStrictEqual(res.body, ANOTHER_DST);
  assert.deepStrictEqual([writes, audits], [[], []]);
  assert.ok(held(OTHER_DST_ADMIN).includes('/CENTRE/SUPER_USER'));
  assert.ok(warnings.includes(`[demi-api] centre revoke refused sub=${DST_ADMIN} reason=target-dst-admin`));
});

test('a DST admin cannot revoke their own EPIC.centre access', async (t) => {
  const { writes, audits, warnings, held } = setup(t);

  const res = await revoke(DST_ADMIN.toUpperCase(), DST_ADMIN.toUpperCase(), 'epic_centre');

  assert.strictEqual(res.statusCode, 403);
  assert.deepStrictEqual(res.body, { success: false, error: 'You cannot revoke your own EPIC.centre access.' });
  assert.deepStrictEqual([writes, audits], [[], []]);
  assert.deepStrictEqual(held(DST_ADMIN), ['/CENTRE/SUPER_USER']);
  assert.ok(warnings.includes(`[demi-api] centre revoke refused sub=${DST_ADMIN} reason=self-revoke-centre`));
});

test('a DST admin may grant themselves access, their own DST admin level included', async (t) => {
  const { held } = setup(t);

  const track = await grant(DST_ADMIN, DST_ADMIN, { appName: 'epic_track', groupName: 'VIEWER' });
  const centreLevel = await grant(DST_ADMIN, DST_ADMIN, { appName: 'epic_centre', groupName: 'SUPER_USER' });

  assert.deepStrictEqual([track.statusCode, centreLevel.statusCode], [204, 204]);
  assert.deepStrictEqual(held(DST_ADMIN), ['/CENTRE/SUPER_USER', '/TRACK/VIEWER']);
});

// The grant route removes the app's other subgroups first, so this is the self-revoke revokeAccess refuses.
test('a DST admin cannot grant themselves a lower EPIC.centre level', async (t) => {
  const { writes, audits, warnings, held } = setup(t);

  const res = await grant(DST_ADMIN.toUpperCase(), DST_ADMIN.toUpperCase(), { appName: 'epic_centre', groupName: 'USER' });

  assert.strictEqual(res.statusCode, 403);
  assert.deepStrictEqual(res.body, { success: false, error: 'You cannot lower your own EPIC.centre access.' });
  assert.deepStrictEqual([writes, audits], [[], []]);
  assert.deepStrictEqual(held(DST_ADMIN), ['/CENTRE/SUPER_USER']);
  assert.ok(warnings.includes(`[demi-api] centre grant refused sub=${DST_ADMIN} reason=self-demote-centre`));
});

// Only a DST admin can lose DST admin this way; an app admin granting themselves a level is untouched.
test('an app admin may still grant themselves a lower level of their own app', async (t) => {
  const { held } = setup(t);

  const res = await grant(TRACK_ADMIN, TRACK_ADMIN, { appName: 'epic_track', groupName: 'VIEWER' });

  assert.strictEqual(res.statusCode, 204);
  assert.ok(held(TRACK_ADMIN).includes('/TRACK/VIEWER'));
});

test('a DST admin still changes another DST admin\'s access that keeps them DST admin', async (t) => {
  const { held } = setup(t);

  const statuses = [
    (await grant(DST_ADMIN, OTHER_DST_ADMIN, { appName: 'epic_track', groupName: 'EDITOR' })).statusCode,
    (await grant(DST_ADMIN, OTHER_DST_ADMIN, { appName: 'epic_centre', groupName: 'SUPER_USER' })).statusCode,
    (await revoke(DST_ADMIN, OTHER_DST_ADMIN, 'epic_track')).statusCode
  ];

  assert.deepStrictEqual(statuses, [204, 204, 204]);
  assert.deepStrictEqual(held(OTHER_DST_ADMIN), ['/CENTRE/SUPER_USER', '/TRACK']);
});

test('a grant leaves alone a DST admin group another admin gives the target during it, and logs that', async (t) => {
  const afterWrite = (op, groupId, join) => { if (op === 'add' && groupId === G.centreUser.id) join(G.dst.id); };
  const { held, warnings } = setup(t, { afterWrite });

  const res = await grant(DST_ADMIN, STAFF, { appName: 'epic_centre', groupName: 'USER' });

  assert.strictEqual(res.statusCode, 204);
  assert.ok(held(STAFF).includes('/CENTRE/SUPER_USER'));
  assert.ok(warnings.includes(`[demi-api] centre left the DST admin group sub=${DST_ADMIN} user=${STAFF}`));
});

test('a revoke leaves alone a DST admin group another admin gives the target during it', async (t) => {
  const afterWrite = (op, groupId, join) => { if (op === 'remove' && groupId === G.centreUser.id) join(G.dst.id); };
  const { held } = setup(t, { staffGroups: [G.centreUser], afterWrite });

  const res = await revoke(DST_ADMIN, STAFF, 'epic_centre');

  assert.strictEqual(res.statusCode, 204);
  assert.deepStrictEqual(held(STAFF), ['/CENTRE/SUPER_USER']);
});
