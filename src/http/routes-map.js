'use strict';

const config = require('../config');
const authMiddleware = require('../middleware/auth');
const { credentialsMiddleware } = require('../middleware/credentials');
const { isDevOrTest } = require('../domain/track-work-staff');
const { map: mapSettings } = require('../map/settings');

const mapProjectsController = () => require('../controllers/map/projects');
const mapLayersController = () => require('../controllers/map/layers');
const mapWhatsHereController = () => require('../controllers/map/whats-here');
const mapCatalogueController = () => require('../controllers/map/catalogue');
const mapCatalogueWmsController = () => require('../controllers/map/catalogue-wms');
const mapProjectWorksController = () => require('../controllers/map/project-works');
const mapProjectFeaturesController = () => require('../controllers/map/project-features');
const mapAdminDeliveriesController = () => require('../controllers/map/admin-deliveries');
const mapAdminLoadsController = () => require('../controllers/map/admin-loads');
const mapImportsController = () => require('../controllers/map/imports');
const mapStateController = () => require('../controllers/map/state');

// The staff map. The eagle-centre host reaches these through its same-origin `/api` route.
const routes = [];

// Prod registers these only once infra has set the map store, and answers 404 until then. The handlers
// run their own staff-level, consultation, map-admin and owner checks, so these guards only authenticate.
if (isDevOrTest(config.environmentName) || mapSettings.storageAccount) {
  routes.push(
    { method: 'get', path: '/map/projects', guards: [authMiddleware, credentialsMiddleware], load: () => mapProjectsController().getMapProjects },
    { method: 'get', path: '/map/reference', guards: [authMiddleware], load: () => mapProjectsController().getMapReference },
    { method: 'get', path: '/map/layers', guards: [authMiddleware], load: () => mapLayersController().getMapLayers },
    { method: 'get', path: '/map/features/:layer/:id', guards: [authMiddleware], load: () => mapLayersController().getMapFeature },
    { method: 'post', path: '/map/whats-here', guards: [authMiddleware], load: () => mapWhatsHereController().postWhatsHere },
    { method: 'get', path: '/map/catalogue/:objectName/min-zoom', guards: [authMiddleware], load: () => mapCatalogueController().minZoom },
    { method: 'get', path: '/map/catalogue/:objectName/nearest', guards: [authMiddleware], load: () => mapCatalogueController().nearest },
    { method: 'get', path: '/map/catalogue/:objectName/features/:featureId/bounds', guards: [authMiddleware], load: () => mapCatalogueController().featureBounds },
    { method: 'post', path: '/map/catalogue/identify', guards: [authMiddleware], load: () => mapCatalogueController().identify },
    { method: 'get', path: '/map/catalogue/:objectName/wms', guards: [authMiddleware], load: () => mapCatalogueWmsController().wmsTile },
    { method: 'get', path: '/map/projects/:id/works', guards: [authMiddleware, credentialsMiddleware], load: () => mapProjectWorksController().getProjectWorks },
    { method: 'get', path: '/projects/:id/map-features', guards: [authMiddleware, credentialsMiddleware], load: () => mapProjectFeaturesController().getProjectMapFeatures },
    { method: 'post', path: '/admin/map/layers/:key/deliveries', guards: [authMiddleware], load: () => mapAdminDeliveriesController().createDelivery },
    { method: 'post', path: '/admin/map/layers/:key/rebuild', guards: [authMiddleware], load: () => mapAdminDeliveriesController().rebuildLayer },
    { method: 'put', path: '/admin/map/layers/:key/style', guards: [authMiddleware], load: () => mapAdminDeliveriesController().putLayerStyle },
    { method: 'get', path: '/admin/map/loads', guards: [authMiddleware], load: () => mapAdminLoadsController().listLoads },
    { method: 'get', path: '/admin/map/loads/:id', guards: [authMiddleware], load: () => mapAdminLoadsController().getLoad },
    { method: 'get', path: '/map/imports', guards: [authMiddleware], load: () => mapImportsController().listImports },
    { method: 'post', path: '/map/imports', guards: [authMiddleware], load: () => mapImportsController().createImport },
    { method: 'put', path: '/map/imports/:id', guards: [authMiddleware], load: () => mapImportsController().updateImport },
    { method: 'delete', path: '/map/imports/:id', guards: [authMiddleware], load: () => mapImportsController().deleteImport },
    { method: 'get', path: '/map/state', guards: [authMiddleware], load: () => mapStateController().getMapState },
    { method: 'put', path: '/map/state', guards: [authMiddleware], load: () => mapStateController().putMapState }
  );
}

module.exports = routes;
