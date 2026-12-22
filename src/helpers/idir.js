'use strict';

const isIdirClaim = value => typeof value === 'string' && value.toLowerCase() === 'idir';

/**
 * Did this caller sign in with IDIR? A missing or unclear claim means no. Stricter than centre sign-in
 * (middleware/centre-auth.js): `loginSource` decides alone when present, and local test users never count.
 */
function isIdirSignIn(user) {
  // API keys, gateway subscriptions and the break-glass key have no issuer.
  if (!user || !user.iss) return false;
  if (user.loginSource !== undefined) return isIdirClaim(user.loginSource);
  // Never preferred_username: eagle-admin-console puts the first name there, which the user sets.
  return isIdirClaim(user.identity_provider) || (typeof user.idir_user_guid === 'string' && user.idir_user_guid.trim() !== '');
}

module.exports = { isIdirSignIn };
