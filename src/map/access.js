'use strict';

/**
 * Map entitlements from the caller's Keycloak groups: `MAP/CONSULTATION` (level 1) and `MAP/ADMIN`
 * (level 2) form one ladder. Consultation areas also need an IDIR sign-in; the base map needs neither.
 */

const kc = require('../centre/keycloak-admin');
const { appLevels, canAdminApp } = require('../centre/access-model');
const { resolveAccess } = require('../helpers/access-sql');
const { isIdirSignIn } = require('../helpers/idir');
const { logger } = require('../utils/logger');

const MAP_APP = 'epic_map';
const CONSULTATION_LEVEL = 1;

/** Direct groups of a Keycloak user; none for a key caller, an unconfigured read client or a failed read. */
async function groupsOf(user, { fresh }) {
  const sub = String((user && user.sub) || '');
  if (!kc.KEYCLOAK_ID.test(sub) || !kc.isConfigured('read')) return [];
  try {
    return await (fresh ? kc.userGroups(sub) : kc.recentUserGroups(sub));
  } catch (err) {
    // A failed read hides consultation areas; the base map still loads.
    logger.warn('[demi-api] map access group read failed; no map level', { error: err.message, stack: err.stack });
    return [];
  }
}

/** The group half of the consultation rule; reading the areas also takes an IDIR sign-in. */
const inConsultationGroup = ({ level, admin }) => admin || level >= CONSULTATION_LEVEL;

/**
 * `{ level, consultation, admin }` for the caller. Only `consultation` opens consultation areas. Never rejects.
 * The groups may be 60 s old, which is for viewing only; `fresh` asks Keycloak now.
 */
async function mapAccessOf(req, { fresh = false } = {}) {
  const groups = await groupsOf(req.user, { fresh });
  const entry = appLevels(groups)[MAP_APP];
  const level = entry ? entry.level : 0;
  const admin = canAdminApp(groups, MAP_APP) || resolveAccess(req).roles.includes('sysadmin');
  return { level, consultation: inConsultationGroup({ level, admin }) && isIdirSignIn(req.user), admin };
}

/** Guard for the admin map routes; mount after authMiddleware. */
async function requireMapAdmin(req, res, next) {
  if (!(await mapAccessOf(req, { fresh: true })).admin) {
    return res.status(403).json({ error: 'Forbidden. Only a map admin may do this.' });
  }
  return next();
}

/** `handler` behind requireMapAdmin, so a route registered with authMiddleware alone still refuses. */
const mapAdminOnly = handler => (req, res) => requireMapAdmin(req, res, () => handler(req, res));

module.exports = { CONSULTATION_LEVEL, inConsultationGroup, mapAccessOf, requireMapAdmin, mapAdminOnly };
