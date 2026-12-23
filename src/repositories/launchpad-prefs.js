'use strict';

/**
 * A centre user's launchpad order and bookmarks: one `userdata` row, id `launchpad`, partitioned by
 * the token `sub`. Not preferred_username, which eagle-admin-console fills with the first name.
 */

const userdata = require('./userdata');

const ID = 'launchpad';

/** `{order, bookmarks}` for the user, empty when they never saved either. */
async function get(sub) {
  const row = await userdata.getItem(sub, ID);
  return { order: (row && row.order) || [], bookmarks: (row && row.bookmarks) || {} };
}

const setField = (sub, path, value, fields) =>
  userdata.setField(sub, ID, path, value, { type: ID, order: [], bookmarks: {}, ...fields });

const saveOrder = (sub, order) => setField(sub, '/order', order, { order });

/** `app` must be a catalog name: it becomes a JSON path segment. */
const saveBookmarks = (sub, app, bookmarks) =>
  setField(sub, `/bookmarks/${app}`, bookmarks, { bookmarks: { [app]: bookmarks } });

module.exports = { get, saveOrder, saveBookmarks };
