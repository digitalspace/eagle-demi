'use strict';

/**
 * Keycloak Admin API reads for eagle-centre, keyed by the token `sub`. `adminCall` is the shared call
 * path (cached client token, one re-mint on 401, one error line per failure) the manage calls reuse.
 */

const config = require('../config');
const { centre } = require('./settings');
const { clientCredentialsToken } = require('../services/keycloak-client-token');
const { logger } = require('../utils/logger');

const CACHE_MS = 300 * 1000;
const TOKEN_EARLY_MS = 30 * 1000;
const TIMEOUT_MS = 10000;
// EPIC.auth lists users with this cap; Keycloak's default page is 100.
const USER_SEARCH_MAX = 2000;
// group children come back one page at a time, 10 by default.
const CHILDREN_MAX = 100;

// Keycloak mints user and group ids as UUIDs. encodeURIComponent leaves '.' and '..' alone, so the
// shape check is what keeps caller text from moving a path.
const KEYCLOAK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isKeycloakId = value => typeof value === 'string' && KEYCLOAK_ID.test(value);

const CLIENTS = {
  read: () => ({ clientId: centre.kcReadClientId, clientSecret: centre.kcReadClientSecret }),
  manage: () => ({ clientId: centre.kcManageClientId, clientSecret: centre.kcManageClientSecret })
};

function credentials(kind) {
  if (!CLIENTS[kind]) throw new Error(`unknown centre Keycloak client '${kind}'`);
  return CLIENTS[kind]();
}

/** True when the client's id is set; an empty id is that client off. */
const isConfigured = kind => Boolean(credentials(kind).clientId);

const enc = encodeURIComponent;

/** One instance per process; tests build their own with a fake `fetch` and clock. */
function createKeycloakAdmin({ fetch = (...args) => globalThis.fetch(...args), now = () => Date.now() } = {}) {
  const tokens = new Map();
  const cache = new Map();

  function failure(op, status, cause) {
    const line = `centre keycloak ${op} failed status=${status}`;
    logger.error(`[demi-api] ${line}`, ...(cause ? [{ error: cause.message, stack: cause.stack }] : []));
    const err = new Error(line, cause ? { cause } : undefined);
    err.status = status;
    return err;
  }

  /** Client-credentials token for 'read' or 'manage', cached until 30 s before it expires. */
  async function clientToken(kind, { fresh = false } = {}) {
    const held = tokens.get(kind);
    if (!fresh && held && held.expiresAt > now()) return held.token;
    let status = 0;
    const recordStatus = async (...args) => {
      const res = await fetch(...args);
      status = res.status;
      return res;
    };
    try {
      const { accessToken, expiresIn } = await clientCredentialsToken({
        issuer: config.keycloakIssuer, ...credentials(kind), timeoutMs: TIMEOUT_MS, fetch: recordStatus
      });
      tokens.set(kind, { token: accessToken, expiresAt: now() + ((expiresIn || 0) * 1000) - TOKEN_EARLY_MS });
      return accessToken;
    } catch (err) {
      tokens.delete(kind);
      throw failure('token', status, err);
    }
  }

  /** An Admin API call under `/admin/realms/<realm>`; `allow404` returns null for a missing object. */
  async function adminCall(kind, op, path, { method = 'GET', body, allow404 = false } = {}) {
    if (!isConfigured(kind)) throw new Error(`centre Keycloak ${kind} client is not configured`);
    const url = `${config.keycloakUrl.replace(/\/+$/, '')}/admin/realms/${config.keycloakRealm}${path}`;
    const send = async (fresh) => {
      const token = await clientToken(kind, { fresh });
      try {
        return await fetch(url, {
          method,
          headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(TIMEOUT_MS)
        });
      } catch (err) {
        throw failure(op, 0, err);
      }
    };
    let res = await send(false);
    // The realm can end a cached token early; mint once more, then a 401 is real.
    if (res.status === 401) res = await send(true);
    if (allow404 && res.status === 404) return null;
    if (!res.ok) throw failure(op, res.status);
    return res.status === 204 ? null : res.json();
  }

  async function cached(key, load) {
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now()) return hit.value;
    const value = await load();
    if (value !== null) cache.set(key, { value, expiresAt: now() + CACHE_MS });
    return value;
  }

  const read = (op, path, options) => adminCall('read', op, path, options);

  /** The groups the user is a direct member of, with attributes (level, display_name, hide_in_centre). */
  const userGroups = sub => read('user-groups', `/users/${enc(sub)}/groups?briefRepresentation=false`);

  /** A top-level app group with `subGroups` holding its children with attributes; cached 300 s. */
  const appGroup = name => cached(`group:${name}`, async () => {
    const group = await read('group', `/group-by-path/${enc(name)}`);
    const subGroups = await read('group-children',
      `/groups/${enc(group.id)}/children?briefRepresentation=false&max=${CHILDREN_MAX}`);
    return { ...group, subGroups };
  });

  let uuidWarned = false;

  /** The `epic-centre` client's uuid from settings, or null (one warning) when it is unset or malformed. */
  function centreClientUuid() {
    const uuid = centre.kcCentreClientUuid;
    if (isKeycloakId(uuid)) return uuid;
    if (!uuidWarned) {
      uuidWarned = true;
      logger.warn('[demi-api] centre keycloak DEMI_CENTRE_KC_CLIENT_UUID is unset or not a uuid; epic-centre client roles read as none');
    }
    return null;
  }

  /** Names of the user's effective `epic-centre` client roles, composites included. */
  async function userClientRoles(sub) {
    const uuid = centreClientUuid();
    if (!uuid) return [];
    const roles = await read('client-roles', `/users/${enc(sub)}/role-mappings/clients/${enc(uuid)}/composite`);
    return roles.map(role => role.name);
  }

  /** Users matching `search` on username, name or email; every user when it is empty. */
  const searchUsers = search => read('users',
    `/users?max=${USER_SEARCH_MAX}${search ? `&search=${enc(search)}` : ''}`);

  /** One user by Keycloak id (the same value as their token `sub`), or null. */
  const getUser = id => read('user', `/users/${enc(id)}`, { allow404: true });

  const groupMembers = groupId => read('group-members', `/groups/${enc(groupId)}/members`);

  return {
    clientToken, adminCall, userGroups, appGroup, centreClientUuid, userClientRoles, searchUsers, getUser, groupMembers
  };
}

module.exports = { isConfigured, createKeycloakAdmin, ...createKeycloakAdmin() };
