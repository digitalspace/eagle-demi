'use strict';

// Own file because src/config.js reads ENVIRONMENT once at require time.
process.env.ENVIRONMENT = 'test';
// src/config.js refuses to boot test or prod on an empty DEMI_ALLOWED_CLIENTS.
process.env.DEMI_ALLOWED_CLIENTS = 'eagle-admin-console';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const config = require('../../src/config');
const routes = require('../../src/http/routes');
const authMiddleware = require('../../src/middleware/auth');
const { credentialsMiddleware } = require('../../src/middleware/credentials');
const projects = require('../../src/controllers/map/projects');
const layers = require('../../src/controllers/map/layers');
const whatsHere = require('../../src/controllers/map/whats-here');
const catalogue = require('../../src/controllers/map/catalogue');
const catalogueWms = require('../../src/controllers/map/catalogue-wms');
const projectWorks = require('../../src/controllers/map/project-works');
const projectFeatures = require('../../src/controllers/map/project-features');
const adminDeliveries = require('../../src/controllers/map/admin-deliveries');
const adminLoads = require('../../src/controllers/map/admin-loads');
const mapImports = require('../../src/controllers/map/imports');
const mapState = require('../../src/controllers/map/state');
const PHASE2_ROUTES = require('../helpers/map-phase2-routes');
const { withServer } = require('../helpers/with-server');
const { useConfig } = require('../helpers/use-config');

// The handlers run their own staff-level and map-admin checks, so the route guards only authenticate.
const HANDLERS = {
  'get /map/projects': [projects.getMapProjects, [authMiddleware, credentialsMiddleware]],
  'get /map/reference': [projects.getMapReference, [authMiddleware]],
  'get /map/layers': [layers.getMapLayers, [authMiddleware]],
  'get /map/features/:layer/:id': [layers.getMapFeature, [authMiddleware]],
  'post /map/whats-here': [whatsHere.postWhatsHere, [authMiddleware]],
  'get /map/catalogue/:objectName/min-zoom': [catalogue.minZoom, [authMiddleware]],
  'get /map/catalogue/:objectName/nearest': [catalogue.nearest, [authMiddleware]],
  'get /map/catalogue/:objectName/features/:featureId/bounds': [catalogue.featureBounds, [authMiddleware]],
  'post /map/catalogue/identify': [catalogue.identify, [authMiddleware]],
  'get /map/catalogue/:objectName/wms': [catalogueWms.wmsTile, [authMiddleware]],
  'get /map/projects/:id/works': [projectWorks.getProjectWorks, [authMiddleware, credentialsMiddleware]],
  'get /projects/:id/map-features': [projectFeatures.getProjectMapFeatures, [authMiddleware, credentialsMiddleware]],
  'post /admin/map/layers/:key/deliveries': [adminDeliveries.createDelivery, [authMiddleware]],
  'post /admin/map/layers/:key/rebuild': [adminDeliveries.rebuildLayer, [authMiddleware]],
  'put /admin/map/layers/:key/style': [adminDeliveries.putLayerStyle, [authMiddleware]],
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

// The only route that sends a Buffer: the tile must leave the router byte for byte, not as text.
test('in test a staff GET of a catalogue wms tile answers the upstream PNG bytes unchanged', async (t) => {
  useConfig(t, { keycloakEnabled: false });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x80]);
  t.mock.method(globalThis, 'fetch', async () => new Response(png, { headers: { 'content-type': 'image/png' } }));
  const [, , url] = PHASE2_ROUTES.find(([, path]) => path === '/map/catalogue/:objectName/wms');
  const token = jwt.sign({ sub: 'kc-1', realm_access: { roles: ['staff'] } }, 'suite-only');
  await withServer(async (call) => {
    const res = await call(url, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('content-length'), String(png.length));
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), png);
  });
});

test('in test a feature id with encoded spaces in the bounds path reaches the warehouse decoded once', async (t) => {
  useConfig(t, { keycloakEnabled: false });
  const featureId = 'WHSE_TEST.SAMPLE_LAYER.North Island & Central Coast District';
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    features: [{ id: featureId, properties: {}, geometry: { type: 'Point', coordinates: [-123, 49] } }]
  })));
  const token = jwt.sign({ sub: 'kc-1', realm_access: { roles: ['staff'] } }, 'suite-only');
  await withServer(async (call) => {
    const res = await call(`/api/map/catalogue/WHSE_TEST.SAMPLE_LAYER/features/${encodeURIComponent(featureId)}/bounds`,
      { headers: { authorization: `Bearer ${token}` } });
    assert.deepEqual(await res.json(), { bounds: [-123, 49, -123, 49] });
    assert.equal(new URL(fetch.mock.calls[0].arguments[0]).searchParams.get('featureID'), featureId);
  });
});
