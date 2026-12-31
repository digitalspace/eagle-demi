'use strict';

// Document lists against a document's own dials: a row whose dial hides a searched or sorted field from
// the caller is left out by the index itself, so the page, the order and the count agree.

process.env.NODE_ENV = 'test';
// Set before ai-search reads it: with no endpoint every document search throws before any request.
process.env.SEARCH_ENDPOINT = 'https://demi-search-test.search.windows.net';

const test = require('node:test');
const assert = require('node:assert');
const querystring = require('node:querystring');

const searchController = require('../../src/controllers/search');
const documentController = require('../../src/controllers/nosql/document');
const { documentIndexRow } = require('../../src/search/document-query');
const { forgetParents } = require('../../src/repositories/parent-gate');
const cosmos = require('../../src/db/cosmos-nosql');
const { makeRes } = require('../../src/http/router');
const { captureFetch, stubToken } = require('../helpers/capture-fetch');
const { evaluate } = require('../helpers/updates-store');

stubToken();

const STAFF = { realm_access: { roles: ['staff'] } };
const doc = (id, vis) => ({
  id, projectId: 'p1', displayName: `Report ${id}`, documentFileName: `${id}.pdf`, description: 'river',
  read: ['staff', 'idir', 'public'], ...(vis ? { vis } : {})
});
const ROWS = [doc('open'), doc('dialled', { displayName: 2 })];

/**
 * The search service: the documents index holds `ROWS` as the data source projects them and honours the
 * filter's `searchVis ge <n>`; every other index is empty. Returns a reader of the documents requests.
 */
function searchService(t) {
  const isDocuments = ({ url }) => String(url).includes('/indexes/documents/');
  const calls = captureFetch(t, (i) => {
    if (!isDocuments(calls[i])) return { json: { '@odata.count': 0, value: [] } };
    const { filter, top } = calls[i].body;
    const floor = /searchVis ge (\d)/.exec(filter || '');
    const rows = ROWS.map(documentIndexRow).filter(row => !floor || row.searchVis >= Number(floor[1]));
    return { json: { '@odata.count': rows.length, value: rows.slice(0, top) } };
  });
  return () => calls.filter(isDocuments).map(call => call.body);
}

/** Cosmos: `documents` answers `ROWS` through the WHERE it is sent; no parent is hidden. */
function cosmosStore(t) {
  t.mock.method(cosmos, 'queryPage', async () => []);
  t.mock.method(cosmos, 'query', async (container, spec) => {
    if (container !== 'documents') return { items: [] };
    // `evaluate` has no scalar IN.
    const where = /^SELECT .+? FROM c WHERE (.+)$/s.exec(spec.query)[1]
      .replace(/c\.(\w+) IN \(([^)]*)\)/g, (_, field, names) =>
        `(${names.split(', ').map(name => `c.${field} = ${name}`).join(' OR ')})`);
    const params = Object.fromEntries(spec.parameters.map(p => [p.name, p.value]));
    return { items: structuredClone(ROWS.filter(row => evaluate(where, row, params))) };
  });
}

async function call(t, handler, qs, user) {
  forgetParents();
  searchController.resetCountsCache();
  t.after(() => forgetParents());
  cosmosStore(t);
  const sent = searchService(t);
  const res = makeRes('test');
  await handler({ query: querystring.parse(qs), params: {}, headers: {}, header: () => undefined, user }, res);
  assert.strictEqual(res.statusCode, 200, String(res.body));
  return { body: JSON.parse(res.body), headers: res.headers, sent: sent() };
}

/** Ids and count of one legacy `/search?dataset=Document` page. */
async function legacy(t, qs, user) {
  const { body: [answer], sent } = await call(t, searchController.search, `dataset=Document&${qs}`, user);
  return { ids: answer.searchResults.map(row => row._id), count: answer.count, sent };
}

/** Ids and `x-total-count` of one native `/documents` page. */
async function native(t, qs, user) {
  const { body, headers } = await call(t, documentController.getDocuments, `${qs}&count=true`, user);
  return { ids: body.map(row => row.id), count: Number(headers['x-total-count']) };
}

const OPEN_ONLY = { ids: ['open'], count: 1 };
const BOTH = { ids: ['open', 'dialled'], count: 2 };

test('documents whose own dial hides the name', async (t) => {
  await t.test('legacy sortBy=+displayName leaves the row out of the page and the count', async (t) => {
    const { sent, ...page } = await legacy(t, 'sortBy=%2BdisplayName');
    assert.match(sent[0].orderby, /^displayNameSort asc/);
    assert.deepStrictEqual(page, OPEN_ONLY);
  });

  await t.test('legacy and[nameContains] does the same', async (t) => {
    const { sent, ...page } = await legacy(t, 'and%5BnameContains%5D=report');
    assert.match(sent[0].filter, /search\.ismatch/);
    assert.deepStrictEqual(page, OPEN_ONLY);
  });

  await t.test('legacy keywords= does the same', async (t) => {
    const { sent, ...page } = await legacy(t, 'keywords=river');
    assert.match(sent[0].search, /river/);
    assert.deepStrictEqual(page, OPEN_ONLY);
  });

  await t.test('the Document badge counts the rows the keyword list returns', async (t) => {
    const { body } = await call(t, searchController.counts, 'keywords=river&datasets=Document');
    assert.strictEqual(body[0].counts.Document, 1);
  });

  await t.test('native sort=displayName counts the rows it returns', async (t) => {
    assert.deepStrictEqual(await native(t, 'sort=displayName'), OPEN_ONLY);
  });

  await t.test('a staff caller still gets the row from the legacy list', async (t) => {
    const { sent, ...page } = await legacy(t, 'sortBy=%2BdisplayName', STAFF);
    assert.match(sent[0].filter, /searchVis ge 2/);
    assert.deepStrictEqual(page, BOTH);
  });

  await t.test('a staff caller still gets the row from the native list', async (t) => {
    assert.deepStrictEqual(await native(t, 'sort=displayName', STAFF), BOTH);
  });
});
