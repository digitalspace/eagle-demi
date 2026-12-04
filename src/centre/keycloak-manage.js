'use strict';

/** Keycloak Admin API writes for eagle-centre: group membership and the user `enabled` flag, manage client only. */

const keycloakAdmin = require('./keycloak-admin');

// Keycloak mints user and group ids as UUIDs; checking the shape keeps caller text out of the URL path.
const KEYCLOAK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function keycloakId(name, value) {
  if (typeof value !== 'string' || !KEYCLOAK_ID.test(value)) throw new Error(`centre Keycloak ${name} is not a Keycloak id`);
  return value;
}

/** One instance per process; tests pass an admin built with a fake `fetch`. */
function createKeycloakManage({ admin = keycloakAdmin } = {}) {
  const manage = (op, path, options) => admin.adminCall('manage', op, path, options);
  const membership = (userId, groupId) =>
    `/users/${keycloakId('user id', userId)}/groups/${keycloakId('group id', groupId)}`;

  /** Adds the user to the group; resolves null. */
  async function addUserToGroup(userId, groupId) {
    return manage('group-add', membership(userId, groupId), { method: 'PUT' });
  }

  /** Removes the user from the group; resolves null. */
  async function removeUserFromGroup(userId, groupId) {
    return manage('group-remove', membership(userId, groupId), { method: 'DELETE' });
  }

  /** Turns the user's account on or off; the body holds `enabled` and nothing else. Resolves null. */
  async function setUserEnabled(userId, enabled) {
    const path = `/users/${keycloakId('user id', userId)}`;
    if (typeof enabled !== 'boolean') throw new Error('centre Keycloak enabled must be true or false');
    return manage('user-enabled', path, { method: 'PUT', body: { enabled } });
  }

  return { addUserToGroup, removeUserFromGroup, setUserEnabled };
}

module.exports = { KEYCLOAK_ID, createKeycloakManage, ...createKeycloakManage() };
