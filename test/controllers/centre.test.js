'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const cosmos = require('../../src/db/cosmos-nosql');
const { mockRes } = require('../helpers/mock-res');
const { applications, me } = require('../../src/controllers/centre');

// Answers like the container: only rows whose userId equals the query's @user.
const ROWS = [
  { id: 'epic_track', userId: 'abc123@idir', appName: 'epic_track', lastLoginTime: '2026-12-01T10:00:00.000Z' },
  { id: 'eagle_centre', userId: 'abc123@idir', appName: 'eagle_centre', lastLoginTime: '2026-12-02T10:00:00.000Z' },
  { id: 'epic_engage', userId: 'other@idir', appName: 'epic_engage', lastLoginTime: '2026-12-03T10:00:00.000Z' }
];

test('GET /centre/applications lists active apps with the caller\'s own last login', async (t) => {
  t.mock.method(cosmos, 'query', async (container, spec) => {
    const user = (spec.parameters.find(p => p.name === '@user') || {}).value;
    return { items: ROWS.filter(row => user === undefined || row.userId === user) };
  });
  const res = mockRes();
  await applications({ user: { preferred_username: 'ABC123@idir', sub: 'f3a1' } }, res);

  assert.strictEqual(res.statusCode, 200);
  const byName = Object.fromEntries(res.body.map(app => [app.name, app]));
  assert.ok(!('eagle_centre' in byName), 'an inactive app is not listed');
  assert.strictEqual(byName.epic_track.lastAccessed, '2026-12-01T10:00:00.000Z');
  assert.strictEqual(byName.epic_engage.lastAccessed, null, 'another user\'s row is not the caller\'s');
  assert.strictEqual(byName.epic_track.access, 'unknown');
});

test('GET /centre/me derives capabilities from realm roles only', () => {
  const call = (roles) => {
    const res = mockRes();
    me({ user: { preferred_username: 'ABC123@idir', name: 'A B', email: 'a@b.ca', realm_access: { roles } } }, res);
    return res.body;
  };
  assert.deepStrictEqual(call([]), { username: 'abc123@idir', name: 'A B', email: 'a@b.ca', capabilities: [] });
  assert.deepStrictEqual(call(['staff']).capabilities, ['ops']);
  assert.deepStrictEqual(call(['demi-admin']).capabilities, ['ops']);
  assert.deepStrictEqual(call(['sysadmin']).capabilities, ['ops', 'eagle-admin']);
});
