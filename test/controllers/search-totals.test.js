'use strict';

// Text-search totals over a chunks index that applies the filter it is sent, with chunk `read` lists
// left stale, so a total that counts a hit the caller may not read shows in the response.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const querystring = require('node:querystring');
const vm = require('node:vm');

const searchController = require('../../src/controllers/search');
const passages = require('../../src/controllers/native/passages');
const cosmos = require('../../src/db/cosmos-nosql');
const aiSearch = require('../../src/search/ai-search');
const { documentsAcl, chunksAcl } = require('../../src/search/document-query');
const documentsRepo = require('../../src/repositories/documents');
const projectsRepo = require('../../src/repositories/projects');
const { forgetParents } = require('../../src/repositories/parent-gate');
const { canRead, readForLevel, resolveAccess } = require('../../src/helpers/access-sql');
const { filterFor } = require('../../src/helpers/access-odata');
const { logger } = require('../../src/utils/logger');
const { makeRes } = require('../../src/http/router');

const TEAM = readForLevel(1);
const STAFF_ONLY = readForLevel(2);
const PUBLIC = readForLevel(4);

const PROJECTS = [
  { id: 'open', eagleId: 'e-open', name: 'Open Mine', read: PUBLIC },
  { id: 'closed', eagleId: 'e-closed', name: 'Closed Mine', read: STAFF_ONLY },
  { id: 'closed-native', name: 'Closed Native Mine', read: STAFF_ONLY }
];

const userWith = (...roles) => ({ realm_access: { roles } });
const chunk = (documentId, projectId, read = PUBLIC, n = 0) =>
  ({ chunkId: `${documentId}::p1::c${n}`, documentId, projectId, pageNumber: 1, read, snippet: 'water' });

/** The OData this API emits for chunks, run over one row. */
function admits(filter, row) {
  if (!filter) return true;
  const field = name => (name === 'r' ? 'r' : `row.${name}`);
  const js = filter
    .replace(/search\.in\((\w+), '([^']*)', ','\)/g,
      (_, name, list) => `${JSON.stringify(list.split(','))}.includes(${field(name)})`)
    .replace(/(\w+) eq ('[^']*')/g, (_, name, value) => `${field(name)} === ${value}`)
    .replace(/read\/any\(r: /g, 'row.read.some(r => ')
    .replace(/ and /g, ' && ').replace(/ or /g, ' || ').replace(/\bnot /g, '!');
  return vm.runInNewContext(js, { row });
}

/** Serves PROJECTS as the stored parents. */
function storeParents(t) {
  forgetParents();
  t.after(() => forgetParents());
  return t.mock.method(cosmos, 'query', async container => ({ items: container === 'projects' ? structuredClone(PROJECTS) : [] }));
}

/** The chunks index and the rows behind it; answers the `searchChunks` mock so its calls can be counted. */
function storeChunks(t, chunks) {
  storeParents(t);
  t.mock.method(logger, 'warn', () => {});
  const documents = [{ id: 'd-open', projectId: 'open', read: PUBLIC }, { id: 'd-shut', projectId: 'open', read: STAFF_ONLY }];
  const readableProjects = async access => PROJECTS.filter(p => canRead(p, access, 'id'));
  t.mock.method(documentsRepo, 'listByIds', async access => documents.filter(d => canRead(d, access)));
  t.mock.method(projectsRepo, 'listByIds', readableProjects);
  t.mock.method(projectsRepo, 'listRowsByIds', readableProjects);
  return t.mock.method(aiSearch, 'searchChunks', async ({ filter, skip, top }) => {
    const hits = chunks.filter(row => admits(filter, row));
    return { items: structuredClone(hits.slice(skip, skip + top)), count: hits.length };
  });
}

/** Two readable passages and one whose document closed after its chunk was stamped. */
const MIXED = [chunk('d-open', 'open'), chunk('d-open', 'open', PUBLIC, 1), chunk('d-shut', 'open')];
/** One row past the 100-row window both routes read here. */
const ALL_WITHHELD = Array.from({ length: 101 }, (_, n) => chunk('d-shut', 'open', PUBLIC, n));

async function call(handler, query, user) {
  const req = { query: querystring.parse(query), params: {}, headers: {}, header: () => undefined, user };
  const res = makeRes('test');
  await handler(req, res);
  assert.strictEqual(res.statusCode, 200);
  return { body: JSON.parse(res.body), header: Number(res.headers['x-total-count']) };
}

/** Each text-search route as `(zero-based page, user) => { rows, totals }`, `totals` being the distinct totals it sends. */
const ROUTES = {
  '/documents/passages': async (page, user) => {
    const { body, header } = await call(passages.getPassages, `q=water&count=true&pageSize=100&page=${page + 1}`, user);
    return { rows: body.length, totals: [header] };
  },
  '/search?dataset=DocumentChunk': async (page, user) => {
    const { body: [first], header } = await call(searchController.search,
      `dataset=DocumentChunk&keywords=water&pageSize=10&pageNum=${page}`, user);
    return {
      rows: first.searchResults.length,
      totals: [...new Set([first.count, first.meta[0].searchResultsTotal, header])]
    };
  }
};

test('the chunk filter leaves out projects the caller cannot read', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const admitted = async (access, rows) => {
    const { filter } = await chunksAcl(access);
    return rows.filter(row => admits(filter, row)).map(row => row.documentId);
  };

  await t.test('for an anonymous caller, with or without an Eagle id', async (t) => {
    storeParents(t);
    const rows = [chunk('d1', 'open'), chunk('d2', 'closed'), chunk('d3', 'closed-native')];
    assert.deepStrictEqual(await admitted(resolveAccess({}), rows), ['d1']);
  });

  await t.test('a document credential still opens its own document there', async (t) => {
    storeParents(t);
    const access = resolveAccess({ user: userWith() });
    access.credentials = [{ scope: { type: 'document', ids: ['d-granted'] }, levels: [2] }];
    const rows = [chunk('d-granted', 'closed', STAFF_ONLY), chunk('d-other', 'closed', STAFF_ONLY), chunk('d-stale', 'closed')];
    assert.deepStrictEqual(await admitted(access, rows), ['d-granted']);
  });

  await t.test('a team member keeps team-level chunks of its own project', async (t) => {
    storeParents(t);
    const rows = [chunk('d-team', 'closed', TEAM), chunk('d-other-team', 'closed-native', TEAM)];
    assert.deepStrictEqual(await admitted(resolveAccess({ user: userWith('project:closed') }), rows), ['d-team']);
  });

  await t.test('a team member never gets a stale public chunk of its closed project', async (t) => {
    storeParents(t);
    const rows = [chunk('d-stale', 'closed'), chunk('d1', 'open')];
    assert.deepStrictEqual(await admitted(resolveAccess({ user: userWith('project:closed') }), rows), ['d1']);
  });

  await t.test('a privileged filter is the ACL alone and reads no parent', async (t) => {
    const reads = storeParents(t);
    const access = resolveAccess({ user: userWith('sysadmin') });
    assert.deepStrictEqual(await chunksAcl(access), filterFor(access, 'projectId', 'documentId'));
    assert.strictEqual(reads.mock.callCount(), 0);
  });

  await t.test('the documents filter carries no project term', async (t) => {
    storeParents(t);
    const access = resolveAccess({});
    const acl = filterFor(access, 'projectId', 'id');
    assert.deepStrictEqual(await documentsAcl(access), { ...acl, filter: `${acl.filter} and searchVis ge 4` });
  });
});

for (const [route, get] of Object.entries(ROUTES)) {
  test(`${route} totals`, async (t) => {
    t.afterEach(() => t.mock.restoreAll());

    await t.test('a page past the end gives an anonymous caller the first page\'s checked total', async (t) => {
      storeChunks(t, MIXED);
      assert.deepStrictEqual((await get(0)).totals, [2]);
      assert.deepStrictEqual(await get(5), { rows: 0, totals: [2] });
    });

    await t.test('every hit withheld totals 0 on the first page, a later page and past the end', async (t) => {
      storeChunks(t, ALL_WITHHELD);
      assert.deepStrictEqual(await get(0), { rows: 0, totals: [0] });
      assert.deepStrictEqual(await get(1), { rows: 0, totals: [0] });
      assert.deepStrictEqual(await get(5), { rows: 0, totals: [0] });
    });

    await t.test('a privileged empty page keeps the index count, in one search call', async (t) => {
      const search = storeChunks(t, MIXED);
      assert.deepStrictEqual(await get(5, userWith('sysadmin')), { rows: 0, totals: [3] });
      assert.strictEqual(search.mock.callCount(), 1);
    });
  });
}
