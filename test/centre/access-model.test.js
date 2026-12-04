'use strict';

const test = require('node:test');
const assert = require('node:assert');

const model = require('../../src/centre/access-model');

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

test('a grant into a hidden subgroup is refused', () => {
  const appGroup = { subGroups: [group('/TRACK/SECRET', { level: '2', hide_in_centre: 'true' })] };
  assert.strictEqual(model.isGrantableGroup(appGroup, 'SECRET'), false);
});

test('capabilities follow admin paths and epic-centre client roles', () => {
  const caps = model.capabilities([group('/TRACK/INSTANCE_ADMIN')], ['view_ssl_info', 'ai_search_user']);
  assert.deepStrictEqual(caps, ['access-admin', 'ai-search', 'ssl-view']);
});

test('edit_app_url alone gives both SSL capabilities', () => {
  assert.deepStrictEqual(model.capabilities([], ['edit_app_url']), ['ssl-view', 'ssl-edit']);
});
