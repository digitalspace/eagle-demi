'use strict';

/**
 * Who a centre access audit row names. Names and emails come from Keycloak at the time of the action,
 * never from the token, whose preferred_username is a first name the user can change.
 */

const keycloakAdmin = require('./keycloak-admin');

/** "First Last" from Keycloak, or '' when the account has neither. */
const personName = user => [user.firstName, user.lastName].filter(Boolean).join(' ');

/** `{name, email}` of a Keycloak user; a part Keycloak lacks is left out. */
function personDetail(user) {
  const name = personName(user);
  return { ...(name ? { name } : {}), ...(user.email ? { email: user.email } : {}) };
}

/** The acting admin's name and email. Never rejects: a failed lookup leaves both out. */
async function actorDetail(sub) {
  try {
    const user = await keycloakAdmin.getUser(sub);
    if (!user) return {};
    const { name, email } = personDetail(user);
    return { ...(name ? { actorName: name } : {}), ...(email ? { actorEmail: email } : {}) };
  } catch {
    // keycloak-admin logged it.
    return {};
  }
}

/** The changed account's name, email and username. */
function targetDetail(user) {
  const { name, email } = personDetail(user);
  return {
    ...(name ? { targetName: name } : {}),
    ...(email ? { targetEmail: email } : {}),
    ...(user.username ? { username: user.username } : {})
  };
}

/** `{status, reason}` for a failure row; reason is a fixed code the access log can show. */
function failureDetail(err) {
  const status = err.status || err.statusCode || 0;
  let reason = 'keycloak-refused';
  if (status === 409 || err.lostLevel) reason = 'conflict';
  else if (status === 404) reason = 'not-found';
  else if (status === 0 || status >= 500) reason = 'keycloak-unavailable';
  return { status, reason };
}

module.exports = { personName, personDetail, actorDetail, targetDetail, failureDetail };
