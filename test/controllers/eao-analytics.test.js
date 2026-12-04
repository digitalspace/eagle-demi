'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const cosmos = require('../../src/db/cosmos-nosql');
const { logger } = require('../../src/utils/logger');
const { mockRes } = require('../helpers/mock-res');
const { recordLogin } = require('../../src/controllers/eao-analytics');

const CALLER = { preferred_username: 'ABC123@idir', sub: 'f3a1', azp: 'epic-submit' };

test('POST /eao-analytics', async (t) => {
  let written;
  let warnings;
  t.beforeEach(() => {
    written = [];
    warnings = [];
    t.mock.method(cosmos, 'upsert', async (container, item) => { written.push({ container, item }); return item; });
    t.mock.method(logger, 'warn', (line) => { warnings.push(line); });
  });
  t.afterEach(() => t.mock.restoreAll());

  const post = async (body) => {
    const res = mockRes();
    await recordLogin({ user: CALLER, body }, res);
    return res;
  };

  await t.test('the caller\'s preferred_username is accepted and the row is keyed on sub', async () => {
    const debug = [];
    t.mock.method(logger, 'debug', (line) => { debug.push(line); });

    const res = await post({ user_auth_guid: 'ABC123@idir', app_name: 'epic_track' });
    assert.strictEqual(res.statusCode, 201);
    assert.strictEqual(written.length, 1);
    assert.strictEqual(written[0].container, 'appLogins');
    const { lastLoginTime, ...row } = written[0].item;
    assert.deepStrictEqual(row, { id: 'epic_track', userId: 'f3a1', appName: 'epic_track' });
    assert.ok(!Number.isNaN(Date.parse(lastLoginTime)));
    assert.deepStrictEqual(debug, ['[demi-api] centre login recorded f3a1 app=epic_track']);
  });

  await t.test('a token with sub and no preferred_username is recorded under its sub', async () => {
    const res = mockRes();
    await recordLogin({ user: { sub: 'f3a1', azp: 'epic-submit' }, body: { user_auth_guid: 'f3a1', app_name: 'epic_track' } }, res);
    assert.strictEqual(res.statusCode, 201);
    assert.deepStrictEqual(written.map(w => w.item.userId), ['f3a1']);
  });

  await t.test('another user in the body is refused and nothing is written', async () => {
    const res = await post({ user_auth_guid: 'someone-else@idir', app_name: 'epic_track' });
    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(written.length, 0);
    assert.match(warnings[0], /refused sub=f3a1 reason=user-mismatch$/);
  });

  await t.test('an unknown app is a 400 and nothing is written', async () => {
    const res = await post({ user_auth_guid: 'ABC123@idir', app_name: 'nope' });
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(written.length, 0);
    assert.match(warnings[0], /reason=unknown-app/);
  });
});
