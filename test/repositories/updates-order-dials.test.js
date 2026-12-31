'use strict';

// `updates` rows against their own dials: a row whose dial hides the field the query orders by is in neither
// the page nor the count. Asked through both routes; the SQL each read sends runs over the rows.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const querystring = require('node:querystring');

const searchController = require('../../src/controllers/search');
const { getUpdates } = require('../../src/controllers/native/updates');
const aiSearch = require('../../src/search/ai-search');
const config = require('../../src/config');
const { makeRes } = require('../../src/http/router');
const { fakeWhereQuery } = require('../helpers/updates-store');

const STAFF_USER = { realm_access: { roles: ['staff'] } };

const row = (id, vis) => ({
  id, eagleId: id, headline: `Update ${id}`, type: 'News', status: 'published', read: ['staff', 'idir', 'public'],
  dateAdded: '2026-01-01T00:00:00.000Z', publishDate: '2026-01-02T00:00:00.000Z', ...(vis ? { vis } : {})
});

/**
 * Cosmos holding `rows` in `updates` and nothing else; a COUNT is the number of rows its WHERE matched.
 * The keyword index ranks every row.
 */
function store(t, rows) {
  const method = (target, name, matched) => t.mock.method(target, name, async (container, spec) => {
    if (container !== 'updates') return { items: [] };
    // `fakeWhereQuery` knows no IN on a plain field.
    const query = spec.query.replace(/c\.id IN \(([^)]+)\)/,
      (_, names) => `(${names.split(', ').map(param => `c.id = ${param}`).join(' OR ')})`);
    const { items } = await matched(container, { ...spec, query });
    return { items: query.startsWith('SELECT VALUE COUNT(1)') ? [items.length] : items };
  });
  fakeWhereQuery({ mock: { method } }, rows);
  t.mock.method(aiSearch, 'searchActivities', async () => ({ count: rows.length, items: rows.map(({ id }) => ({ id })) }));
}

async function call(handler, qs, user) {
  const res = makeRes('test');
  await handler({ query: querystring.parse(qs), params: {}, headers: {}, header: () => undefined, user }, res);
  assert.strictEqual(res.statusCode, 200, String(res.body));
  return { body: JSON.parse(res.body), headers: res.headers };
}

/** Ids and count of one `/search?dataset=RecentActivity` page. */
async function legacy(qs, user) {
  const { body: [{ searchResults, count }] } = await call(searchController.search, `dataset=RecentActivity&${qs}`, user);
  return { ids: searchResults.map(item => item._id).sort(), count };
}

/** Ids and `x-total-count` of one `GET /updates`. */
async function native(qs, user) {
  const { body, headers } = await call(getUpdates, `count=true&${qs}`, user);
  return { ids: body.map(item => item.id).sort(), count: Number(headers['x-total-count']) };
}

const OPEN_ONLY = { ids: ['a'], count: 1 };
const BOTH = { ids: ['a', 'b'], count: 2 };

const HIDES_ADDED = [row('a'), row('b', { dateAdded: 2 })];
const HIDES_PUBLISHED = [row('a'), row('b', { publishDate: 2 })];

const CASES = [
  { name: '/search in the default order', read: legacy, qs: '', rows: HIDES_ADDED, anonymous: OPEN_ONLY },
  { name: '/search by publishDate, run on dateAdded', read: legacy, qs: 'sortBy=-publishDate', rows: HIDES_ADDED, anonymous: OPEN_ONLY },
  { name: '/search by publishDate, run on dateAdded, with publishDate dialled',
    read: legacy, qs: 'sortBy=-publishDate', rows: HIDES_PUBLISHED, anonymous: BOTH },
  { name: '/search by publishDate after the backfill', read: legacy, qs: 'sortBy=-publishDate', backfilled: true,
    rows: HIDES_PUBLISHED, anonymous: OPEN_ONLY },
  { name: '/search by another field', read: legacy, qs: 'sortBy=%2Bheadline', rows: HIDES_ADDED, anonymous: BOTH },
  { name: 'GET /updates in the default order', read: native, qs: '', rows: HIDES_ADDED, anonymous: OPEN_ONLY },
  { name: 'GET /updates by publishDate, run on dateAdded', read: native, qs: 'sort=-publishDate', rows: HIDES_ADDED, anonymous: OPEN_ONLY },
  { name: 'GET /updates by another field', read: native, qs: 'sort=headline', rows: HIDES_ADDED, anonymous: BOTH },
  { name: 'GET /updates by keyword rank', read: native, qs: 'q=update', rows: HIDES_ADDED, anonymous: BOTH }
];

for (const { name, read, qs, backfilled = false, rows, anonymous } of CASES) {
  test(`${name}: the page and the count check the dial of the field ordered by`, async (t) => {
    const flag = config.updatesPublishDateFallback;
    t.after(() => { config.updatesPublishDateFallback = flag; });
    config.updatesPublishDateFallback = !backfilled;
    store(t, rows);
    assert.deepStrictEqual(await read(qs), anonymous, 'anonymous');
    assert.deepStrictEqual(await read(qs, STAFF_USER), BOTH, 'staff');
  });
}
