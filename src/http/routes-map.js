'use strict';

const authMiddleware = require('../middleware/auth');
const { credentialsMiddleware } = require('../middleware/credentials');

const mapProjectsController = () => require('../controllers/map/projects');

// The staff map. The eagle-centre host reaches these through its same-origin `/api` route.
module.exports = [
  { method: 'get', path: '/map/projects', guards: [authMiddleware, credentialsMiddleware], load: () => mapProjectsController().getMapProjects },
  { method: 'get', path: '/map/reference', guards: [authMiddleware], load: () => mapProjectsController().getMapReference }
];
