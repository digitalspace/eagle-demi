'use strict';

// Centre service inventory routes. Format: test/controllers/route-inventory.test.js.
module.exports = {
  'POST /centre/application-urls': { action: 'centre.url.create' },
  'PUT /centre/application-urls/:id': { action: 'centre.url.update' },
  'DELETE /centre/application-urls/:id': { action: 'centre.url.delete' },
  'PATCH /centre/ssl-certificates/:id': { action: 'centre.cert.renewal' },
  'POST /centre/ssl-certificates/:id/check': { action: 'centre.cert.check' }
};
