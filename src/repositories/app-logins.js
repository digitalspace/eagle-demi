'use strict';

/**
 * Last login per user and app: partition `/userId` (lower-cased preferred_username), id = app name,
 * so a repeat login overwrites its row instead of adding one.
 */

const cosmos = require('../db/cosmos-nosql');

const CONTAINER = 'appLogins';

/** Throws when no container is configured, so an unsaved row never looks stored. */
async function upsert(userId, appName) {
  const saved = await cosmos.upsert(CONTAINER, {
    id: String(appName),
    userId: String(userId),
    appName: String(appName),
    lastLoginTime: new Date().toISOString()
  });
  if (!saved) throw new Error('appLogins container not configured');
  return saved;
}

async function listForUser(userId) {
  const { items } = await cosmos.query(CONTAINER, {
    query: 'SELECT * FROM c WHERE c.userId = @user',
    parameters: [{ name: '@user', value: String(userId) }]
  }, { partitionKey: String(userId) });
  return items;
}

/** Every user's rows, cross-partition: the admin read behind GET /eao-analytics. */
async function listAll() {
  const { items } = await cosmos.query(CONTAINER, { query: 'SELECT * FROM c', parameters: [] });
  return items;
}

module.exports = { upsert, listForUser, listAll };
