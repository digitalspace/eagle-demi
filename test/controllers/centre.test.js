'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/config');
const cosmos = require('../../src/db/cosmos-nosql');
const { mockRes } = require('../helpers/mock-res');
const { applications, me } = require('../../src/controllers/centre');
const { recordLogin } = require('../../src/controllers/eao-analytics');

// Two users the eagle-admin-console mapper gives the same preferred_username; only sub differs.
const A = { preferred_username: 'Automated', sub: 'f8fb05eb-293b-408d-a2eb-b73851cdfcc8', azp: 'eagle-admin-console' };
const B = { preferred_username: 'Automated', sub: 'b60d1a25-6386-4a5c-bb3c-263a81ff95aa', azp: 'eagle-admin-console' };

test('each user writes and reads only their own login rows; inactive apps are not listed', async (t) => {
  // A stand-in container: upsert keyed on (userId, id), query answers only the @user partition.
  const store = new Map();
  t.mock.method(cosmos, 'upsert', async (container, item) => { store.set(`${item.userId}/${item.id}`, item); return item; });
  t.mock.method(cosmos, 'query', async (container, spec) => {
    const user = (spec.parameters.find(p => p.name === '@user') || {}).value;
    return { items: [...store.values()].filter(row => user === undefined || row.userId === user) };
  });
  const post = (user, app) => recordLogin({ user, body: { user_auth_guid: 'Automated', app_name: app } }, mockRes());
  const list = async (user) => {
    const res = mockRes();
    await applications({ user }, res);
    assert.strictEqual(res.statusCode, 200);
    return Object.fromEntries(res.body.map(app => [app.name, app]));
  };

  await post(A, 'epic_track');
  await post(A, 'eagle_centre');
  await post(B, 'epic_engage');
  assert.strictEqual(store.size, 3, 'one row per user and app');

  const forA = await list(A);
  const forB = await list(B);
  assert.ok(!('eagle_centre' in forA), 'an inactive app is not listed');
  assert.ok(forA.epic_track.lastAccessed);
  assert.strictEqual(forA.epic_engage.lastAccessed, null, 'B\'s row is not A\'s');
  assert.ok(forB.epic_engage.lastAccessed);
  assert.strictEqual(forB.epic_track.lastAccessed, null, 'A\'s row is not B\'s');
  assert.strictEqual(forA.epic_track.access, 'unknown');
});

test('on test every listed app launches at an https URL', async (t) => {
  t.mock.method(cosmos, 'query', async () => ({ items: [] }));
  const previous = config.environmentName;
  config.environmentName = 'test';
  t.after(() => { config.environmentName = previous; });
  const res = mockRes();
  await applications({ user: A }, res);
  assert.ok(res.body.length > 0);
  for (const app of res.body) {
    assert.strictEqual(new URL(app.launchUrl).protocol, 'https:', app.name);
  }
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
