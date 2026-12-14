'use strict';

// Own file because src/config.js reads ENVIRONMENT once at require time.
process.env.ENVIRONMENT = 'prod';
// src/config.js refuses to boot test or prod on an empty DEMI_ALLOWED_CLIENTS.
process.env.DEMI_ALLOWED_CLIENTS = 'eagle-admin-console';
process.env.MAP_STORAGE_ACCOUNT = 'examplemapstore';

const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('../../src/config');
const PHASE2_ROUTES = require('../helpers/map-phase2-routes');
const { withServer } = require('../helpers/with-server');

test('config picked up the prod environment', () => {
  assert.equal(config.environmentName, 'prod');
});

// A 401 instead of the router's 404 shows the route is registered and authMiddleware runs. Exact guard lists are
// pinned in map-routes.test.js on the same declarations.
for (const [method, , url] of PHASE2_ROUTES) {
  test(`in prod with MAP_STORAGE_ACCOUNT ${method.toUpperCase()} ${url} with no credential answers 401`, async () => {
    await withServer(async (call) => {
      const res = await call(url, { method: method.toUpperCase(), headers: { 'content-type': 'application/json' }, body: ['get', 'delete'].includes(method) ? undefined : '{}' });
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { error: 'Unauthorized. Valid X-Api-Key or Bearer token required.' });
    });
  });
}
