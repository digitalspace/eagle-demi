'use strict';

// Own file because src/config.js reads ENVIRONMENT once at require time.
process.env.ENVIRONMENT = 'test';
// src/config.js refuses to boot test or prod on an empty DEMI_ALLOWED_CLIENTS.
process.env.DEMI_ALLOWED_CLIENTS = 'eagle-admin-console';

const test = require('node:test');
const assert = require('node:assert/strict');

const config = require('../../src/config');
const routes = require('../../src/http/routes');
const authMiddleware = require('../../src/middleware/auth');
const { credentialsMiddleware } = require('../../src/middleware/credentials');
const layers = require('../../src/controllers/map/layers');
const whatsHere = require('../../src/controllers/map/whats-here');
const catalogue = require('../../src/controllers/map/catalogue');
const projectFeatures = require('../../src/controllers/map/project-features');
const adminDeliveries = require('../../src/controllers/map/admin-deliveries');
const adminLoads = require('../../src/controllers/map/admin-loads');
const mapImports = require('../../src/controllers/map/imports');
const mapState = require('../../src/controllers/map/state');
const PHASE2_ROUTES = require('../helpers/map-phase2-routes');
const { withServer } = require('../helpers/with-server');

// The handlers run their own staff-level and map-admin checks, so the route guards only authenticate.
const HANDLERS = {
  'get /map/layers': [layers.getMapLayers, [authMiddleware]],
  'get /map/features/:layer/:id': [layers.getMapFeature, [authMiddleware]],
  'post /map/whats-here': [whatsHere.postWhatsHere, [authMiddleware]],
  'get /map/catalogue/:objectName/min-zoom': [catalogue.minZoom, [authMiddleware]],
  'get /map/catalogue/:objectName/nearest': [catalogue.nearest, [authMiddleware]],
  'get /map/catalogue/:objectName/features/:featureId/bounds': [catalogue.featureBounds, [authMiddleware]],
  'post /map/catalogue/identify': [catalogue.identify, [authMiddleware]],
  'get /projects/:id/map-features': [projectFeatures.getProjectMapFeatures, [authMiddleware, credentialsMiddleware]],
  'post /admin/map/layers/:key/deliveries': [adminDeliveries.createDelivery, [authMiddleware]],
  'post /admin/map/layers/:key/rebuild': [adminDeliveries.rebuildLayer, [authMiddleware]],
  'get /admin/map/loads': [adminLoads.listLoads, [authMiddleware]],
  'get /admin/map/loads/:id': [adminLoads.getLoad, [authMiddleware]],
  'get /map/imports': [mapImports.listImports, [authMiddleware]],
  'post /map/imports': [mapImports.createImport, [authMiddleware]],
  'put /map/imports/:id': [mapImports.updateImport, [authMiddleware]],
  'delete /map/imports/:id': [mapImports.deleteImport, [authMiddleware]],
  'get /map/state': [mapState.getMapState, [authMiddleware]],
  'put /map/state': [mapState.putMapState, [authMiddleware]]
};

test('config picked up the test environment', () => {
  assert.equal(config.environmentName, 'test');
});

for (const [method, path, url] of PHASE2_ROUTES) {
  const [handler, guards] = HANDLERS[`${method} ${path}`];

  test(`in test ${method.toUpperCase()} ${path} carries its guards and handler`, () => {
    const route = routes.find(r => r.method === method && r.path === path);
    assert.deepEqual(route.guards, guards);
    assert.equal(route.load(), handler);
  });

  test(`in test ${method.toUpperCase()} ${url} with no credential answers 401`, async () => {
    await withServer(async (call) => {
      const res = await call(url, { method: method.toUpperCase(), headers: { 'content-type': 'application/json' }, body: ['get', 'delete'].includes(method) ? undefined : '{}' });
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { error: 'Unauthorized. Valid X-Api-Key or Bearer token required.' });
    });
  });
}
