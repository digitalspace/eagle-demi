'use strict';

// `lists` rows against their own dials: a row whose dial hides the ordered or filtered field from the
// caller is in neither the list nor its count. The SQL each read sends runs over the rows.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const querystring = require('node:querystring');

const lists = require('../../src/repositories/lists');
const { getOrganizations } = require('../../src/controllers/native/organizations');
const { orderDials } = require('../../src/repositories/_sql');
const { resolveAccess } = require('../../src/helpers/access-sql');
const { makeRes } = require('../../src/http/router');
const { fakeWhereQuery } = require('../helpers/updates-store');

const STAFF_USER = { realm_access: { roles: ['staff'] } };
const ANON = resolveAccess({});
const STAFF = resolveAccess({ user: STAFF_USER });

const org = (id, vis) => ({
  id, kind: 'Organization', name: `Org ${id}`, companyType: 'Proponent', read: ['staff', 'idir', 'public'],
  ...(vis ? { vis } : {})
});

/** `fakeWhereQuery`, with a COUNT answered as the number of rows its WHERE matched. */
function countingQuery(t, rows) {
  const method = (target, name, matched) => t.mock.method(target, name, async (container, spec) => {
    const { items } = await matched(container, spec);
    return { items: spec.query.startsWith('SELECT VALUE COUNT(1)') ? [items.length] : items };
  });
  return fakeWhereQuery({ mock: { method } }, rows);
}

/** Ids and count of one compat read, both given the same options as `/search` gives them. */
async function compat(access, opts) {
  const [rows, count] = await Promise.all([
    lists.listByKind('Organization', access, opts), lists.countByKind('Organization', access, opts)
  ]);
  return { ids: rows.map(row => row.id), count };
}

/** Ids and `x-total-count` of one `GET /organizations`. */
async function native(qs, user) {
  const res = makeRes('test');
  await getOrganizations({
    query: querystring.parse(`${qs}&count=true`), params: {}, headers: {}, header: () => undefined, user
  }, res);
  assert.strictEqual(res.statusCode, 200, String(res.body));
  return { ids: JSON.parse(res.body).map(row => row.id), count: Number(res.headers['x-total-count']) };
}

const OPEN_ONLY = { ids: ['a'], count: 1 };
const BOTH = { ids: ['a', 'b'], count: 2 };

test('orderDials checks every field the fragment names, and none without one', () => {
  assert.deepStrictEqual(orderDials(ANON, 'c.name ASC, c.type DESC').map(c => c.clause), [
    '(NOT IS_DEFINED(c.vis["name"]) OR c.vis["name"] >= 4)',
    '(NOT IS_DEFINED(c.vis["type"]) OR c.vis["type"] >= 4)'
  ]);
  assert.deepStrictEqual(orderDials(ANON, undefined), []);
});

test('an organization whose dial hides the name', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const rows = [org('a'), org('b', { name: 2 })];

  for (const [label, opts] of [['the default list', {}], ['sortBy=+name', { sortBy: '+name' }]]) {
    await t.test(`${label} and its count leave it out for an anonymous caller only`, async (t) => {
      countingQuery(t, rows);
      assert.deepStrictEqual(await compat(ANON, opts), OPEN_ONLY);
      assert.deepStrictEqual(await compat(STAFF, opts), BOTH);
    });
  }

  await t.test('a sort on another field brings it back', async (t) => {
    countingQuery(t, rows);
    assert.deepStrictEqual(await compat(ANON, { sortBy: '+companyType' }), BOTH);
  });

  await t.test('GET /organizations with no sort leaves it out for an anonymous caller only', async (t) => {
    countingQuery(t, rows);
    assert.deepStrictEqual(await native(''), OPEN_ONLY);
    assert.deepStrictEqual(await native('', STAFF_USER), BOTH);
  });

  await t.test('GET /organizations sorted on another field brings it back', async (t) => {
    countingQuery(t, rows);
    assert.deepStrictEqual(await native('sort=companyType'), BOTH);
  });
});

test('companyType= does not match a row whose dial hides companyType', async (t) => {
  countingQuery(t, [org('a'), org('b', { companyType: 2 })]);
  const opts = { companyType: 'Proponent' };
  assert.deepStrictEqual(await compat(ANON, opts), OPEN_ONLY);
  assert.deepStrictEqual(await compat(STAFF, opts), BOTH);
});
