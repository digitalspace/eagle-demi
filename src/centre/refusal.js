'use strict';

/**
 * One place where a refused centre action is recorded. A 403 on a privileged route is the attempt an
 * investigator looks for first, so it writes an audit row as well as the log line: the app log has a
 * daily cap and a short retention, and GET /centre/access-log reads the audit table only.
 */

const { logRefusal } = require('../middleware/centre-auth');
const { auditEvent } = require('../utils/audit');

/**
 * Log a refusal and, when it refused a privileged action, record it in the audit trail.
 *
 * @param {object} req      Express request. Supplies the actor, which is read from the token only.
 * @param {object} refusal  { route, reason, sub?, action?, targetType?, targetId?, detail? }
 *   `action` is the action that was refused, named exactly as its successful form, so the row sorts
 *   beside the successes. Omit it for a read: those are finding 17, not this one.
 */
function auditRefusal(req, { route, reason, sub, action, targetType = 'user', targetId = '', detail }) {
  logRefusal(route, { sub: sub || (req && req.user && req.user.sub) }, reason);
  if (!action) return;
  // `appName` rides along where the call site knows it: centre-access-log filters a non-DST admin's
  // rows on Detail.appName, so a refusal without it would be invisible to the admin it concerns.
  auditEvent(req, { action, outcome: 'refused', targetType, targetId, detail: { ...detail, reason } });
}

module.exports = { auditRefusal };
