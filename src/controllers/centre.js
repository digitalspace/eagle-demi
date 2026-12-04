'use strict';

/** The eagle-centre launchpad reads, behind centreSession: any IDIR user, no realm role needed. */

const config = require('../config');
const { APPS } = require('../centre/catalog');
const appLogins = require('../repositories/app-logins');
const { canAdmin } = require('../helpers/access-sql');
const { serverError } = require('../helpers/response');

const userKey = (user) => String(user.preferred_username || '').toLowerCase();

exports.applications = async (req, res) => {
  const userId = userKey(req.user);
  try {
    // A token with no username would read the shared '' partition, so it gets no history.
    const rows = userId ? await appLogins.listForUser(userId) : [];
    const lastLogin = new Map(rows.map(row => [row.appName, row.lastLoginTime]));
    return res.json(APPS.filter(app => app.active).map(app => ({
      name: app.name,
      title: app.title,
      description: app.description,
      launchUrl: app.launchUrls[config.environmentName] || null,
      lastAccessed: lastLogin.get(app.name) || null,
      // No group lookup yet, so nobody's access level is known.
      access: 'unknown'
    })));
  } catch (err) {
    return serverError(res, err, '[demi-api] centre applications failed');
  }
};

exports.me = (req, res) => {
  const user = req.user;
  const roles = (user.realm_access && user.realm_access.roles) || [];
  const capabilities = [];
  if (canAdmin(roles)) capabilities.push('ops');
  if (roles.includes('sysadmin')) capabilities.push('eagle-admin');
  return res.json({ username: userKey(user), name: user.name || null, email: user.email || null, capabilities });
};
