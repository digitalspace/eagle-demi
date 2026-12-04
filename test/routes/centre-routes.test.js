'use strict';

process.env.NODE_ENV = 'test';
delete process.env.DEMI_CENTRE_ENABLED;

const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('../../src/config');
const authMiddleware = require('../../src/middleware/auth');
const { centreSession, centreIngest } = require('../../src/middleware/centre-auth');
const centre = require('../../src/controllers/centre');
const eaoAnalytics = require('../../src/controllers/eao-analytics');
const { withServer } = require('../helpers/with-server');

const ROUTES_PATH = require.resolve('../../src/http/routes');
const CENTRE_PATHS = ['/eao-analytics', '/centre/applications', '/centre/me'];

/** The route table as built with `enabled`; config is read once, when routes.js loads. */
function tableWith(enabled) {
  const saved = config.centreEnabled;
  config.centreEnabled = enabled;
  delete require.cache[ROUTES_PATH];
  try {
    return require(ROUTES_PATH);
  } finally {
    config.centreEnabled = saved;
    delete require.cache[ROUTES_PATH];
  }
}

test('with DEMI_CENTRE_ENABLED unset the centre routes are absent and answer 404', async () => {
  assert.deepEqual(tableWith(false).filter(r => CENTRE_PATHS.includes(r.path)), []);
  await withServer(async (call) => {
    const res = await call('/api/centre/applications');
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'Endpoint not found.' });
  });
});

test('when enabled each centre route carries its guard and handler', () => {
  const table = tableWith(true);
  const find = (method, path) => table.find(r => r.method === method && r.path === path);

  const ingest = find('post', '/eao-analytics');
  assert.deepEqual(ingest.guards, [centreIngest]);
  assert.equal(ingest.load(), eaoAnalytics.recordLogin);

  const list = find('get', '/eao-analytics');
  assert.equal(list.guards[0], authMiddleware);
  assert.deepEqual(list.guards[1].roles, ['sysadmin']);
  assert.equal(list.guards.length, 2);
  assert.equal(list.load(), eaoAnalytics.listLogins);

  assert.deepEqual(find('get', '/centre/applications').guards, [centreSession]);
  assert.equal(find('get', '/centre/applications').load(), centre.applications);
  assert.deepEqual(find('get', '/centre/me').guards, [centreSession]);
  assert.equal(find('get', '/centre/me').load(), centre.me);
});
