'use strict';

/**
 * The boot guard that keeps the centre slice from running without its audit trail.
 *
 * Not in src/config.js, where the other boot guards live: the comment on `auditDcrEndpoint` there is
 * deliberate and still holds — an audit call must never fail a *request*. Refusing to start is a
 * different thing from failing a request.
 *
 * Called from src/http/routes.js, the one place that already decides the slice is on, rather than
 * from api/index.js: that file sits exactly on the 400-line cap the size freeze records, and the
 * route table is the next thing the host builds. The throw therefore lands when the table is first
 * built rather than at host start — every request then 500s with this reason in the log and no
 * centre route ever serves a write, which is the fail-closed behaviour this guard is for.
 */

const config = require('../config');

/**
 * Throws when the centre slice is on and the audit DCR is unset. That pairing serves grants,
 * revokes and account disables normally, all 204, and discards every row; GET /centre/access-log
 * then answers an empty list, which reads as "no changes were made" rather than "there is no
 * trail". Nothing alerts, because no row was ever attempted.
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
