'use strict';

/**
 * Best-effort EPIC.submit side effects of a centre grant or revoke. They run as the submit service
 * account only, never with the manage or the caller's token, and never throw: the Keycloak change already stands.
 */

const { centre } = require('./settings');
const keycloakAdmin = require('./keycloak-admin');
const { logger } = require('../utils/logger');

const TIMEOUT_MS = 10000;

function offReason(base) {
  if (!base) return 'submit-off';
  if (!base.startsWith('https://')) return 'submit-url-not-https';
  if (!keycloakAdmin.isConfigured('submit')) return 'submit-client-unset';
  return null;
}

/** @returns {Promise<'sent'|'off'|'failed'>} */
async function call(op, method, path, body) {
  const base = centre.submitApiUrl;
  const off = offReason(base);
  if (off) {
    logger.warn(`[demi-api] centre submit skipped reason=${off} op=${op}`);
    return 'off';
  }
  let status = 0;
  try {
    const token = await keycloakAdmin.clientToken('submit');
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      // A redirect means a wrong URL: fail. fetch keeps the bearer token on a same-origin hop and
      // drops it on a cross-origin one, so following would only hide the fault.
      redirect: 'error',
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

module.exports = { createStaffUser, removeStaffWork };
