'use strict';

/**
 * Last-accessed ingest, the contract of centre-api's POST /api/eao-analytics. Mounted behind
 * centreIngest (POST) and authMiddleware + requireRole('sysadmin') (GET).
 */

const appLogins = require('../repositories/app-logins');
const { logRefusal } = require('../middleware/centre-auth');
const { sendError, serverError } = require('../helpers/response');
const { logger } = require('../utils/logger');

// Names as centre-api seeds them, plus eagle_centre. The centre catalog replaces this list.
const APP_NAMES = Object.freeze([
  'condition_repository', 'epic_compliance', 'document_search', 'epic_track', 'epic_public',
  'epic_submit', 'epic_engage', 'intranet', 'epic_centre', 'eagle_centre'
]);

exports.APP_NAMES = APP_NAMES;

const view = (row) => ({ userId: row.userId, appName: row.appName, lastLoginTime: row.lastLoginTime });

exports.recordLogin = async (req, res) => {
  const { user_auth_guid: claimed, app_name: appName } = req.body || {};
  const user = req.user;

  if (!APP_NAMES.includes(appName)) {
    logRefusal('centreIngest', user, 'unknown-app');
    return sendError(res, 'app_name is not a known application.', 400);
  }
  if (typeof claimed !== 'string' || claimed === '') {
    logRefusal('centreIngest', user, 'user-mismatch');
    return sendError(res, 'user_auth_guid is required.', 400);
  }
  // Either value, as centre-api accepts; the row is keyed on the username whichever was sent.
  if (!user.preferred_username || (claimed !== user.preferred_username && claimed !== user.sub)) {
    logRefusal('centreIngest', user, 'user-mismatch');
    return sendError(res, 'user_auth_guid is not the signed-in user.', 403);
  }

  const userId = String(user.preferred_username).toLowerCase();
  try {
    const saved = await appLogins.upsert(userId, appName);
    logger.debug(`[demi-api] centre login recorded ${userId} app=${appName}`);
    return res.status(201).json(view(saved));
  } catch (err) {
    return serverError(res, err, '[demi-api] eao-analytics upsert failed');
  }
};

exports.listLogins = async (req, res) => {
  try {
    return res.json((await appLogins.listAll()).map(view));
  } catch (err) {
    return serverError(res, err, '[demi-api] eao-analytics list failed');
  }
};
