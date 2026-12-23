'use strict';

/**
 * Keeps the centre slice from running without its audit trail. Not in src/config.js: the comment on
 * `auditDcrEndpoint` there still holds, and refusing to start is not the same as failing a request.
 *
 * Called from src/http/routes.js, which already decides the slice is on, not from api/index.js,
 * which is exactly on the recorded 400-line cap; so it throws as the route table is first built.
 */

const config = require('../config');

/**
 * Throws when the slice is on and the audit DCR is unset: that pairing serves every write normally
 * and discards the rows, and an empty access log reads as "nothing changed", with no alert.
 */
function assertAuditDelivery(settings = config) {
  if (!settings.centreEnabled) return;
  const missing = ['auditDcrEndpoint', 'auditDcrImmutableId'].filter(name => !settings[name]);
  if (missing.length === 0) return;
  throw new Error(
    'DEMI_CENTRE_ENABLED is true but the audit trail has no destination: ' +
    `${missing.map(name => (name === 'auditDcrEndpoint' ? 'AUDIT_DCR_ENDPOINT' : 'AUDIT_DCR_IMMUTABLE_ID')).join(' and ')} ` +
    'unset. The centre slice writes access-management rows that nothing else records, so it does ' +
    'not start without them. Set both, or turn the slice off.'
  );
}

module.exports = { assertAuditDelivery };
