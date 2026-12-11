'use strict';

/**
 * A centre user's search columns, default and saved searches, partitioned by the token `sub` as in
 * launchpad-prefs.js. Row `search-view` holds columns and default; each search is row `search:<slug>`.
 */

const cosmos = require('../db/cosmos-nosql');
const userdata = require('./userdata');

const CONTAINER = 'userdata';
const VIEW_ID = 'search-view';
const SEARCH_TYPE = 'search';

const searchId = slug => `${SEARCH_TYPE}:${slug}`;

/** `{columns, defaultSearch}`, empty when the user never saved either. */
async function getView(sub) {
  const row = await userdata.getItem(sub, VIEW_ID);
  return { columns: (row && row.columns) || {}, defaultSearch: (row && row.defaultSearch) || null };
}

// A patch per field, so a column save and a default save at once cannot undo each other.
async function setViewField(sub, path, value, firstRow) {
  const key = String(sub);
  const updatedAt = new Date().toISOString();
  const patch = () => cosmos.patch(CONTAINER, VIEW_ID, key, [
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
      id: VIEW_ID, userId: key, type: VIEW_ID, columns: {}, defaultSearch: null, ...firstRow, updatedAt
    });
  } catch (err) {
    // Another first save won the create; the row exists now.
    if (err.code === 409) return patch();
    throw err;
  }
}

/** `group` must be a search group id: it becomes a JSON path segment. */
const saveColumns = (sub, group, columns) =>
  setViewField(sub, `/columns/${group}`, columns, { columns: { [group]: columns } });

const saveDefault = (sub, slug) => setViewField(sub, '/defaultSearch', slug, { defaultSearch: slug });

/**
 * Points the default at `to` only while it still names `from`, so a default chosen meanwhile stays.
 * `from` is a checked slug (`[a-z0-9-]`), safe inside the condition.
 */
async function moveDefault(sub, from, to) {
  try {
    await cosmos.patch(CONTAINER, VIEW_ID, String(sub), [{ op: 'set', path: '/defaultSearch', value: to }],
      `FROM c WHERE c.defaultSearch = '${from}'`);
  } catch (err) {
    // 412: the default names another search; 404: no view row, so no default.
    if (err.code !== 412 && err.code !== 404) throw err;
  }
}

async function listSearches(sub) {
  return (await userdata.listAll(sub)).filter(row => row.type === SEARCH_TYPE);
}

const getSearch = (sub, slug) => userdata.getItem(sub, searchId(slug));

const countSearches = sub => userdata.countByType(sub, SEARCH_TYPE);

/** Throws Cosmos's 409 when the slug is taken, so a racing save never overwrites a row. */
async function createSearch(sub, { slug, name, params, pinned, savedAt }) {
  const saved = await cosmos.create(CONTAINER, {
    id: searchId(slug), userId: String(sub), type: SEARCH_TYPE, slug, name, params, pinned, savedAt
  });
  if (!saved) throw new Error('userdata container not configured');
  return saved;
}

/** Sets only the fields given, so `pinned` survives a re-save and `params` a rename. */
async function patchSearch(sub, slug, fields) {
  const operations = Object.entries(fields).map(([field, value]) => ({ op: 'set', path: `/${field}`, value }));
  const saved = await cosmos.patch(CONTAINER, searchId(slug), String(sub), operations);
  if (!saved) throw new Error('userdata container not configured');
  return saved;
}

const removeSearch = (sub, slug) => userdata.remove(sub, searchId(slug));

module.exports = {
  getView, saveColumns, saveDefault, moveDefault,
  listSearches, getSearch, countSearches, createSearch, patchSearch, removeSearch
};
