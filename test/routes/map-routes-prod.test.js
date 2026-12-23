'use strict';

// Own file because src/config.js reads ENVIRONMENT once at require time.
process.env.ENVIRONMENT = 'prod';
// src/config.js refuses to boot test or prod on an empty DEMI_ALLOWED_CLIENTS.
process.env.DEMI_ALLOWED_CLIENTS = 'eagle-admin-console';
// The map store setting also opens these routes; prod without it must keep them off.
delete process.env.MAP_STORAGE_ACCOUNT;

const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('../../src/config');
const PHASE2_ROUTES = require('../helpers/map-phase2-routes');
const { routeChains } = require('../helpers/router-source');
const { withServer } = require('../helpers/with-server');

test('config picked up the prod environment', () => {
  assert.equal(config.environmentName, 'prod');
});

// Without this the 404s below would also pass for rows never declared at all.
test('every dev and test map route is declared in the route source', () => {
  const declared = routeChains().map(({ method, path }) => `${method} ${path}`);
  assert.deepEqual(PHASE2_ROUTES.map(([method, path]) => `${method} ${path}`).filter(key => !declared.includes(key)), []);
});

for (const [method, , url] of PHASE2_ROUTES) {
  test(`in prod without MAP_STORAGE_ACCOUNT ${method.toUpperCase()} ${url} answers the router's 404`, async () => {
    await withServer(async (call) => {
      const res = await call(url, { method: method.toUpperCase(), headers: { 'content-type': 'application/json' }, body: ['get', 'delete'].includes(method) ? undefined : '{}' });
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: 'Endpoint not found.' });
    });
  });
}
