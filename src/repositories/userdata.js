'use strict';

/**
 * Partitioned by `/userId`, id `<type>:<key>`, so a new stored type is a new id prefix, not a new
 * container. The partition is the IDIR username for the GET /me/data rows and the token `sub` for
 * centre and map rows.
 */

const cosmos = require('../db/cosmos-nosql');

const CONTAINER = 'userdata';

/** Point read within one owner's partition. Returns null on 404. */
async function getItem(userId, id) {
  return cosmos.readItem(CONTAINER, String(id), String(userId));
}

/** One owner's rows of every type — the single read behind GET /me/data. */
async function listAll(userId) {
  const { items } = await cosmos.query(CONTAINER, {
    query: 'SELECT * FROM c WHERE c.userId = @me',
    parameters: [{ name: '@me', value: String(userId) }]
  }, { partitionKey: String(userId) });
  return items || [];
}

async function countByType(userId, type) {
  const count = await cosmos.queryValue(CONTAINER, {
    query: 'SELECT VALUE COUNT(1) FROM c WHERE c.userId = @me AND c.type = @type',
    parameters: [
      { name: '@me', value: String(userId) },
      { name: '@type', value: String(type) }
    ]
  }, { partitionKey: String(userId) });
  return count || 0;
}

/**
 * `userId` comes from the argument, so a record body never carries its own owner. Throws when no
 * container is configured, so an unsaved row never looks stored.
 */
async function put(userId, record) {
  const saved = await cosmos.upsert(CONTAINER, { ...record, userId: String(userId) });
  if (!saved) throw new Error('userdata container not configured');
  return saved;
}

/**
 * Sets one field of row `id` by patch, so two saves of different fields at once cannot undo each
 * other. The first save creates the row from `firstRow`.
 */
async function setField(userId, id, path, value, firstRow) {
  const key = String(userId);
  const updatedAt = new Date().toISOString();
  const patch = () => cosmos.patch(CONTAINER, id, key, [
    { op: 'set', path, value },
    { op: 'set', path: '/updatedAt', value: updatedAt }
  ]);
  try {
    const saved = await patch();
    if (!saved) throw new Error('userdata container not configured');
    return saved;
  } catch (err) {
    if (err.code !== 404) throw err;
  }
  try {
    return await cosmos.create(CONTAINER, { id, userId: key, ...firstRow, updatedAt });
  } catch (err) {
    // Another first save won the create; the row exists now.
    if (err.code === 409) return patch();
    throw err;
  }
}

/** Creates row `record.id`; throws 409 when it exists. */
async function create(userId, record) {
  const saved = await cosmos.create(CONTAINER, { ...record, userId: String(userId) });
  if (!saved) throw new Error('userdata container not configured');
  return saved;
}

/** Replaces row `record.id` only at revision `etag`; throws 412 when it moved, 404 when it is gone. */
async function replace(userId, record, etag) {
  const key = String(userId);
  const saved = await cosmos.replace(CONTAINER, record.id, key, { ...record, userId: key }, etag);
  if (!saved) throw new Error('userdata container not configured');
  return saved;
}

/** `cosmos.remove` already returns false on 404; passed through as-is. */
async function remove(userId, id) {
  return cosmos.remove(CONTAINER, String(id), String(userId));
}

module.exports = {
  CONTAINER,
  getItem,
  listAll,
  countByType,
  put,
  create,
  replace,
  setField,
  remove
};
