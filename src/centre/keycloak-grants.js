'use strict';

/**
 * What each eagle-centre Keycloak client is agreed to hold on the realm. The grants themselves are
 * made in the console, outside this repo; docs/centre-keycloak-clients.md has the reasoning.
 */

// The Keycloak client whose roles these are: realm-management holds the Admin API roles.
const REALM_MANAGEMENT_CLIENT = 'realm-management';

const SERVICE_ACCOUNT_ROLES = Object.freeze({
  // Reads users, groups, members and group attributes; view-users carries query-users and query-groups.
  read: Object.freeze(['view-users']),
  // Realm-wide by decision, not oversight: the per-app rules are enforced in this codebase.
  manage: Object.freeze(['manage-users']),
  // Not an Admin API client: the submit token is for EPIC.submit's own API.
  submit: Object.freeze([])
});

/**
 * Raised when the Admin API refuses outright: Keycloak answers a missing service-account role with a
 * bare 403 naming no role, which reads as an application bug rather than an unfinished realm.
 */
function missingGrant(kind) {
  const roles = SERVICE_ACCOUNT_ROLES[kind] || [];
  return new Error(
    `the centre Keycloak ${kind} client was refused by the Admin API. Its service account must hold ` +
    `${roles.map(role => `${REALM_MANAGEMENT_CLIENT}:${role}`).join(', ') || 'no Admin API role'} ` +
    'on this realm; see docs/centre-keycloak-clients.md.'
  );
}

module.exports = { REALM_MANAGEMENT_CLIENT, SERVICE_ACCOUNT_ROLES, missingGrant };
