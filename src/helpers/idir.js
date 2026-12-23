'use strict';

const isIdirClaim = value => typeof value === 'string' && value.toLowerCase() === 'idir';

/**
 * Did this caller sign in with IDIR? The first claim present decides alone; a missing or unclear one means no.
 * Stricter than centre sign-in (middleware/centre-auth.js), where any one claim or the local user list is enough.
 */
function isIdirSignIn(user) {
  // API keys, gateway subscriptions and the break-glass key have no issuer.
  if (!user || !user.iss) return false;
  if (user.loginSource !== undefined) return isIdirClaim(user.loginSource);
  // A linked IDIR account can put idir_user_guid on a sign-in made another way.
  if (user.identity_provider !== undefined) return isIdirClaim(user.identity_provider);
  // Never preferred_username: eagle-admin-console puts the first name there, which the user sets.
  return typeof user.idir_user_guid === 'string' && user.idir_user_guid.trim() !== '';
}

module.exports = { isIdirSignIn };
