'use strict';

/**
 * Keycloak Admin API reads for eagle-centre, keyed by the token `sub`. `adminCall` is the shared call
 * path (cached client token, one re-mint on 401, one error line per failure) the manage calls reuse.
 */

const config = require('../config');
const { centre } = require('./settings');
const { clientCredentialsToken } = require('../services/keycloak-client-token');
const { missingGrant } = require('./keycloak-grants');
const { logger } = require('../utils/logger');

const CACHE_MS = 300 * 1000;
const TOKEN_EARLY_MS = 30 * 1000;
const TIMEOUT_MS = 10000;
// EPIC.auth lists users with this cap; Keycloak's default page is 100.
const USER_SEARCH_MAX = 2000;
// group children come back one page at a time, 10 by default.
const CHILDREN_MAX = 100;
// Short, so a membership change made outside DEMI shows within a minute.
const MEMBERS_CACHE_MS = 60 * 1000;
// A person removed from a group can still pass view checks for this long. A tile link GET /map/layers
// gives them in that time works for 60 minutes (READ_LINK_SECONDS in src/map/tile-grants.js).
const USER_GROUPS_CACHE_MS = 60 * 1000;

// Keycloak mints user and group ids as UUIDs. encodeURIComponent leaves '.' and '..' alone, so the
// shape check is what keeps caller text from moving a path.
const KEYCLOAK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isKeycloakId = value => typeof value === 'string' && KEYCLOAK_ID.test(value);

function keycloakId(name, value) {
  if (!isKeycloakId(value)) throw new Error(`centre Keycloak ${name} is not a Keycloak id`);
  return value;
}

const CLIENTS = {
  read: () => ({ clientId: centre.kcReadClientId, clientSecret: centre.kcReadClientSecret }),
  manage: () => ({ clientId: centre.kcManageClientId, clientSecret: centre.kcManageClientSecret }),
  submit: () => ({ clientId: centre.kcSubmitClientId, clientSecret: centre.kcSubmitClientSecret })
};

function credentials(kind) {
  if (!CLIENTS[kind]) throw new Error(`unknown centre Keycloak client '${kind}'`);
  return CLIENTS[kind]();
}

/** True when the client's id is set; an empty id is that client off. */
const isConfigured = kind => Boolean(credentials(kind).clientId);

const enc = encodeURIComponent;

/** One instance per process; tests build their own with a fake `fetch`, clock and cache. */
function createKeycloakAdmin({ fetch = (...args) => globalThis.fetch(...args), now = () => Date.now(), cache = new Map() } = {}) {
  const tokens = new Map();

  function failure(op, status, cause) {
    const line = `centre keycloak ${op} failed status=${status}`;
    logger.error(`[demi-api] ${line}`, ...(cause ? [{ error: cause.message, stack: cause.stack }] : []));
    const err = new Error(line, cause ? { cause } : undefined);
    err.status = status;
    return err;
  }

  /** Client-credentials token for 'read', 'manage' or 'submit', cached until 30 s before it expires. */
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
    // The submit token is for EPIC.submit alone; it never goes to the Admin API.
    if (kind === 'submit') throw new Error('centre Keycloak submit client is not for the Admin API');
    if (!isConfigured(kind)) throw new Error(`centre Keycloak ${kind} client is not configured`);
    const url = `${config.keycloakUrl.replace(/\/+$/, '')}/admin/realms/${config.keycloakRealm}${path}`;
    const send = async (fresh) => {
      const token = await clientToken(kind, { fresh });
      try {
        return await fetch(url, {
          method,
          headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          // A redirect means a wrong URL: fail. fetch keeps the bearer token on a same-origin hop and
          // drops it on a cross-origin one, so following would only hide the fault.
          redirect: 'error',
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
    // A 403 here is the realm refusing the service account, never the caller: the caller's own
    // authorization was settled before this call. Naming the grant turns an opaque 403 into the one
    // thing it can be - see src/centre/keycloak-grants.js.
    if (res.status === 403) throw failure(op, 403, missingGrant(kind));
    if (!res.ok) throw failure(op, res.status);
    return res.status === 204 ? null : res.json();
  }

  async function cached(key, load, ms = CACHE_MS) {
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now()) return hit.value;
    const value = await load();
    if (value !== null) {
      // Per-person keys would otherwise pile up for the life of the process.
      for (const [heldKey, held] of cache) if (held.expiresAt <= now()) cache.delete(heldKey);
      cache.set(key, { value, expiresAt: now() + ms });
    }
    return value;
  }

  /** Pages stop at `max` rows, so a full page may mean rows were left out. */
  function warnIfFull(op, rows, max) {
    if (rows.length === max) logger.warn(`[demi-api] centre keycloak ${op} returned ${max} rows, the most asked for; any more are missing`);
    return rows;
  }

  const read = (op, path, options) => adminCall('read', op, path, options);

  /** The groups the user is a direct member of, with attributes (level, display_name, hide_in_centre). */
  const userGroups = async sub => read('user-groups', `/users/${keycloakId('user id', sub)}/groups?briefRepresentation=false`);

  /** `userGroups` kept 60 s per user, for what a person may view. A check that guards a write or a grant uses `userGroups`. */
  const recentUserGroups = async sub => cached(`user-groups:${sub}`, () => userGroups(sub), USER_GROUPS_CACHE_MS);

  /**
   * Call after adding the user to a group or removing them from one. Drops their kept groups on this instance
   * only, and a read already under way can still store the old groups for up to 60 s.
   */
  const forgetUserGroups = (sub) => { cache.delete(`user-groups:${sub}`); };

  /** A top-level app group with `subGroups` holding its children with attributes; cached 300 s. A missing group rejects with status 404. */
  const appGroup = name => cached(`group:${name}`, async () => {
    const group = await read('group', `/group-by-path/${enc(name)}`, { allow404: true });
    // A realm may lack a catalog group, so the miss is the caller's call, not an error line.
    if (!group) throw Object.assign(new Error(`centre keycloak group ${name} not found`), { status: 404 });
    const subGroups = await read('group-children',
      `/groups/${keycloakId('group id', group.id)}/children?briefRepresentation=false&max=${CHILDREN_MAX}`);
    return { ...group, subGroups: warnIfFull('group-children', subGroups, CHILDREN_MAX) };
  });

  /** Users matching `search` on username, name or email; every user when it is empty. */
  const searchUsers = async search => warnIfFull('users', await read('users',
    `/users?max=${USER_SEARCH_MAX}${search ? `&search=${enc(search)}` : ''}`), USER_SEARCH_MAX);

  /** One user by Keycloak id (the same value as their token `sub`), or null; a malformed id is a missing user. */
  const getUser = async id => (isKeycloakId(id) ? read('user', `/users/${id}`, { allow404: true }) : null);

  /** The group's members, cached 60 s. Keycloak pages them 100 at a time unless asked for more. */
  const groupMembers = async groupId => cached(`members:${keycloakId('group id', groupId)}`, async () =>
    warnIfFull('group-members', await read('group-members', `/groups/${groupId}/members?max=${USER_SEARCH_MAX}`), USER_SEARCH_MAX),
  MEMBERS_CACHE_MS);

  /** Drops the cached members of a group; call it after adding or removing a member. */
  const forgetGroupMembers = groupId => { cache.delete(`members:${groupId}`); };

  return {
    clientToken, adminCall, userGroups, recentUserGroups, forgetUserGroups, appGroup, searchUsers, getUser, groupMembers, forgetGroupMembers
  };
}

module.exports = { KEYCLOAK_ID, keycloakId, isConfigured, createKeycloakAdmin, ...createKeycloakAdmin() };
