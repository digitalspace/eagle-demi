'use strict';

// Legacy `/search` Cosmos datasets against a row's own dials: a row whose dial hides the sort field from
// the caller is in neither the page nor the count. The SQL each read sends runs over the rows.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const querystring = require('node:querystring');

const searchController = require('../../src/controllers/search');
const notifications = require('../../src/repositories/notifications');
const cosmos = require('../../src/db/cosmos-nosql');
const { resolveAccess } = require('../../src/helpers/access-sql');
const { makeRes } = require('../../src/http/router');
const { fakeWhereQuery } = require('../helpers/updates-store');

const PUBLIC = ['staff', 'idir', 'public'];
const PROJECT = { id: 'p1', eagleId: 'p1', name: 'Mine', read: PUBLIC };

/** The rows a spec's WHERE and ORDER BY answer, from `fakeWhereQuery` without its mock. */
const matching = (rows, container, spec) =>
  fakeWhereQuery({ mock: { method: (_target, _name, query) => query } }, rows)(container, spec);

/** Cosmos holding `rows` in `container` and one public project; a COUNT is the number of matching rows. */
function store(t, container, rows) {
  const answer = async (asked, spec) => {
    if (asked === 'projects') return [PROJECT];
    if (asked !== container) return [];
    // Every row here is under the readable project, and `evaluate` knows no array parameter or OFFSET.
    const query = spec.query.replace('ARRAY_CONTAINS(@parentIds, c.projectId)', 'IS_DEFINED(c.projectId)')
      .replace(' OFFSET @skip LIMIT @size', '');
    const { items } = await matching(rows, asked, { ...spec, query });
    if (query.startsWith('SELECT VALUE COUNT(1)')) return [items.length];
    return query.startsWith('SELECT DISTINCT VALUE c.projectId') ? items.map(row => row.projectId) : items;
  };
  t.mock.method(cosmos, 'query', async (asked, spec) => ({ items: await answer(asked, spec) }));
  t.mock.method(cosmos, 'queryPage', answer);
}

/** Ids and count of one anonymous `/search` page. */
async function search(qs) {
  const res = makeRes('test');
  await searchController.search(
    { query: querystring.parse(qs), params: {}, headers: {}, header: () => undefined }, res);
  assert.strictEqual(res.statusCode, 200, String(res.body));
  const [{ searchResults, count }] = JSON.parse(res.body);
  return { ids: searchResults.map(row => row._id), count };
}

/** `open` and `dialled`, alike but for the dial on `field`. */
const pair = (field, row) => ['open', 'dialled'].map(id =>
  ({ id, eagleId: id, read: PUBLIC, ...row, ...(id === 'dialled' ? { vis: { [field]: 2 } } : {}) }));

const PERIODS = pair('dateStarted', {
  projectId: 'p1', dateStarted: '2026-01-05', dateCompleted: '2026-02-05', dateAdded: '2026-01-01'
});
const CASES = [
  { name: 'Comment', container: 'comments', qs: 'dataset=Comment&and%5Bperiod%5D=cp1', sort: '-commentId', other: '-dateAdded',
    rows: pair('commentId', { periodId: 'cp1', projectId: 'p1', commentId: 7, dateAdded: '2026-01-01' }) },
  { name: 'CommentPeriod', container: 'commentPeriods', qs: 'dataset=CommentPeriod', sort: '+dateStarted', other: '-dateAdded',
    rows: PERIODS },
  { name: 'CommentPeriod of one project', container: 'commentPeriods', qs: 'dataset=CommentPeriod&project=p1',
    sort: '+dateStarted', other: '-dateAdded', rows: PERIODS },
  { name: 'ProjectNotification', container: 'notifications', qs: 'dataset=ProjectNotification', sort: '-_id', other: '+name',
    rows: pair('notificationReceivedDate', { name: 'Notice', notificationReceivedDate: '2026-01-01' }) },
  { name: 'List', container: 'lists', qs: 'dataset=List', sort: '+name', other: '+listOrder',
    rows: pair('name', { kind: 'List', name: 'Entry', listOrder: 1 }) }
];

const OPEN_ONLY = { ids: ['open'], count: 1 };
const BOTH = { ids: ['open', 'dialled'], count: 2 };

for (const { name, container, qs, sort, other, rows } of CASES) {
  test(`dataset=${name}: a row that dials the sort field`, async (t) => {
    store(t, container, rows);
    assert.deepStrictEqual(await search(qs), OPEN_ONLY, 'the default order');
    assert.deepStrictEqual(await search(`${qs}&sortBy=${encodeURIComponent(sort)}`), OPEN_ONLY, sort);
    assert.deepStrictEqual(await search(`${qs}&sortBy=${encodeURIComponent(other)}`), BOTH, other);
  });
}

test('the native notifications list checks the dial of its default order, in the list and the count', async (t) => {
  store(t, 'notifications', CASES.find(c => c.container === 'notifications').rows);
  const access = resolveAccess({});
  const read = async (opts) => {
    const args = { criteria: [], pageNum: 0, pageSize: 10, ...opts };
    const { nativeRepository } = notifications;
    return { ids: (await nativeRepository.list(access, args)).map(row => row.id), count: await nativeRepository.count(access, args) };
  };
  assert.deepStrictEqual(await read({ parsed: {} }), OPEN_ONLY);
  assert.deepStrictEqual(await read({ orderBy: 'c.name ASC', parsed: { sort: { field: 'name' } } }), BOTH);
});
