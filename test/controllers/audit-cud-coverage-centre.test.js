'use strict';

// The centre half of audit-cud-coverage.test.js, which imports no /centre/* controller: every
// privileged centre write records exactly one row when it lands, and exactly one when it is
// refused. The refusal half is the point — a 403 on one of these routes is the attempt worth
// reading back, and GET /centre/access-log reads the audit table only.
//
// Rows are collected through the real transport seam, not by mocking auditEvent, so a row that
// never reaches a stream fails here.

process.env.NODE_ENV = 'test';
// Both, before src/config is first required: the writer is inert without them (utils/audit.js), so
// without this the whole file would pass by recording nothing at all.
process.env.AUDIT_DCR_ENDPOINT = 'https://dcr-test.canadacentral-1.ingest.monitor.azure.com';
process.env.AUDIT_DCR_IMMUTABLE_ID = 'dcr-testimmutableid';

const test = require('node:test');
const assert = require('node:assert');

const audit = require('../../src/utils/audit');
const keycloakAdmin = require('../../src/centre/keycloak-admin');
const keycloakManage = require('../../src/centre/keycloak-manage');
const accessRequests = require('../../src/repositories/access-requests');
const inventory = require('../../src/repositories/service-inventory');
const submit = require('../../src/centre/submit');
const mail = require('../../src/centre/mail');
const { logger } = require('../../src/utils/logger');
const { mockRes } = require('../helpers/mock-res');
const { useEnv } = require('../helpers/sync-out-eagle');
const grants = require('../../src/controllers/centre-grants');
const users = require('../../src/controllers/centre-users');
const { createInventoryController } = require('../../src/controllers/centre-inventory');

const DST_ADMIN = '00000000-0000-4000-8000-0000000000a3';
const TRACK_ADMIN = '00000000-0000-4000-8000-0000000000a1';
const STAFF = '00000000-0000-4000-8000-0000000000b1';
const OTHER_DST = '00000000-0000-4000-8000-0000000000a4';

const group = (id, path, attributes = {}) => ({
  id,
  name: path.split('/').pop(),
  path: `/${path}`,
  attributes: Object.fromEntries(Object.entries(attributes).map(([k, v]) => [k, [v]]))
});

const G = {
  track: group('10000000-0000-4000-8000-000000000001', 'TRACK'),
  trackViewer: group('10000000-0000-4000-8000-000000000002', 'TRACK/VIEWER', { level: '1', display_name: 'Viewer' }),
  trackHidden: group('10000000-0000-4000-8000-000000000004', 'TRACK/SYSTEM', { level: '9', display_name: 'System', hide_in_centre: 'true' }),
  trackAdmin: group('10000000-0000-4000-8000-000000000005', 'TRACK/INSTANCE_ADMIN'),
  dst: group('10000000-0000-4000-8000-00000000000a', 'CENTRE/SUPER_USER', { level: '9', display_name: 'DST admin' })
};
const APP_GROUPS = { TRACK: { id: G.track.id, subGroups: [G.trackViewer, G.trackHidden, G.trackAdmin] } };

const caller = sub => ({ sub, preferred_username: 'First', azp: 'eagle-admin-console' });
const BEARER = { authorization: 'Bearer caller-token' };

let rows = [];
const collect = async (stream, batch) => { rows.push(...batch); };

/** Run one request and return the audit rows it produced. */
async function rowsFrom(run) {
  audit._setTransport(collect);
  rows = [];
  const res = mockRes();
  await run(res);
  await audit.flush();
  return { res, rows };
}

/** Keycloak and the repositories as in-memory state, enough for one write per test. */
function setup(t) {
  useEnv(t, {
    DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read',
    DEMI_CENTRE_KC_MANAGE_CLIENT_ID: 'demi-centre-manage'
  });
  const members = new Map([
    [DST_ADMIN, [G.dst]],
    [OTHER_DST, [G.dst]],
    [TRACK_ADMIN, [G.track, G.trackAdmin]],
    [STAFF, [G.track, G.trackViewer]]
  ]);
  const people = {
    [STAFF]: { id: STAFF, username: 'b1guid@idir', firstName: 'Sam', lastName: 'Staff', email: 'staff@example.test', enabled: true },
    [OTHER_DST]: { id: OTHER_DST, username: 'a4guid@idir', email: 'dst2@example.test', enabled: true }
  };
  t.mock.method(keycloakAdmin, 'userGroups', async sub => members.get(sub) || []);
  t.mock.method(keycloakAdmin, 'appGroup', async name => APP_GROUPS[name]);
  t.mock.method(keycloakAdmin, 'getUser', async id => people[id] || null);
  t.mock.method(keycloakAdmin, 'clientToken', async kind => `${kind}-token`);
  t.mock.method(keycloakAdmin, 'forgetGroupMembers', () => {});
  t.mock.method(keycloakManage, 'addUserToGroup', async (userId, groupId) => {
    members.set(userId, [...members.get(userId), G.trackViewer].filter(held => held.id !== groupId || true));
  });
  t.mock.method(keycloakManage, 'removeUserFromGroup', async (userId, groupId) => {
    members.set(userId, members.get(userId).filter(held => held.id !== groupId));
  });
  t.mock.method(keycloakManage, 'setUserEnabled', async () => null);
  t.mock.method(submit, 'createStaffUser', async () => null);
  t.mock.method(submit, 'removeStaffWork', async () => null);
  t.mock.method(mail, 'sendMail', async () => 'sent');
  t.mock.method(logger, 'warn', () => {});
  t.mock.method(logger, 'error', () => {});
  t.mock.method(logger, 'info', () => {});
  return { members };
}

/** The single row `written` holds, asserted down to action, outcome and target. */
function onlyRow(written, { action, outcome = 'success', targetType, targetId, actorId }) {
  assert.strictEqual(written.length, 1, `expected exactly one audit row, got ${written.length}`);
  const [row] = written;
  assert.strictEqual(row.Action, action);
  assert.strictEqual(row.Outcome, outcome);
  assert.strictEqual(row.TargetType, targetType);
  assert.strictEqual(row.TargetId, targetId);
  assert.strictEqual(row.ActorId, actorId);
  assert.strictEqual(row.SourceApp, 'eagle-demi');
  return row;
}

test('every privileged centre write is audited, refusals included', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test('a grant writes one centre.access.grant', async (tt) => {
    setup(tt);
    const { res, rows: written } = await rowsFrom(r => grants.grantAccess(
      { user: caller(DST_ADMIN), headers: BEARER, params: { userId: STAFF }, body: { appName: 'epic_track', groupName: 'VIEWER' } }, r));
    assert.strictEqual(res.statusCode, 204);
    const row = onlyRow(written, { action: 'centre.access.grant', targetType: 'user', targetId: STAFF, actorId: DST_ADMIN });
    assert.strictEqual(row.Detail.appName, 'epic_track');
  });

  await t.test('a refused grant writes one centre.access.grant marked refused', async (tt) => {
    setup(tt);
    // A TRACK admin has no say over epic_public: refusal case "other-app".
    const { res, rows: written } = await rowsFrom(r => grants.grantAccess(
      { user: caller(TRACK_ADMIN), headers: BEARER, params: { userId: STAFF }, body: { appName: 'epic_public', groupName: 'VIEWER' } }, r));
    assert.strictEqual(res.statusCode, 403);
    const row = onlyRow(written, { action: 'centre.access.grant', outcome: 'refused', targetType: 'user', targetId: STAFF, actorId: TRACK_ADMIN });
    assert.strictEqual(row.Detail.reason, 'other-app');
    // The app scope is what centre-access-log filters a non-DST admin's rows on.
    assert.strictEqual(row.Detail.appName, 'epic_public');
  });

  await t.test('a grant of a hidden subgroup writes one refused row naming the reason', async (tt) => {
    setup(tt);
    const { res, rows: written } = await rowsFrom(r => grants.grantAccess(
      { user: caller(DST_ADMIN), headers: BEARER, params: { userId: STAFF }, body: { appName: 'epic_track', groupName: 'SYSTEM' } }, r));
    assert.strictEqual(res.statusCode, 403);
    const row = onlyRow(written, { action: 'centre.access.grant', outcome: 'refused', targetType: 'user', targetId: STAFF, actorId: DST_ADMIN });
    assert.strictEqual(row.Detail.reason, 'hidden-group');
  });

  await t.test('a revoke writes one centre.access.revoke', async (tt) => {
    setup(tt);
    const { res, rows: written } = await rowsFrom(r => grants.revokeAccess(
      { user: caller(DST_ADMIN), headers: BEARER, params: { userId: STAFF, appName: 'epic_track' } }, r));
    assert.strictEqual(res.statusCode, 204);
    onlyRow(written, { action: 'centre.access.revoke', targetType: 'user', targetId: STAFF, actorId: DST_ADMIN });
  });

  await t.test('a revoke that would demote another DST admin writes one refused row', async (tt) => {
    setup(tt);
    const { res, rows: written } = await rowsFrom(r => grants.revokeAccess(
      { user: caller(DST_ADMIN), headers: BEARER, params: { userId: OTHER_DST, appName: 'epic_centre' } }, r));
    assert.strictEqual(res.statusCode, 403);
    const row = onlyRow(written, { action: 'centre.access.revoke', outcome: 'refused', targetType: 'user', targetId: OTHER_DST, actorId: DST_ADMIN });
    assert.strictEqual(row.Detail.reason, 'target-dst-admin');
  });

  await t.test('a reject writes one centre.access-request.reject', async (tt) => {
    setup(tt);
    const pending = { id: `pending:epic_track:${STAFF}`, appName: 'epic_track', userId: STAFF, username: 'b1guid@idir', status: 'PENDING', createdAt: '2026-12-04T00:00:00.000Z' };
    tt.mock.method(accessRequests, 'findById', async () => pending);
    tt.mock.method(accessRequests, 'decide', async (row, { status, decidedBy }) => ({ ...row, id: 'decided-1', status, decidedAt: '2026-12-05T00:00:00.000Z', decidedBy }));
    const { res, rows: written } = await rowsFrom(r => grants.rejectAccessRequest(
      { user: caller(DST_ADMIN), headers: BEARER, params: { id: pending.id } }, r));
    assert.strictEqual(res.statusCode, 200);
    onlyRow(written, { action: 'centre.access-request.reject', targetType: 'accessRequest', targetId: pending.id, actorId: DST_ADMIN });
  });

  await t.test('probing another app\'s access request answers 404 and still writes a refused row', async (tt) => {
    setup(tt);
    // The 404 is deliberate — it is what the caller is told, not what the trail records.
    tt.mock.method(accessRequests, 'findById', async () => (
      { id: 'pending:epic_public:x', appName: 'epic_public', userId: STAFF, username: 'b1guid@idir', status: 'PENDING', createdAt: '2026-12-04T00:00:00.000Z' }));
    const { res, rows: written } = await rowsFrom(r => grants.rejectAccessRequest(
      { user: caller(TRACK_ADMIN), headers: BEARER, params: { id: 'pending:epic_public:x' } }, r));
    assert.strictEqual(res.statusCode, 404);
    const row = onlyRow(written, { action: 'centre.access-request.reject', outcome: 'refused', targetType: 'accessRequest', targetId: 'pending:epic_public:x', actorId: TRACK_ADMIN });
    assert.strictEqual(row.Detail.reason, 'other-app');
  });

  await t.test('a disable writes one centre.user.disable', async (tt) => {
    setup(tt);
    const { res, rows: written } = await rowsFrom(r => users.setUserEnabled(
      { user: caller(DST_ADMIN), headers: BEARER, params: { userId: STAFF }, body: { enabled: false } }, r));
    assert.strictEqual(res.statusCode, 204);
    onlyRow(written, { action: 'centre.user.disable', targetType: 'user', targetId: STAFF, actorId: DST_ADMIN });
  });

  await t.test('a refused disable of another DST admin writes one refused row', async (tt) => {
    setup(tt);
    const { res, rows: written } = await rowsFrom(r => users.setUserEnabled(
      { user: caller(DST_ADMIN), headers: BEARER, params: { userId: OTHER_DST }, body: { enabled: false } }, r));
    assert.strictEqual(res.statusCode, 403);
    const row = onlyRow(written, { action: 'centre.user.disable', outcome: 'refused', targetType: 'user', targetId: OTHER_DST, actorId: DST_ADMIN });
    assert.strictEqual(row.Detail.reason, 'target-dst-admin');
  });

  await t.test('a non-DST admin refused the account route writes one refused row', async (tt) => {
    setup(tt);
    const { res, rows: written } = await rowsFrom(r => users.setUserEnabled(
      { user: caller(TRACK_ADMIN), headers: BEARER, params: { userId: STAFF }, body: { enabled: true } }, r));
    assert.strictEqual(res.statusCode, 403);
    const row = onlyRow(written, { action: 'centre.user.enable', outcome: 'refused', targetType: 'user', targetId: STAFF, actorId: TRACK_ADMIN });
    assert.strictEqual(row.Detail.reason, 'not-admin');
  });
});

test('every service-inventory write is audited, refusals included', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  t.after(() => audit._resetTransport());

  const EDITOR = { sub: STAFF, preferred_username: 'b1guid@idir', resource_access: { 'epic-centre': { roles: ['edit_app_url'] } } };
  const VIEWER = { sub: STAFF, preferred_username: 'b1guid@idir', resource_access: { 'epic-centre': { roles: ['view_ssl_info'] } } };
  const controller = createInventoryController({ readCert: async () => ({ expiresAt: '2027-01-01T00:00:00.000Z' }) });

  await t.test('a URL create writes one centre.url.create', async (tt) => {
    tt.mock.method(inventory, 'activeUrlsForApp', async () => []);
    tt.mock.method(inventory, 'createUrl', async row => ({ id: 'url-1', ...row, isActive: true }));
    const { res, rows: written } = await rowsFrom(r => controller.createUrl(
      { user: EDITOR, headers: BEARER, params: {}, body: { appName: 'EPIC.track', environment: 'test', url: 'https://track.example.test/' } }, r));
    assert.strictEqual(res.statusCode, 201);
    onlyRow(written, { action: 'centre.url.create', targetType: 'applicationUrl', targetId: 'url-1', actorId: STAFF });
  });

  await t.test('a URL create without edit_app_url writes one refused row', async () => {
    const { res, rows: written } = await rowsFrom(r => controller.createUrl(
      { user: VIEWER, headers: BEARER, params: {}, body: { appName: 'EPIC.track', environment: 'test', url: 'https://track.example.test/' } }, r));
    assert.strictEqual(res.statusCode, 403);
    const row = onlyRow(written, { action: 'centre.url.create', outcome: 'refused', targetType: 'applicationUrl', targetId: '', actorId: STAFF });
    assert.strictEqual(row.Detail.reason, 'role');
  });

  await t.test('a URL delete without edit_app_url writes one refused row naming the row asked for', async () => {
    const { res, rows: written } = await rowsFrom(r => controller.deleteUrl(
      { user: VIEWER, headers: BEARER, params: { id: 'url-7' } }, r));
    assert.strictEqual(res.statusCode, 403);
    onlyRow(written, { action: 'centre.url.delete', outcome: 'refused', targetType: 'applicationUrl', targetId: 'url-7', actorId: STAFF });
  });

  await t.test('a renewal update without edit_app_url writes one refused row', async () => {
    const { res, rows: written } = await rowsFrom(r => controller.updateRenewal(
      { user: VIEWER, headers: BEARER, params: { id: 'cert-3' }, body: { renewalStatus: 'ORDERED' } }, r));
    assert.strictEqual(res.statusCode, 403);
    onlyRow(written, { action: 'centre.cert.renewal', outcome: 'refused', targetType: 'sslCertificate', targetId: 'cert-3', actorId: STAFF });
  });

  await t.test('a certificate check without edit_app_url writes one refused row', async () => {
    const { res, rows: written } = await rowsFrom(r => controller.checkCertificate(
      { user: VIEWER, headers: BEARER, params: { id: 'cert-3' } }, r));
    assert.strictEqual(res.statusCode, 403);
    onlyRow(written, { action: 'centre.cert.check', outcome: 'refused', targetType: 'sslCertificate', targetId: 'cert-3', actorId: STAFF });
  });

  await t.test('a read refused for want of a role writes no row', async () => {
    // Reads are finding 17, deliberately out of this change: the log line is still the only trace.
    const noRoles = { sub: STAFF, preferred_username: 'b1guid@idir', resource_access: { 'epic-centre': { roles: [] } } };
    const { res, rows: written } = await rowsFrom(r => controller.listUrls({ user: noRoles, headers: BEARER, params: {} }, r));
    assert.strictEqual(res.statusCode, 403);
    assert.deepStrictEqual(written, []);
  });
});
