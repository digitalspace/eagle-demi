'use strict';

const authMiddleware = require('../middleware/auth');
const { requireRole } = require('../middleware/require-roles');
const { centreSession, centreIngest } = require('../middleware/centre-auth');

const eaoAnalyticsController = () => require('../controllers/eao-analytics');
const centreController = () => require('../controllers/centre');

// The eagle-centre staff app. routes.js mounts these only when DEMI_CENTRE_ENABLED is true.
module.exports = [
  { method: 'post', path: '/eao-analytics', guards: [centreIngest], load: () => eaoAnalyticsController().recordLogin },
  // Every user's login times, so sysadmin only.
  { method: 'get', path: '/eao-analytics', guards: [authMiddleware, requireRole('sysadmin')], load: () => eaoAnalyticsController().listLogins },
  { method: 'get', path: '/centre/applications', guards: [centreSession], load: () => centreController().applications },
  { method: 'get', path: '/centre/me', guards: [centreSession], load: () => centreController().me },
  { method: 'put', path: '/centre/launchpad/order', guards: [centreSession], load: () => require('../controllers/centre-launchpad').saveOrder },
  { method: 'put', path: '/centre/launchpad/bookmarks/:app', guards: [centreSession], load: () => require('../controllers/centre-launchpad').saveBookmarks },
  { method: 'get', path: '/centre/search-view', guards: [centreSession], load: () => require('../controllers/centre-search').getSearchView },
  { method: 'put', path: '/centre/search-view/columns/:group', guards: [centreSession], load: () => require('../controllers/centre-search').saveColumns },
  { method: 'put', path: '/centre/search-view/default', guards: [centreSession], load: () => require('../controllers/centre-search').saveDefault },
  { method: 'get', path: '/centre/searches', guards: [centreSession], load: () => require('../controllers/centre-search').listSearches },
  { method: 'put', path: '/centre/searches', guards: [centreSession], load: () => require('../controllers/centre-search').saveSearch },
  { method: 'put', path: '/centre/searches/:slug', guards: [centreSession], load: () => require('../controllers/centre-search').updateSearch },
  { method: 'delete', path: '/centre/searches/:slug', guards: [centreSession], load: () => require('../controllers/centre-search').deleteSearch },
  { method: 'post', path: '/centre/exports', guards: [centreSession], load: () => centreController().recordExport },
  { method: 'get', path: '/centre/request-catalog', guards: [centreSession], load: () => require('../controllers/centre-requests').requestCatalog },
  { method: 'post', path: '/centre/applications/:app/access-requests', guards: [centreSession], load: () => require('../controllers/centre-requests').createAccessRequest },
  { method: 'get', path: '/centre/application-urls', guards: [centreSession], load: () => require('../controllers/centre-inventory').listUrls },
  { method: 'post', path: '/centre/application-urls', guards: [centreSession], load: () => require('../controllers/centre-inventory').createUrl },
  { method: 'put', path: '/centre/application-urls/:id', guards: [centreSession], load: () => require('../controllers/centre-inventory').updateUrl },
  { method: 'delete', path: '/centre/application-urls/:id', guards: [centreSession], load: () => require('../controllers/centre-inventory').deleteUrl },
  { method: 'get', path: '/centre/ssl-certificates', guards: [centreSession], load: () => require('../controllers/centre-inventory').listCertificates },
  { method: 'patch', path: '/centre/ssl-certificates/:id', guards: [centreSession], load: () => require('../controllers/centre-inventory').updateRenewal },
  { method: 'post', path: '/centre/ssl-certificates/:id/check', guards: [centreSession], load: () => require('../controllers/centre-inventory').checkCertificate },
  { method: 'get', path: '/centre/users', guards: [centreSession], load: () => require('../controllers/centre-users').listUsers },
  { method: 'get', path: '/centre/users/:userId', guards: [centreSession], load: () => require('../controllers/centre-users').getUser },
  { method: 'patch', path: '/centre/users/:userId', guards: [centreSession], load: () => require('../controllers/centre-users').setUserEnabled },
  { method: 'put', path: '/centre/users/:userId/access', guards: [centreSession], load: () => require('../controllers/centre-grants').grantAccess },
  { method: 'delete', path: '/centre/users/:userId/access/:appName', guards: [centreSession], load: () => require('../controllers/centre-grants').revokeAccess },
  { method: 'get', path: '/centre/access-requests', guards: [centreSession], load: () => require('../controllers/centre-grants').listAccessRequests },
  { method: 'post', path: '/centre/access-requests/:id/reject', guards: [centreSession], load: () => require('../controllers/centre-grants').rejectAccessRequest },
  { method: 'get', path: '/centre/access-log', guards: [centreSession], load: () => require('../controllers/centre-access-log').getAccessLog },
  { method: 'get', path: '/centre/applications/:app/access-levels', guards: [centreSession], load: () => require('../controllers/centre-users').accessLevels }
];
