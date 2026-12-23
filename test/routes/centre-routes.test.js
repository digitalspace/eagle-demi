'use strict';

process.env.NODE_ENV = 'test';
delete process.env.DEMI_CENTRE_ENABLED;

const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('../../src/config');
const authMiddleware = require('../../src/middleware/auth');
const { centreSession, centreIngest } = require('../../src/middleware/centre-auth');
const centre = require('../../src/controllers/centre');
const launchpad = require('../../src/controllers/centre-launchpad');
const search = require('../../src/controllers/centre-search');
const requests = require('../../src/controllers/centre-requests');
const inventory = require('../../src/controllers/centre-inventory');
const users = require('../../src/controllers/centre-users');
const grants = require('../../src/controllers/centre-grants');
const accessLog = require('../../src/controllers/centre-access-log');
const eaoAnalytics = require('../../src/controllers/eao-analytics');
const { withServer } = require('../helpers/with-server');

const ROUTES_PATH = require.resolve('../../src/http/routes');
// [method, route path, a URL that path matches]
const CENTRE_ROUTES = [
  ['post', '/eao-analytics', '/api/eao-analytics'],
  ['get', '/eao-analytics', '/api/eao-analytics'],
  ['get', '/centre/applications', '/api/centre/applications'],
  ['get', '/centre/me', '/api/centre/me'],
  ['put', '/centre/launchpad/order', '/api/centre/launchpad/order'],
  ['put', '/centre/launchpad/bookmarks/:app', '/api/centre/launchpad/bookmarks/epic_track'],
  ['get', '/centre/search-view', '/api/centre/search-view'],
  ['put', '/centre/search-view/columns/:group', '/api/centre/search-view/columns/projects'],
  ['put', '/centre/search-view/default', '/api/centre/search-view/default'],
  ['get', '/centre/searches', '/api/centre/searches'],
  ['put', '/centre/searches', '/api/centre/searches'],
  ['put', '/centre/searches/:slug', '/api/centre/searches/my-search'],
  ['delete', '/centre/searches/:slug', '/api/centre/searches/my-search'],
  ['post', '/centre/exports', '/api/centre/exports'],
  ['get', '/centre/request-catalog', '/api/centre/request-catalog'],
  ['post', '/centre/applications/:app/access-requests', '/api/centre/applications/epic_track/access-requests'],
  ['get', '/centre/application-urls', '/api/centre/application-urls'],
  ['post', '/centre/application-urls', '/api/centre/application-urls'],
  ['put', '/centre/application-urls/:id', '/api/centre/application-urls/url%3A1'],
  ['delete', '/centre/application-urls/:id', '/api/centre/application-urls/url%3A1'],
  ['get', '/centre/ssl-certificates', '/api/centre/ssl-certificates'],
  ['patch', '/centre/ssl-certificates/:id', '/api/centre/ssl-certificates/cert%3Aexample.ca%3A443'],
  ['post', '/centre/ssl-certificates/:id/check', '/api/centre/ssl-certificates/cert%3Aexample.ca%3A443/check'],
  ['get', '/centre/users', '/api/centre/users'],
  ['get', '/centre/users/:userId', '/api/centre/users/00000000-0000-4000-8000-000000000001'],
  ['patch', '/centre/users/:userId', '/api/centre/users/00000000-0000-4000-8000-000000000001'],
  ['put', '/centre/users/:userId/access', '/api/centre/users/00000000-0000-4000-8000-000000000001/access'],
  ['delete', '/centre/users/:userId/access/:appName', '/api/centre/users/00000000-0000-4000-8000-000000000001/access/epic_track'],
  ['get', '/centre/access-requests', '/api/centre/access-requests'],
  ['post', '/centre/access-requests/:id/reject', '/api/centre/access-requests/pending%3Aepic_track%3A00000000-0000-4000-8000-000000000001/reject'],
  ['get', '/centre/access-log', '/api/centre/access-log'],
  ['get', '/centre/applications/:app/access-levels', '/api/centre/applications/epic_track/access-levels']
];
const CENTRE_PATHS = CENTRE_ROUTES.map(([, path]) => path);

/** The route table as built with `enabled`; config is read once, when routes.js loads. */
// An enabled slice needs an audit destination or the table refuses to build (src/centre/audit-guard.js),
// so the enabled case configures one. `dcr: false` is the deploy that guard exists for.
function tableWith(enabled, { dcr = true } = {}) {
  const saved = {
    centreEnabled: config.centreEnabled,
    auditDcrEndpoint: config.auditDcrEndpoint,
    auditDcrImmutableId: config.auditDcrImmutableId
  };
  config.centreEnabled = enabled;
  config.auditDcrEndpoint = dcr ? 'https://dcr-test.canadacentral-1.ingest.monitor.azure.com' : '';
  config.auditDcrImmutableId = dcr ? 'dcr-testimmutableid' : '';
  delete require.cache[ROUTES_PATH];
  try {
    return require(ROUTES_PATH);
  } finally {
    Object.assign(config, saved);
    delete require.cache[ROUTES_PATH];
  }
}

test('with DEMI_CENTRE_ENABLED unset the centre routes are absent from the table', () => {
  assert.deepEqual(tableWith(false).filter(r => CENTRE_PATHS.includes(r.path)), []);
});

test('the centre routes do not mount at all without an audit destination', () => {
  // Enabled with no DCR, the slice would serve every grant, revoke and disable and discard the whole
  // trail, and /centre/access-log would answer an empty list. No route is worth having on those terms.
  assert.throws(() => tableWith(true, { dcr: false }), /DEMI_CENTRE_ENABLED is true/);
  // And the slice is still off without the flag, destination or not.
  assert.deepEqual(tableWith(false, { dcr: false }).filter(r => CENTRE_PATHS.includes(r.path)), []);
});

for (const [method, , url] of CENTRE_ROUTES) {
  test(`with DEMI_CENTRE_ENABLED unset ${method.toUpperCase()} ${url} answers 404`, async () => {
    await withServer(async (call) => {
      const res = await call(url, { method: method.toUpperCase(), headers: { 'content-type': 'application/json' }, body: method === 'get' ? undefined : '{}' });
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: 'Endpoint not found.' });
    });
  });
}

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

  assert.deepEqual(find('put', '/centre/launchpad/order').guards, [centreSession]);
  assert.equal(find('put', '/centre/launchpad/order').load(), launchpad.saveOrder);
  assert.deepEqual(find('put', '/centre/launchpad/bookmarks/:app').guards, [centreSession]);
  assert.equal(find('put', '/centre/launchpad/bookmarks/:app').load(), launchpad.saveBookmarks);
  assert.deepEqual(find('get', '/centre/request-catalog').guards, [centreSession]);
  assert.equal(find('get', '/centre/request-catalog').load(), requests.requestCatalog);
  assert.deepEqual(find('post', '/centre/applications/:app/access-requests').guards, [centreSession]);
  assert.equal(find('post', '/centre/applications/:app/access-requests').load(), requests.createAccessRequest);

  const handlers = [
    ['get', '/centre/search-view', search.getSearchView],
    ['put', '/centre/search-view/columns/:group', search.saveColumns],
    ['put', '/centre/search-view/default', search.saveDefault],
    ['get', '/centre/searches', search.listSearches],
    ['put', '/centre/searches', search.saveSearch],
    ['put', '/centre/searches/:slug', search.updateSearch],
    ['delete', '/centre/searches/:slug', search.deleteSearch],
    ['post', '/centre/exports', centre.recordExport],
    ['get', '/centre/application-urls', inventory.listUrls],
    ['post', '/centre/application-urls', inventory.createUrl],
    ['put', '/centre/application-urls/:id', inventory.updateUrl],
    ['delete', '/centre/application-urls/:id', inventory.deleteUrl],
    ['get', '/centre/ssl-certificates', inventory.listCertificates],
    ['patch', '/centre/ssl-certificates/:id', inventory.updateRenewal],
    ['post', '/centre/ssl-certificates/:id/check', inventory.checkCertificate],
    ['get', '/centre/users', users.listUsers],
    ['get', '/centre/users/:userId', users.getUser],
    ['patch', '/centre/users/:userId', users.setUserEnabled],
    ['put', '/centre/users/:userId/access', grants.grantAccess],
    ['delete', '/centre/users/:userId/access/:appName', grants.revokeAccess],
    ['get', '/centre/access-requests', grants.listAccessRequests],
    ['post', '/centre/access-requests/:id/reject', grants.rejectAccessRequest],
    ['get', '/centre/access-log', accessLog.getAccessLog],
    ['get', '/centre/applications/:app/access-levels', users.accessLevels]
  ];
  for (const [method, path, handler] of handlers) {
    assert.deepEqual(find(method, path).guards, [centreSession], `${method} ${path}`);
    assert.equal(find(method, path).load(), handler, `${method} ${path}`);
  }
});
