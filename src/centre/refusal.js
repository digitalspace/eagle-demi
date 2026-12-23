'use strict';

/**
 * One place where a refused centre action is recorded. The app log has a daily cap and a short
 * retention, and GET /centre/access-log reads the audit table only, so a 403 writes a row too.
 */

const { logRefusal } = require('../middleware/centre-auth');
const { auditEvent } = require('../utils/audit');

/**
 * @param {object} req      Express request; the actor is read from the verified token only.
 * @param {object} refusal  { route, reason, sub?, action?, targetType?, targetId?, detail? }. `action`
 *   is named as its successful form so the row sorts beside them; omit it for a read, logged only.
 */
function auditRefusal(req, { route, reason, sub, action, targetType = 'user', targetId = '', detail }) {
  logRefusal(route, { sub: sub || (req && req.user && req.user.sub) }, reason);
  if (!action) return;
  // centre-access-log filters a non-DST admin's rows on Detail.appName, so `appName` rides along.
  auditEvent(req, { action, outcome: 'refused', targetType, targetId, detail: { ...detail, reason } });
}

module.exports = { auditRefusal };
