'use strict';

// Centre launchpad and access request routes. Format: test/controllers/route-inventory.test.js.
module.exports = {
  'PUT /centre/launchpad/order': { action: 'centre.launchpad.order' },
  'PUT /centre/launchpad/bookmarks/:app': { action: 'centre.launchpad.bookmarks' },
  'POST /centre/applications/:app/access-requests': { action: 'centre.access-request.create' }
};
