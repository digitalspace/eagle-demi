'use strict';

process.env.NODE_ENV = 'test';
process.env.SEARCH_ENDPOINT = 'https://demi-search-test.search.windows.net';

const test = require('node:test');
const assert = require('node:assert');

const aiSearch = require('../../src/search/ai-search');
const { filterFor } = require('../../src/helpers/access-odata');
const { TIER } = require('../../src/helpers/access-sql');
const { captureFetch, stubToken } = require('../helpers/capture-fetch');

stubToken();

// More matching projects than one service page, so leg two must page to see them all.
const PROJECT_IDS = Array.from({ length: 260 }, (_, n) => `p${String(n).padStart(3, '0')}`);
// Staff also see these. They hold no documents and rank first, as unpublished drafts can.
const STAFF_ONLY_IDS = ['s0', 's1', 's2', 's3', 's4'];
const DOCS_PER_PROJECT = 2;
const DIRECT_COUNT = 3;

const projectFilterFor = (roles, tier) =>
  filterFor({ tier, roles, projectScope: null, teams: [] }, 'id').filter;
const ANON_PROJECTS = projectFilterFor(['public'], TIER.PUBLIC);
const STAFF_PROJECTS = projectFilterFor(['public', 'staff'], TIER.PRIVILEGED);

const projectCalls = calls => calls.filter(c => c.url.includes('/indexes/projects/'));
const scopeOf = filter => /search\.in\(projectId, '([^']*)'/.exec(filter)[1].split(',');
const scopedIds = calls => scopeOf(calls.find(c => c.body.search === '*').body.filter);

// Relevance order shifts with each request's offset, as tied scores can on the service; only
// `orderby: 'id asc'` is stable. Documents answer by their `search.in` project scope.
function serve(t, firstProjectsAnswer = null, refuse = () => null) {
  let pending = firstProjectsAnswer;
  let calls;
  calls = captureFetch(t, (i) => {
    const { url, body } = calls[i];
    const refused = refuse(calls[i]);
    if (refused) return refused;
    if (pending && url.includes('/indexes/projects/')) {
      const answer = pending;
      pending = null;
      return answer;
    }
    let rows;
    if (url.includes('/indexes/projects/')) {
      const visible = body.filter.includes('staff') ? [...STAFF_ONLY_IDS, ...PROJECT_IDS] : PROJECT_IDS;
      const shift = ((body.skip || 0) * 37) % visible.length;
      rows = body.orderby === 'id asc'
        ? [...visible].sort()
        : [...visible.slice(shift), ...visible.slice(0, shift)];
    } else if (body.search !== '*') {
      rows = Array.from({ length: DIRECT_COUNT }, (_, n) => `d${n}`);
    } else {
      rows = scopeOf(body.filter).filter(id => PROJECT_IDS.includes(id))
        .flatMap(id => Array.from({ length: DOCS_PER_PROJECT }, (_, n) => `${id}-doc${n}`));
    }
    const skip = body.skip || 0;
    return {
      json: { value: rows.slice(skip, skip + body.top).map(id => ({ id })), '@odata.count': rows.length }
    };
  });
  return calls;
}

const search = projectFilter =>
  aiSearch.searchDocuments({ filter: null, projectFilter, keywords: 'mine', top: 10 });

test('leg two scopes documents to every matching project, not the first page of them', async (t) => {
  const calls = serve(t);
  const res = await search(ANON_PROJECTS);

  assert.deepStrictEqual([...scopedIds(calls)].sort(), PROJECT_IDS);
  assert.strictEqual(res.count, DIRECT_COUNT + PROJECT_IDS.length * DOCS_PER_PROJECT);
});

test('leg two pages projects by id, so reshuffled relevance ties cannot drop one', async (t) => {
  const calls = serve(t);
  await search(ANON_PROJECTS);

  assert.ok(projectCalls(calls).length > 1, 'the matches span more than one request');
  assert.ok(projectCalls(calls).every(c => c.body.orderby === 'id asc'),
    'a relevance order reshuffles ties between requests, and a skip then loses ids');
  assert.deepStrictEqual([...scopedIds(calls)].sort(), PROJECT_IDS);
});

test('the project lookup starts while the direct document search is still out', async (t) => {
  serve(t);
  const events = [];
  const answer = global.fetch;
  // `serve` puts the real fetch back after the test.
  global.fetch = async (url, init) => {
    const index = /\/indexes\/(\w+)\//.exec(url)[1];
    events.push(`start ${index}`);
    await new Promise(resolve => setImmediate(resolve));
    events.push(`end ${index}`);
    return answer(url, init);
  };
  await search(ANON_PROJECTS);

  assert.ok(events.indexOf('start projects') < events.indexOf('end documents'), events.join(', '));
});

test('staff, who see more projects, never get a smaller document total than anonymous',
  async (t) => {
    serve(t);
    const anon = await search(ANON_PROJECTS);
    const staff = await search(STAFF_PROJECTS);

    assert.strictEqual(staff.count, anon.count);
  });

// Only the first projects request is refused, so the mark must survive a clean later page.
test('a projects page narrowed by a missing field is reported on the document answer', async (t) => {
  t.mock.method(require('../../src/utils/logger').logger, 'error', () => {});
  const unknownTags = {
    ok: false, status: 400,
    json: { error: { message: "Unknown field 'tags' in search field list.\r\nParameter name: searchFields" } }
  };
  const calls = serve(t, unknownTags);
  const res = await search(ANON_PROJECTS);

  assert.ok(projectCalls(calls).length > 2, 'the premise: a refused request, its retry, then a later page');
  assert.deepStrictEqual(res.meta.degraded, { missing: ['tags', 'tagsTokens'] });
});

// A documents index from before the description and display name copies: it refuses them by name in
// `searchFields`, and any filter naming them, as the service does.
const NEW_COPIES = ['displayNameTokens', 'descriptionTokens'];
const refused = message => ({ ok: false, status: 400, json: { error: { message } } });
function staleDocuments({ url, body }) {
  if (!url.includes('/indexes/documents/')) return null;
  const unknown = (body.searchFields || '').split(',').find(name => NEW_COPIES.includes(name));
  if (unknown) return refused(`Unknown field '${unknown}' in search field list.\r\nParameter name: searchFields`);
  return NEW_COPIES.some(name => (body.filter || '').includes(name)) ? refused('Invalid expression in $filter') : null;
}

test('a documents index without both new copies still answers a document keyword search', async (t) => {
  t.mock.method(require('../../src/utils/logger').logger, 'error', () => {});
  serve(t, null, staleDocuments);
  const res = await aiSearch.searchDocumentIds({ keywords: 'mine', top: 10 });

  assert.strictEqual(res.ids.length, DIRECT_COUNT);
  assert.deepStrictEqual(res.meta.degraded, { missing: NEW_COPIES });
});

test('and its project-name leg excludes leg one by the fields leg one was sent with', async (t) => {
  t.mock.method(require('../../src/utils/logger').logger, 'error', () => {});
  serve(t, null, staleDocuments);
  const res = await search(ANON_PROJECTS);

  assert.strictEqual(res.count, DIRECT_COUNT + PROJECT_IDS.length * DOCS_PER_PROJECT);
  assert.deepStrictEqual(res.meta.degraded, { missing: NEW_COPIES });
});
