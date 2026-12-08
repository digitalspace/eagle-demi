'use strict';

// Native passages, driven through the real handler over a stubbed chunks index and stubbed parent
// reads, so the gate, the facet recovery and the row shape are observed in the response.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const querystring = require('node:querystring');

// First: the logger's uncaughtException handler would swallow a load failure here into a green run.
const passages = require('../../../src/controllers/native/passages');
const { listHandler } = require('../../../src/controllers/nosql/mirror-reads');
const aiSearch = require('../../../src/search/ai-search');
const chunkQuery = require('../../../src/search/chunk-query');
const documentsRepo = require('../../../src/repositories/documents');
const projectsRepo = require('../../../src/repositories/projects');
const { logger } = require('../../../src/utils/logger');
const { makeRes } = require('../../../src/http/router');
const { storedContainers, DIALLED_DOCUMENT } = require('../../helpers/stored-documents');

const STAFF = { realm_access: { roles: ['staff'] } };

const PROJECT = { id: 'p1', name: 'Site C', eagleId: 'bbbbbbbbbbbbbbbbbbbbbbbb', read: ['public'] };

const HITS = [
  { chunkId: 'd1::p3::c0', documentId: 'd1', projectId: 'p1', pageNumber: 3, pageNumbered: true, snippet: 'the <mark>water</mark> line', content: 'whole chunk text' },
  { chunkId: 'd2::p1::c0', documentId: 'd2', projectId: 'p1', pageNumber: 1, pageNumbered: false, snippet: 'hidden <mark>water</mark>' },
  { chunkId: 'd1::p4::c1', documentId: 'd1', projectId: 'p1', pageNumber: 4, pageNumbered: true, snippet: 'more <mark>water</mark>' }
];

const D1 = {
  id: 'd1', projectId: 'p1', read: ['public'], displayName: 'Water Plan', type: 'Report',
  milestone: 'Application', milestoneId: 'm1', datePosted: '2024-05-01T00:00:00.000Z'
};

/** d1 is readable, d2 is not; answers the searchChunks mock so its calls can be read. */
function stubIndex(t, { hits = HITS, count = 40, realDocuments = false, documents = [D1] } = {}) {
  const search = t.mock.method(aiSearch, 'searchChunks', async () => ({ items: structuredClone(hits), count }));
  if (!realDocuments) t.mock.method(documentsRepo, 'listByIds', async () => structuredClone(documents));
  t.mock.method(projectsRepo, 'listByIds', async () => [structuredClone(PROJECT)]);
  t.mock.method(projectsRepo, 'listRowsByIds', async () => [structuredClone(PROJECT)]);
  return search;
}

/** Every column carried, but chunks in scope still unstamped: the index cannot answer a facet. */
function stubStaleFacets(t) {
  chunkQuery.resetStaleChunkScopeCache();
  t.mock.method(aiSearch, 'chunkParentFieldStatus', async () => (
    { available: ['typeId', 'milestoneId', 'projectPhaseId', 'documentAuthorTypeId'], missing: [], unstamped: 12 }
  ));
  t.mock.method(aiSearch, 'staleChunkCount', async () => 3);
}

/** Over the documents-index cap, with readable parents of the asked type, another type, and none. */
function stubFacetParents(t) {
  t.mock.method(aiSearch, 'documentIdsMatching', async () => ({ ids: [], total: 900, withinCap: false }));
  const hit = documentId => ({ ...HITS[0], chunkId: `${documentId}::p1::c0`, documentId });
  return stubIndex(t, {
    hits: [hit('d1'), hit('d3'), hit('d4')],
    documents: [{ ...D1, typeId: 't1' }, { ...D1, id: 'd3', typeId: 't2' }, { ...D1, id: 'd4' }]
  });
}

async function call(handler, qs, { user } = {}) {
  const req = { query: querystring.parse(qs), params: {}, headers: {}, header: () => undefined, user };
  const res = makeRes('test');
  await handler(req, res);
  return { status: res.statusCode, headers: res.headers, body: res.body ? JSON.parse(res.body) : undefined };
}

test('passages', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const get = passages.getPassages;

  await t.test('no q 400', async (t) => {
    const search = stubIndex(t);
    for (const qs of ['', 'q=%20%20']) {
      const res = await call(get, qs);
      assert.strictEqual(res.status, 400, qs);
      assert.match(res.body.error, /q is required/);
    }
    assert.strictEqual(search.mock.callCount(), 0);
  });

  await t.test('ids 400', async (t) => {
    const search = stubIndex(t);
    const res = await call(get, 'q=water&ids=d1::p3::c0');
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error, /ids/);
    assert.strictEqual(search.mock.callCount(), 0);
  });

  await t.test('staff pageSize cap is 250', async (t) => {
    const search = stubIndex(t, { hits: [] });
    // Staff, so the contract's own cap is 1000 and only this list's cap can refuse it.
    const over = await call(get, 'q=water&pageSize=251', { user: STAFF });
    assert.strictEqual(over.status, 400);
    assert.match(over.body.error, /at most 250/);
    assert.strictEqual(search.mock.callCount(), 0);

    const ok = await call(get, 'q=water&pageSize=250', { user: STAFF });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(search.mock.calls[0].arguments[0].top, 250);
  });

  await t.test('anonymous keeps the 100 cap and the 100 default', async (t) => {
    const search = stubIndex(t, { hits: [] });
    const over = await call(get, 'q=water&pageSize=101');
    assert.strictEqual(over.status, 400);
    assert.strictEqual(over.body.error, 'pageSize above 100 requires an authenticated request');
    assert.strictEqual(search.mock.callCount(), 0);

    for (const user of [undefined, STAFF]) {
      const ok = await call(get, 'q=water', { user });
      assert.strictEqual(ok.status, 200);
    }
    assert.deepStrictEqual(search.mock.calls.map(c => c.arguments[0].top), [100, 100],
      'absent pageSize is 100 for everyone, not 1000');
  });

  await t.test('sort is refused', async (t) => {
    stubIndex(t);
    const res = await call(get, 'q=water&sort=pageNumber');
    assert.strictEqual(res.status, 400);
  });

  await t.test('hidden parent dropped, count net, logger.warn called', async (t) => {
    stubIndex(t);
    const warn = t.mock.method(logger, 'warn', () => {});
    const res = await call(get, 'q=water&count=true');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body.map(row => row.id), ['d1::p3::c0', 'd1::p4::c1']);
    assert.strictEqual(res.headers['x-total-count'], '39');
    assert.strictEqual(warn.mock.callCount(), 1);
    assert.deepStrictEqual(warn.mock.calls[0].arguments[1], { withheld: 1, returned: 2 });
  });

  await t.test('rows carry snippet, never content', async (t) => {
    stubIndex(t);
    t.mock.method(logger, 'warn', () => {});
    const res = await call(get, 'q=water');
    assert.deepStrictEqual(res.body[0], {
      id: 'd1::p3::c0',
      documentId: 'd1',
      projectId: 'p1',
      pageNumber: 3,
      pageNumbered: true,
      snippet: 'the <mark>water</mark> line',
      documentName: 'Water Plan',
      documentType: 'Report',
      milestone: 'Application',
      milestoneId: 'm1',
      datePosted: '2024-05-01T00:00:00.000Z',
      projectName: 'Site C',
      projectEagleId: 'bbbbbbbbbbbbbbbbbbbbbbbb'
    });
    assert.ok(res.body.every(row => !('content' in row)));
  });

  await t.test('parent fields follow the parent read and its own dials', async (t) => {
    stubIndex(t, { realDocuments: true });
    t.mock.method(logger, 'warn', () => {});
    // The real read over a projecting store: the ACL is SQL, so each caller gets the rows it admits.
    const MEMO = {
      id: 'd2', projectId: 'p1', read: ['staff'], documentFileName: 'memo.pdf', type: 'Memo',
      milestone: null, datePosted: ''
    };

    // The notification gate's parent-row read finds no notification, so it hides nothing.
    const stored = documents => storedContainers(t, { documents, projects: [], notifications: [] });
    stored([DIALLED_DOCUMENT]);
    const anon = await call(get, 'q=water');
    assert.deepStrictEqual(anon.body.map(row => row.documentId), ['d1', 'd1']);
    assert.strictEqual(anon.body[0].documentName, 'water-plan.pdf', 'a dialled display name falls back');
    assert.ok(anon.body.every(row => !('milestone' in row)), 'a dialled parent field is absent');
    assert.strictEqual(anon.body[0].milestoneId, 'm1');
    assert.ok(!JSON.stringify(anon.body).includes('Water Plan'));
    assert.ok(!JSON.stringify(anon.body).includes('memo.pdf'), 'a hidden parent lends no field');
    assert.ok(anon.body.every(row => !('vis' in row)));

    stored([DIALLED_DOCUMENT, MEMO]);
    const staff = await call(get, 'q=water', { user: STAFF });
    assert.strictEqual(staff.body[0].documentName, 'Water Plan');
    assert.strictEqual(staff.body[0].milestone, 'Application');
    const memo = staff.body.find(row => row.documentId === 'd2');
    assert.strictEqual(memo.documentName, 'memo.pdf', 'a parent with only a file name is named by it');
    assert.ok(!('milestone' in memo) && !('datePosted' in memo), 'a null or empty parent field is absent');
  });

  await t.test('rows carry projectName and projectEagleId', async (t) => {
    stubIndex(t);
    t.mock.method(logger, 'warn', () => {});
    const res = await call(get, 'q=water');
    for (const row of res.body) {
      assert.strictEqual(row.projectName, 'Site C');
      assert.strictEqual(row.projectEagleId, PROJECT.eagleId);
    }
  });

  await t.test('filters and paging reach the index under the caller ACL', async (t) => {
    const search = stubIndex(t, { hits: [] });
    const res = await call(get, 'q=water&project=p1&documentId=d1&documentId=d3&page=3&pageSize=10');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, []);
    const opts = search.mock.calls[0].arguments[0];
    assert.strictEqual(opts.keywords, 'water');
    assert.strictEqual(opts.skip, 20);
    assert.strictEqual(opts.top, 10);
    assert.match(opts.filter, /read\/any\(r: /);
    assert.match(opts.filter, /projectId eq 'p1'/);
    assert.match(opts.filter, /search\.in\(documentId, 'd1,d3', ','\)/);
  });

  await t.test('fuzzy=true reaches the chunk query', async (t) => {
    const search = stubIndex(t, { hits: [] });
    assert.strictEqual((await call(get, 'q=asessment&fuzzy=true')).status, 200);
    assert.strictEqual((await call(get, 'q=asessment')).status, 200);
    assert.deepStrictEqual(search.mock.calls.map(c => c.arguments[0].fuzzy), [true, undefined]);
  });

  await t.test('a stale facet scope within the cap is answered on the recovered documentId scope', async (t) => {
    stubStaleFacets(t);
    const search = stubIndex(t, { hits: [] });
    const scoped = t.mock.method(aiSearch, 'documentIdsMatching', async () => ({ ids: ['d1', 'd2'], total: 2, withinCap: true }));

    const res = await call(get, 'q=water&project=p1&typeId=t1');

    assert.strictEqual(res.status, 200);
    const docFilter = scoped.mock.calls[0].arguments[0];
    assert.match(docFilter, /typeId eq 't1'/);
    assert.match(docFilter, /projectId eq 'p1'/);
    const { filter } = search.mock.calls[0].arguments[0];
    assert.match(filter, /search\.in\(documentId, 'd1,d2', ','\)/);
    assert.match(filter, /projectId eq 'p1'/);
    assert.doesNotMatch(filter, /typeId/);
  });

  await t.test('a capped recovery never returns a row outside the facet', async (t) => {
    stubStaleFacets(t);
    const search = stubFacetParents(t);
    const warn = t.mock.method(logger, 'warn', () => {});

    const res = await call(get, 'q=water&project=p1&typeId=t1&count=true');

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body.map(row => row.documentId), ['d1']);
    assert.strictEqual(res.headers['x-total-count'], '38', 'the index count less the two removed rows');
    const { filter } = search.mock.calls[0].arguments[0];
    assert.match(filter, /\(search\.in\(typeId, 't1', ','\) or typeId eq null\)/);
    const own = warn.mock.calls.find(c => /^\[passages\]/.test(c.arguments[0]));
    assert.deepStrictEqual(own.arguments[1],
      { columns: ['typeId'], reasons: ['chunk-parent-fields-unstamped'], capped: true });
  });

  await t.test('a capped recovery over a missing or undecided column sends no facet clause and still checks rows', async (t) => {
    // Unstamped chunks in scope too, so only the missing or undecided column keeps the null clause off.
    for (const missing of [['milestoneId'], []]) {
      chunkQuery.resetStaleChunkScopeCache();
      t.mock.method(aiSearch, 'chunkParentFieldStatus', async () => (
        { available: ['typeId', 'projectPhaseId', 'documentAuthorTypeId'], missing, unstamped: 12 }
      ));
      t.mock.method(aiSearch, 'staleChunkCount', async () => 3);
      const search = stubFacetParents(t);
      t.mock.method(logger, 'warn', () => {});

      const res = await call(get, 'q=water&project=p1&typeId=t1&milestoneId=m1&count=true');

      assert.strictEqual(res.status, 200, `missing ${missing}`);
      assert.deepStrictEqual(res.body.map(row => row.documentId), ['d1']);
      assert.strictEqual(res.headers['x-total-count'], '38');
      assert.doesNotMatch(search.mock.calls[0].arguments[0].filter, /typeId|milestoneId/, `missing ${missing}`);
      t.mock.restoreAll();
    }
  });

  await t.test('a facet value holding a comma is checked as one literal, never split', async (t) => {
    stubStaleFacets(t);
    const scoped = t.mock.method(aiSearch, 'documentIdsMatching', async () => ({ ids: ['d1', 'd3'], total: 2, withinCap: true }));
    const hit = documentId => ({ ...HITS[0], chunkId: `${documentId}::p1::c0`, documentId });
    stubIndex(t, {
      hits: [hit('d1'), hit('d3')],
      documents: [{ ...D1, typeId: 't1,t2' }, { ...D1, id: 'd3', typeId: 't1' }]
    });
    t.mock.method(logger, 'warn', () => {});

    const res = await call(get, 'q=water&project=p1&typeId=t1,t2');

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body.map(row => row.documentId), ['d1']);
    assert.strictEqual(scoped.mock.callCount(), 0, 'the documents index would read t1 or t2');
  });

  await t.test('a fully stamped facet scope is sent to the index', async (t) => {
    chunkQuery.resetStaleChunkScopeCache();
    const search = stubIndex(t, { hits: [] });
    t.mock.method(aiSearch, 'chunkParentFieldStatus', async () => (
      { available: ['typeId', 'milestoneId', 'projectPhaseId', 'documentAuthorTypeId'], missing: [], unstamped: 0 }
    ));
    const res = await call(get, 'q=water&typeId=t1');
    assert.strictEqual(res.status, 200);
    assert.match(search.mock.calls[0].arguments[0].filter, /typeId eq 't1'/);
  });
});

test('list handler status pass-through', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const handlerThrowing = err => listHandler({
    entity: 'passages',
    repository: { list: async () => { throw err; }, count: async () => 0 }
  });

  await t.test('a 503 error passes through as 503 with its message', async () => {
    const err = Object.assign(new Error('not stamped yet'), { status: 503 });
    const res = await call(handlerThrowing(err), '');
    assert.strictEqual(res.status, 503);
    assert.deepStrictEqual(res.body, { error: 'not stamped yet' });
  });

  await t.test('any other error is still a 500 without its message', async (t) => {
    t.mock.method(logger, 'error', () => {});
    const res = await call(handlerThrowing(new Error('secret detail')), '');
    assert.strictEqual(res.status, 500);
    assert.ok(!JSON.stringify(res.body).includes('secret detail'));
  });
});
