'use strict';

/**
 * Guards for the centre routes. centreSession: an allowed client and an IDIR login, no realm role.
 * centreIngest (POST /eao-analytics only): a DEMI_CENTRE_CLIENTS client, the extra audiences, IDIR.
 */

const config = require('../config');
const { authenticate } = require('../helpers/auth');
const { sendError } = require('../helpers/response');
const { logger } = require('../utils/logger');

/** One warn line per refusal. Names and client id only, never token content. */
function logRefusal(guard, claims, reason) {
  const user = (claims && claims.preferred_username) || 'unknown';
  const sub = (claims && claims.sub) || 'unknown';
  const azp = (claims && (claims.azp || claims.client_id)) || 'unknown';
  logger.warn(`[demi-api] centre ${guard} refused ${user} sub=${sub} reason=${reason} azp=${azp}`);
}

function isIdir(user) {
  // API keys and the break-glass key have no issuer; only a Keycloak login can be IDIR.
  if (!user.iss) return false;
  const is = (claim) => String(claim || '').toLowerCase() === 'idir';
  const username = String(user.preferred_username || '').toLowerCase();
  // loginSource first, as centre-api reads it. Local users are listed by sub: eagle-admin-console
  // puts the first name in preferred_username.
  return is(user.loginSource) || is(user.identity_provider) || Boolean(user.idir_user_guid) ||
    username.endsWith('@idir') || config.centreLocalUsers.includes(String(user.sub || '').toLowerCase());
}

function guard(name, opts) {
  return (req, res, next) => {
    if (!config.centreEnabled) {
      logRefusal(name, null, 'disabled');
      return res.status(404).json({ error: 'Endpoint not found.' });
    }
    authenticate(
      req,
      (user) => {
        if (!isIdir(user)) {
          logRefusal(name, user, 'not-idir');
          return res.status(403).json({ error: 'Forbidden. An IDIR login is required.' });
        }
        // sub is the centre user key; without it a login cannot be told apart from another.
        if (!user.sub) {
          logRefusal(name, user, 'no-sub');
          return res.status(403).json({ error: 'Forbidden. The token names no user id.' });
        }
        req.user = user;
        return next();
      },
      (status, error, refusal) => {
        if (refusal) logRefusal(name, refusal.claims, refusal.reason);
        return res.status(status).json({ error });
      },
      opts()
    );
  };
}

const centreSession = guard('centreSession', () => ({ clients: config.allowedClients }));

const ingest = guard('centreIngest', () => ({ clients: config.centreClients, audiences: config.centreAudiences }));

function centreIngest(req, res, next) {
  // An empty list would fall back to admitting every client (isAllowedClient), so it is a 503.
  if (config.centreEnabled && config.centreClients.length === 0) return sendError(res, 'not configured', 503);
  return ingest(req, res, next);
}

module.exports = { centreSession, centreIngest, logRefusal };
