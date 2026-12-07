'use strict';

/**
 * eagle-centre access requests: partition `/appName`, `userId` = the requester's Keycloak sub. The
 * pending row has a fixed id per app and user, so a partition holds at most one pending request each.
 */

const crypto = require('node:crypto');
const cosmos = require('../db/cosmos-nosql');

const CONTAINER = 'accessRequests';

const STATUS = Object.freeze({ PENDING: 'PENDING', APPROVED: 'APPROVED', REJECTED: 'REJECTED' });

// The app is in the id as well as the partition, so an id alone names one request.
const pendingId = (appName, userId) => `pending:${appName}:${userId}`;

const notConfigured = () => new Error('accessRequests container not configured');

const findPending = (appName, userId) =>
  cosmos.readItem(CONTAINER, pendingId(appName, userId), String(appName));

/**
 * The user's pending request for the app, made when there is none. `created` is false when one was
 * already there, including one a concurrent call wrote first.
 */
async function createPending({ appName, userId, username }) {
  const row = {
    id: pendingId(appName, userId),
    appName: String(appName),
    userId: String(userId),
    username: username ? String(username) : '',
    status: STATUS.PENDING,
    createdAt: new Date().toISOString()
  };
  try {
    const saved = await cosmos.create(CONTAINER, row);
    if (!saved) throw notConfigured();
    return { request: cosmos.stripInternals(saved), created: true };
  } catch (err) {
    if (err.code !== 409) throw err;
    const existing = await findPending(appName, userId);
    if (!existing) throw err;
    return { request: existing, created: false };
  }
}

/** One request by id; `appName` makes it a point read, without it the read crosses partitions. */
function findById(id, appName) {
  if (appName) return cosmos.readItem(CONTAINER, id, String(appName));
  return cosmos.queryFirst(CONTAINER, { query: 'SELECT * FROM c WHERE c.id = @id', parameters: [{ name: '@id', value: String(id) }] });
}

/** Requests matching every filter given, newest first. */
async function list({ appName, status, userId } = {}) {
  const where = [];
  const parameters = [];
  for (const [field, value] of [['appName', appName], ['status', status], ['userId', userId]]) {
    if (value === undefined || value === null || value === '') continue;
    where.push(`c.${field} = @${field}`);
    parameters.push({ name: `@${field}`, value: String(value) });
  }
  const { items } = await cosmos.query(CONTAINER, {
    query: `SELECT * FROM c${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY c.createdAt DESC`,
    parameters
  }, appName ? { partitionKey: String(appName) } : {});
  return items;
}

/**
 * Writes the decided copy (new uuid id) and deletes the pending row in one transactional batch, so a
 * request is never both pending and decided. A second decision fails on the delete: `statusCode` 404.
 */
async function decide(pending, { status, decidedBy }) {
  if (status !== STATUS.APPROVED && status !== STATUS.REJECTED) throw new Error(`a decision is APPROVED or REJECTED, not '${status}'`);
  if (!pending || pending.status !== STATUS.PENDING) throw new Error('only a pending request can be decided');
  const { _etag, ...fields } = pending;
  const decided = { ...fields, id: crypto.randomUUID(), status, decidedAt: new Date().toISOString(), decidedBy: String(decidedBy) };
  await createAndDelete('decision', decided, pending.id);
  return decided;
}

/**
 * Undoes `decide`: writes the pending row back and deletes the decided copy in one batch. It fails with
 * `statusCode` when that copy is gone or a new pending row already exists, and then changes nothing.
 */
async function reopen(decided, pending) {
  const { _etag, ...fields } = pending;
  await createAndDelete('reopen', { ...fields, status: STATUS.PENDING }, decided.id);
}

async function createAndDelete(what, row, deleteId) {
  const container = cosmos.getContainer(CONTAINER);
  if (!container) throw notConfigured();
  const { result = [] } = await container.items.batch([
    { operationType: 'Create', resourceBody: row },
    { operationType: 'Delete', id: deleteId }
  ], row.appName);
  // The batch is all or nothing: the failing operation carries its own code, the rest 424.
  const failed = result.find(op => op.statusCode >= 400 && op.statusCode !== 424) || result.find(op => op.statusCode >= 400);
  if (failed) {
    throw Object.assign(new Error(`access request ${what} failed status=${failed.statusCode}`), { statusCode: failed.statusCode });
  }
}

module.exports = { STATUS, pendingId, findPending, createPending, findById, list, decide, reopen };
