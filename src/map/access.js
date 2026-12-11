'use strict';

/**
 * Map entitlements from the caller's Keycloak groups: `MAP/CONSULTATION` (level 1) and `MAP/ADMIN`
 * (level 2) form one ladder. The base map needs no group, so only map routes that gate on these read them.
 */

const kc = require('../centre/keycloak-admin');
const { appLevels, canAdminApp } = require('../centre/access-model');
const { resolveAccess } = require('../helpers/access-sql');
const { logger } = require('../utils/logger');

const MAP_APP = 'epic_map';
const CONSULTATION_LEVEL = 1;

/** Direct groups of a Keycloak user; none for a key caller, an unconfigured read client or a failed read. */
async function groupsOf(user) {
  const sub = String((user && user.sub) || '');
  if (!kc.KEYCLOAK_ID.test(sub) || !kc.isConfigured('read')) return [];
  try {
    return await kc.userGroups(sub);
  } catch (err) {
    // A failed read hides consultation areas; the base map still loads.
    logger.warn('[demi-api] map access group read failed; no map level', { error: err.message, stack: err.stack });
    return [];
  }
}

/** `{ level, consultation, admin }` for the caller. Never rejects. */
async function mapAccessOf(req) {
  const groups = await groupsOf(req.user);
  const entry = appLevels(groups)[MAP_APP];
  const level = entry ? entry.level : 0;
  const admin = canAdminApp(groups, MAP_APP) || resolveAccess(req).roles.includes('sysadmin');
  return { level, consultation: admin || level >= CONSULTATION_LEVEL, admin };
}

/** Guard for the admin map routes; mount after authMiddleware. */
async function requireMapAdmin(req, res, next) {
  if (!(await mapAccessOf(req)).admin) {
    return res.status(403).json({ error: 'Forbidden. Only a map admin may do this.' });
  }
  return next();
}

/** `handler` behind requireMapAdmin, so a route registered with authMiddleware alone still refuses. */
const mapAdminOnly = handler => (req, res) => requireMapAdmin(req, res, () => handler(req, res));

module.exports = { mapAccessOf, requireMapAdmin, mapAdminOnly };
