'use strict';

/**
 * What each eagle-centre Keycloak client is granted on the realm.
 *
 * The grants are made in the Keycloak console, outside this repo, so this is the declaration of what
 * they are agreed to be — see docs/centre-keycloak-clients.md for the reasoning and the console
 * steps. Written down because the authorization checks in this slice all sit in front of these two
 * service accounts: without the grant named somewhere, the blast radius behind every check is
 * undeclared, and nothing notices later if a client is given more than it needs.
 */

// The Keycloak client whose roles these are: realm-management holds the Admin API roles.
const REALM_MANAGEMENT_CLIENT = 'realm-management';

const SERVICE_ACCOUNT_ROLES = Object.freeze({
  // Reads only: users, groups, group members and group attributes. view-users carries query-users
  // and query-groups with it.
  read: Object.freeze(['view-users']),
  // Realm-wide. Settled on 2026-12-22: eagle-centre is the intended control surface, the per-app
  // rules are enforced in this codebase, and Keycloak-side fine-grained admin permissions are not
  // being pursued. Scoping it would only constrain someone working around Centre in the console.
  manage: Object.freeze(['manage-users']),
  // Not an Admin API client: the submit token is for EPIC.submit's own API.
  submit: Object.freeze([])
});

/**
 * The error raised when the Admin API refuses a call outright. Keycloak answers a missing
 * service-account role with a bare 403 and no indication of which role is wanted, which reads as an
 * application bug rather than a realm that was never finished.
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
