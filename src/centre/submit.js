'use strict';

/**
 * Best-effort EPIC.submit side effects of a centre grant or revoke. They run as the manage service
 * account, never with the caller's token, and never throw: the Keycloak change already stands.
 */

const { centre } = require('./settings');
const keycloakAdmin = require('./keycloak-admin');
const { logger } = require('../utils/logger');

const TIMEOUT_MS = 10000;

/** One instance per process; tests pass a fake `fetch` and admin. */
function createSubmit({ fetch = (...args) => globalThis.fetch(...args), admin = keycloakAdmin } = {}) {
  /** @returns {Promise<'sent'|'off'|'failed'>} */
  async function call(op, method, path, body) {
    const base = centre.submitApiUrl;
    if (!base) {
      logger.warn(`[demi-api] centre submit skipped reason=submit-off op=${op}`);
      return 'off';
    }
    let status = 0;
    try {
      const token = await admin.clientToken('manage');
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
      status = res.status;
      if (!res.ok) throw new Error(`Submit answered ${status}`);
      return 'sent';
    } catch (err) {
      logger.warn(`[demi-api] centre submit failed op=${op} status=${status}`, { error: err.message, stack: err.stack });
      return 'failed';
    }
  }

  /** On a Submit grant: Submit makes the staff user with the full group path, e.g. `SUBMIT/STAFF`. */
  const createStaffUser = ({ email, groupPath }) =>
    call('create-staff-user', 'POST', '/api/staff/staff-user/', { email, group_name: groupPath });

  /** On a Track revoke: Submit keys staff work on the Keycloak username (`<guid>@idir`). */
  const removeStaffWork = username =>
    call('remove-staff-work', 'DELETE', `/api/staff-user-works/user/${encodeURIComponent(username)}`);

  return { createStaffUser, removeStaffWork };
}

module.exports = { createSubmit, ...createSubmit() };
