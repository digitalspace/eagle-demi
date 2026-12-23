'use strict';

// Centre user and access administration routes. Format: test/controllers/route-inventory.test.js.
module.exports = {
  'PATCH /centre/users/:userId': { action: ['centre.user.enable', 'centre.user.disable'] },
  'PUT /centre/users/:userId/access': { action: 'centre.access.grant' },
  'DELETE /centre/users/:userId/access/:appName': { action: 'centre.access.revoke' },
  'POST /centre/access-requests/:id/reject': { action: 'centre.access-request.reject' }
};
