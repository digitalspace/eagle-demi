'use strict';

// Map routes served on dev and test, and elsewhere only once MAP_STORAGE_ACCOUNT is set: [method, route path, a URL that path matches].
module.exports = [
  ['get', '/map/projects', '/api/map/projects'],
  ['get', '/map/reference', '/api/map/reference'],
  ['get', '/map/layers', '/api/map/layers'],
  ['get', '/map/features/:layer/:id', '/api/map/features/eao-project-features/src-1'],
  ['post', '/map/whats-here', '/api/map/whats-here'],
  ['get', '/map/catalogue/:objectName/min-zoom', '/api/map/catalogue/WHSE_TEST.SAMPLE_LAYER/min-zoom'],
  ['get', '/map/catalogue/:objectName/nearest', '/api/map/catalogue/WHSE_TEST.SAMPLE_LAYER/nearest?lon=-123&lat=49'],
  ['get', '/map/catalogue/:objectName/features/:featureId/bounds', '/api/map/catalogue/WHSE_TEST.SAMPLE_LAYER/features/7/bounds'],
  ['post', '/map/catalogue/identify', '/api/map/catalogue/identify'],
  ['get', '/map/catalogue/:objectName/wms', '/api/map/catalogue/WHSE_TEST.SAMPLE_LAYER/wms?bbox=-13737000,6175000,-13736000,6176000'],
  ['get', '/map/projects/:id/works', '/api/map/projects/1001/works'],
  ['get', '/projects/:id/map-features', '/api/projects/1001/map-features'],
  ['post', '/admin/map/layers/:key/deliveries', '/api/admin/map/layers/eao-project-features/deliveries'],
  ['post', '/admin/map/layers/:key/rebuild', '/api/admin/map/layers/eao-project-features/rebuild'],
  ['put', '/admin/map/layers/:key/style', '/api/admin/map/layers/pip-consultation-areas/style'],
  ['get', '/admin/map/loads', '/api/admin/map/loads'],
  ['get', '/admin/map/loads/:id', '/api/admin/map/loads/load-1'],
  ['get', '/map/imports', '/api/map/imports'],
  ['post', '/map/imports', '/api/map/imports'],
  ['put', '/map/imports/:id', '/api/map/imports/00000000-0000-4000-8000-000000000001'],
  ['delete', '/map/imports/:id', '/api/map/imports/00000000-0000-4000-8000-000000000001'],
  ['get', '/map/state', '/api/map/state'],
  ['put', '/map/state', '/api/map/state']
];
