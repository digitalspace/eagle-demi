'use strict';

// The notification gate on the documents and chunks index filters: a document under a notification
// the caller cannot read drops out of counts and ranking, unless a credential grant names it.

process.env.NODE_ENV = 'test';
process.env.SEARCH_ENDPOINT = 'https://demi-search-test.search.windows.net';

const test = require('node:test');
const assert = require('node:assert');
const querystring = require('node:querystring');

const cosmos = require('../../src/db/cosmos-nosql');
const aiSearch = require('../../src/search/ai-search');
const { documentsAcl, chunksAcl } = require('../../src/search/document-query');
const { forgetParents } = require('../../src/repositories/parent-gate');
const { resolveAccess } = require('../../src/helpers/access-sql');
const searchController = require('../../src/controllers/search');
const passages = require('../../src/controllers/native/passages');
const updates = require('../../src/repositories/updates');
const updateParent = require('../../src/helpers/update-parent');
const update = require('../../src/domain/updates');
const syncOut = require('../../src/sync-out');
const { makeRes } = require('../../src/http/router');
const { ctxFor } = require('../helpers/domain-ctx');

const N1 = { id: 'n1', read: ['staff', 'sysadmin'] };
const D7 = { id: '5c1f7a3e9b1d2c0012360007', projectId: 'n1', read: ['staff', 'idir', 'public'], isPublished: true };
const GATE = "(not search.in(projectId, 'n1', ','))";
const STAFF = { realm_access: { roles: ['staff'] } };
// `/search/summary` needs a login, so the caller is signed in with no role, read as anonymous is.
const NO_ROLE = { realm_access: { roles: [] } };

/** `n1` is staff-only; a documents query answers D7 unless `@hiddenNotifications` names its parent. */
function stored(t) {
  forgetParents();
  t.after(() => forgetParents());
  t.mock.method(cosmos, 'query', async (container, spec) => {
    if (container === 'notifications') return { items: [structuredClone(N1)] };
    if (container !== 'documents') return { items: [] };
    const hidden = spec.parameters.find(p => p.name === '@hiddenNotifications')?.value || [];
    return { items: hidden.includes(D7.projectId) ? [] : [structuredClone(D7)] };
  });
}

async function call(handler, qs, user) {
  const req = { query: querystring.parse(qs), params: {}, headers: {}, header: () => undefined, user };
  const res = makeRes('test');
  await handler(req, res);
  return res;
}

/** The filter `/search/counts` sends for its Document badge. */
async function countsFilter(t, user) {
  searchController.resetCountsCache();
  for (const leg of ['countProjects', 'countActivities', 'countNotifications']) t.mock.method(aiSearch, leg, async () => 0);
  const sent = t.mock.method(aiSearch, 'searchDocuments', async () => ({ count: 1, items: [] }));
  const out = {};
  const res = { json: body => { out.body = body; return res; }, status: () => res };
  await searchController.counts({ query: { datasets: 'Document' }, header: () => null, user }, res);
  return sent.mock.calls[0].arguments[0].filter;
}

/** Each route that searches the chunks index, as `[handler, query]`. */
const CHUNK_ROUTES = {
  '/documents/passages': [passages.getPassages, 'q=water'],
  '/search?dataset=DocumentChunk': [searchController.search, 'dataset=DocumentChunk&keywords=water'],
  '/search/summary': [searchController.summarize, 'keywords=water']
};

/** The filter `route` sends to the chunks index; '' when it sends none. */
async function chunksFilter(t, route, user) {
  const sent = t.mock.method(aiSearch, 'searchChunks', async () => ({ items: [], count: 0 }));
  await call(...CHUNK_ROUTES[route], user);
  return sent.mock.calls[0].arguments[0].filter || '';
}

test('notification gate on the index filters', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test('counts leave out the staff-only notification for anonymous, not for staff', async (t) => {
    stored(t);
    assert.ok((await countsFilter(t)).includes(GATE));
    assert.ok(!(await countsFilter(t, STAFF)).includes('not search.in(projectId'));
  });

  for (const route of Object.keys(CHUNK_ROUTES)) {
    await t.test(`${route} leaves out the staff-only notification for a caller with no role, not for staff`, async (t) => {
      stored(t);
      assert.ok((await chunksFilter(t, route, NO_ROLE)).includes(GATE));
      assert.ok(!(await chunksFilter(t, route, STAFF)).includes('not search.in(projectId'));
    });
  }

  await t.test('a document grant opens the gate on the field each index keys it by', async (t) => {
    stored(t);
    const access = resolveAccess({ user: { realm_access: { roles: [] } } });
    access.credentials = [{ scope: { type: 'document', ids: ['d9'] }, levels: [2] }];
    assert.match((await documentsAcl(access)).filter, /\(not search\.in\(projectId, 'n1', ','\) or \(search\.in\(id, 'd9', ','\)/);
    assert.match((await chunksAcl(access)).filter,
      /\(not search\.in\(projectId, 'n1', ','\) or \(search\.in\(documentId, 'd9', ','\)/);
  });

  // eagle-api's save rule checks only the document's own read, so the gate must not refuse it.
  await t.test('a published Update showing a public document under a staff-only notification saves', async (t) => {
    stored(t);
    t.mock.method(updateParent, 'readParent', async () => ({ id: 'p-public', kind: 'project', read: ['public', 'staff', 'sysadmin'] }));
    t.mock.method(updates, 'getById', async () => null);
    t.mock.method(updates, 'upsert', async row => ({ ...row, _etag: 'e1' }));
    t.mock.method(syncOut, 'enqueueQuietly', async () => []);

    const result = await update.create(ctxFor(['staff']), {
      projectId: '5c1f7a3e9b1d2c0012340001', headline: 'Open house', status: 'published', attachments: [D7.id]
    });

    assert.strictEqual(result.status, 'ok', JSON.stringify(result.fields));
  });
});
