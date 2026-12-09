'use strict';

const test = require('node:test');
const assert = require('node:assert');

const model = require('../../src/centre/access-model');
const { USER_TYPES, OTHER_IDIR } = require('../../src/centre/user-types');

// The shape `users/{sub}/groups?briefRepresentation=false` returns.
const group = (path, attributes = {}) => ({
  id: `id-${path}`,
  name: path.split('/').pop(),
  path,
  attributes: Object.fromEntries(Object.entries(attributes).map(([k, v]) => [k, [v]]))
});
const DST_ADMIN = group('/CENTRE/SUPER_USER', { level: '9', display_name: 'Super user' });

test('a hidden subgroup with the highest level sets the access level', () => {
  const levels = model.appLevels([
    group('/TRACK/USER', { level: '1', display_name: 'User' }),
    group('/TRACK/HIDDEN_ADMIN', { level: '5', display_name: 'Hidden admin', hide_in_centre: 'true' })
  ]);
  assert.strictEqual(levels.epic_track.displayName, 'Hidden admin');
});

test('a group whose level is not whole digits never wins', () => {
  const levels = model.appLevels([
    group('/TRACK/ODD', { level: '9a', display_name: 'Odd' }),
    group('/TRACK/USER', { level: '1', display_name: 'User' })
  ]);
  assert.strictEqual(levels.epic_track.displayName, 'User');
});

test('a tie on level keeps the group listed first', () => {
  const levels = model.appLevels([
    group('/TRACK/NAMED', { level: '2', display_name: 'Named' }),
    group('/TRACK/UNNAMED', { level: '2' })
  ]);
  assert.strictEqual(levels.epic_track.displayName, 'Named');
});

test('an app\'s own group does not take the level or tile from a subgroup at the same level', () => {
  const levels = model.appLevels([
    group('/COMPLIANCE', { level: '0' }),
    group('/COMPLIANCE/VIEWER', { level: '0', display_name: 'Viewer' })
  ]);
  assert.strictEqual(levels.epic_compliance.groupPath, 'COMPLIANCE/VIEWER');
  assert.ok(model.tileApps(levels).some(app => app.name === 'epic_compliance'));
});

test('a level on an app\'s own group alone gives no level and no tile', () => {
  const levels = model.appLevels([group('/COMPLIANCE', { level: '3', display_name: 'Compliance' })]);
  assert.strictEqual(levels.epic_compliance, undefined);
  assert.ok(!model.tileApps(levels).some(app => app.name === 'epic_compliance'));
});

test('tiles are the apps with a named level plus the public apps', () => {
  const names = model.tileApps({ epic_track: { level: 1, displayName: 'User' }, epic_submit: { level: 2, displayName: null } })
    .map(app => app.name);
  assert.deepStrictEqual(names, ['document_search', 'epic_track', 'intranet']);
});

test('admin apps come from Keycloak paths, which start with a slash', () => {
  assert.deepStrictEqual(model.adminApps([group('/TRACK/INSTANCE_ADMIN')]), ['epic_track']);
});

test('the DST admin may not grant epic_compliance', () => {
  assert.strictEqual(model.canAdminApp([DST_ADMIN], 'epic_compliance', { grant: true }), false);
});

test('the DST admin may revoke epic_compliance', () => {
  assert.strictEqual(model.canAdminApp([DST_ADMIN], 'epic_compliance'), true);
});

test('an admin of one app is not admin of another', () => {
  assert.strictEqual(model.canAdminApp([group('/TRACK/INSTANCE_ADMIN')], 'epic_submit'), false);
});

test('grantable levels leave out hidden and unnamed subgroups and sort by level', () => {
  const appGroup = {
    subGroups: [
      group('/TRACK/MANAGER', { level: '3', display_name: 'Manager' }),
      group('/TRACK/SECRET', { level: '2', display_name: 'Secret', hide_in_centre: 'true' }),
      group('/TRACK/UNNAMED', { level: '2' }),
      group('/TRACK/USER', { level: '1', display_name: 'User' })
    ]
  };
  assert.deepStrictEqual(model.grantableLevels(appGroup).map(level => level.groupName), ['USER', 'MANAGER']);
});

test('capabilities follow admin paths and epic-centre client roles', () => {
  const caps = model.capabilities([group('/TRACK/INSTANCE_ADMIN')], ['view_ssl_info', 'ai_search_user']);
  assert.deepStrictEqual(caps, ['access-admin', 'ai-search', 'ssl-view']);
});

const token = (resourceAccess, extra = {}) => ({ sub: 'f3a1', resource_access: resourceAccess, ...extra });

test('client roles come only from the epic-centre entry of resource_access', () => {
  const claims = token({ 'epic-centre': { roles: ['view_ssl_info', 7, null] }, 'epictrack-web': { roles: ['edit_app_url'] } },
    { realm_access: { roles: ['ai_search_user'] } });
  assert.deepStrictEqual(model.centreClientRoles(claims), ['view_ssl_info']);
  assert.deepStrictEqual(model.capabilities([], model.centreClientRoles(claims)), ['ssl-view']);
});

test('a service token gets no client roles', () => {
  const access = { 'epic-centre': { roles: ['edit_app_url'] } };
  assert.deepStrictEqual(model.centreClientRoles(token(access, { client_id: 'demi-centre-read' })), []);
  assert.deepStrictEqual(model.centreClientRoles(token(access, { clientId: 'demi-centre-read' })), []);
});

test('a missing or malformed claim gives no client roles', () => {
  const malformed = [undefined, null, 'edit_app_url', { 'epic-centre': null }, { 'epic-centre': 'edit_app_url' },
    { 'epic-centre': { roles: 'edit_app_url' } }, { 'epic-centre': { roles: { 0: 'edit_app_url' } } }];
  for (const access of malformed) assert.deepStrictEqual(model.centreClientRoles(token(access)), [], JSON.stringify(access));
});

test('edit_app_url alone gives both SSL capabilities', () => {
  assert.deepStrictEqual(model.capabilities([], ['edit_app_url']), ['ssl-view', 'ssl-edit']);
});

const TYPES = [
  { id: 'first', groups: ['/USER_TYPE/FIRST'] },
  { id: 'second', groups: ['USER_TYPE/SECOND'] },
  { id: 'third', groups: ['USER_TYPE/THIRD'] }
];

test('a caller in two user type groups holds both types, in table order', () => {
  const groups = [group('/USER_TYPE/SECOND'), group('/USER_TYPE/FIRST')];
  assert.deepStrictEqual(model.userTypes(groups, TYPES), ['first', 'second']);
});

test('a caller in no user type group is other-idir', () => {
  assert.deepStrictEqual(model.userTypes([group('/TRACK/USER'), group('/USER_TYPE')], TYPES), [OTHER_IDIR]);
  assert.deepStrictEqual(model.userTypes([group('/USER_TYPE/FIRST')]), [OTHER_IDIR]);
});

test('user type group paths avoid EPIC.auth app names and reserved names', () => {
  const forbidden = /centre|compliance|condition|submit|track|engage|public|search|map|epic|superuser|staff|admin/i;
  const badPaths = paths => paths.filter(path => forbidden.test(path));
  assert.deepStrictEqual(badPaths(['/USER_TYPE/EAO_STAFF', '/USER_TYPE/Track_Leads', '/USER_TYPE/CE']),
    ['/USER_TYPE/EAO_STAFF', '/USER_TYPE/Track_Leads']);
  assert.deepStrictEqual(badPaths(USER_TYPES.flatMap(type => type.groups)), []);
});
