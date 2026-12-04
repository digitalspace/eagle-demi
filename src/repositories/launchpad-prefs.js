'use strict';

/**
 * A centre user's launchpad order and bookmarks: one `userdata` row, id `launchpad`, partitioned by
 * the token `sub`. Not preferred_username, which eagle-admin-console fills with the first name.
 */

const cosmos = require('../db/cosmos-nosql');
const userdata = require('./userdata');

const CONTAINER = 'userdata';
const ID = 'launchpad';

/** `{order, bookmarks}` for the user, empty when they never saved either. */
async function get(sub) {
  const row = await userdata.getItem(sub, ID);
  return { order: (row && row.order) || [], bookmarks: (row && row.bookmarks) || {} };
}

// A patch per field, so an order save and a bookmark save at once cannot undo each other.
async function setField(sub, path, value, firstRow) {
  const key = String(sub);
  const updatedAt = new Date().toISOString();
  const patch = () => cosmos.patch(CONTAINER, ID, key, [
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
    return await cosmos.create(CONTAINER, {
      id: ID, userId: key, type: 'launchpad', order: [], bookmarks: {}, ...firstRow, updatedAt
    });
  } catch (err) {
    // Another first save won the create; the row exists now.
    if (err.code === 409) return patch();
    throw err;
  }
}

const saveOrder = (sub, order) => setField(sub, '/order', order, { order });

/** `app` must be a catalog name: it becomes a JSON path segment. */
const saveBookmarks = (sub, app, bookmarks) =>
  setField(sub, `/bookmarks/${app}`, bookmarks, { bookmarks: { [app]: bookmarks } });

module.exports = { get, saveOrder, saveBookmarks };
