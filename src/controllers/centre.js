'use strict';

/** The eagle-centre launchpad reads, behind centreSession: any IDIR user, no realm role needed. */

const config = require('../config');
const { APPS } = require('../centre/catalog');
const appLogins = require('../repositories/app-logins');
const { canAdmin } = require('../helpers/access-sql');
const { serverError } = require('../helpers/response');

exports.applications = async (req, res) => {
  try {
    // centreSession refuses a token without sub, the key the rows are stored under.
    const rows = await appLogins.listForUser(String(req.user.sub));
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
  const username = String(user.preferred_username || '').toLowerCase();
  return res.json({ username, name: user.name || null, email: user.email || null, capabilities });
};
