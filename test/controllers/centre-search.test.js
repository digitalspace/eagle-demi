'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const cosmos = require('../../src/db/cosmos-nosql');
const audit = require('../../src/utils/audit');
const { mockRes } = require('../helpers/mock-res');
const centreSearch = require('../../src/controllers/centre-search');

const { getSearchView, saveColumns, saveDefault, listSearches, saveSearch, updateSearch, deleteSearch } = centreSearch;

// Two users the eagle-admin-console mapper gives the same preferred_username; only sub differs.
const A = { preferred_username: 'Automated', sub: 'f8fb05eb-293b-408d-a2eb-b73851cdfcc8' };
const B = { preferred_username: 'Automated', sub: 'b60d1a25-6386-4a5c-bb3c-263a81ff95aa' };
const PARAMS = 'type=documents&q=caribou';

/** A stand-in `userdata` container keyed on (partition, id), with Cosmos's 404, 409 and 412 answers. */
function fakeUserdata(t) {
  const rows = new Map();
  const key = (id, partition) => `${partition}/${id}`;
  const fail = code => Object.assign(new Error(`cosmos ${code}`), { code });
  const param = (spec, name) => spec.parameters.find(p => p.name === name).value;
  const inPartition = partition => [...rows.entries()].filter(([k]) => k.startsWith(`${partition}/`)).map(([, row]) => row);
  t.mock.method(cosmos, 'query', async (c, spec, opts) => ({ items: structuredClone(inPartition(opts.partitionKey)) }));
  t.mock.method(cosmos, 'queryValue', async (c, spec) =>
    inPartition(param(spec, '@me')).filter(row => row.type === param(spec, '@type')).length);
  t.mock.method(cosmos, 'readItem', async (c, id, partition) => structuredClone(rows.get(key(id, partition)) || null));
  t.mock.method(cosmos, 'create', async (c, item) => {
    // One turn before the write, so two first saves at once both miss the row, as two requests can.
    await new Promise(setImmediate);
    if (rows.has(key(item.id, item.userId))) throw fail(409);
    rows.set(key(item.id, item.userId), structuredClone(item));
    return structuredClone(item);
  });
  t.mock.method(cosmos, 'patch', async (c, id, partition, ops, condition) => {
    const row = rows.get(key(id, partition));
    if (!row) throw fail(404);
    const [, field, wanted] = (condition && condition.match(/c\.(\w+) = '([^']*)'/)) || [];
    if (field && row[field] !== wanted) throw fail(412);
    for (const { path, value } of ops) {
      const parts = path.split('/').slice(1);
      const last = parts.pop();
      parts.reduce((node, part) => node[part], row)[last] = value;
    }
    return structuredClone(row);
  });
  t.mock.method(cosmos, 'remove', async (c, id, partition) => rows.delete(key(id, partition)));
  return rows;
}

const call = async (handler, user, body, params = {}) => {
  const res = mockRes();
  await handler({ user, body, params, headers: {} }, res);
  return res;
};

const view = async user => (await call(getSearchView, user)).body;
const searches = async user => (await call(listSearches, user)).body;
const save = (user, name, params = PARAMS) => call(saveSearch, user, { name, params });

test('one preferred_username with two subs reads, changes and deletes only its own view and searches', async (t) => {
  fakeUserdata(t);
  await call(saveColumns, A, { order: ['name', 'status'], shown: ['name'] }, { group: 'projects' });
  await save(A, 'Mine');
  await call(saveDefault, A, { defaultSearch: 'mine' });

  assert.deepStrictEqual(await view(B), { columns: {}, defaultSearch: null });
  assert.deepStrictEqual(await searches(B), []);
  assert.strictEqual((await call(updateSearch, B, { pinned: true }, { slug: 'mine' })).statusCode, 404);
  assert.strictEqual((await call(deleteSearch, B, undefined, { slug: 'mine' })).statusCode, 404);
  assert.strictEqual((await call(saveDefault, B, { defaultSearch: 'mine' })).statusCode, 404);

  const [mine] = await searches(A);
  assert.strictEqual(mine.pinned, false);
  assert.strictEqual((await view(A)).defaultSearch, 'mine');
});

test('every row a handler writes is partitioned by the token sub', async (t) => {
  const rows = fakeUserdata(t);
  await call(saveColumns, A, { order: ['name'], shown: ['name'] }, { group: 'documents' });
  await save(A, 'Mine');
  await call(saveDefault, A, { defaultSearch: 'mine' });
  await call(updateSearch, A, { name: 'Renamed', pinned: true }, { slug: 'mine' });
  assert.deepStrictEqual([...rows.keys()].sort(), [`${A.sub}/search-view`, `${A.sub}/search:renamed`]);
  assert.ok([...rows.values()].every(row => row.userId === A.sub));
});

test('columns refuse an unknown group, a bad key, too many keys and shown outside order', async (t) => {
  const rows = fakeUserdata(t);
  const keys = n => Array.from({ length: n }, (_, i) => `col${i}`);
  const refused = [
    ['all', { order: ['name'], shown: ['name'] }],
    ['projects', { order: ['name', 'bad key'], shown: ['name'] }],
    ['projects', { order: ['x'.repeat(41)], shown: [] }],
    ['projects', { order: keys(41), shown: [] }],
    ['projects', { order: ['name'], shown: ['name', 'status'] }],
    ['projects', { order: ['name', 'name'], shown: ['name'] }],
    ['projects', { order: ['name'], shown: ['name'], extra: 1 }]
  ];
  for (const [group, body] of refused) {
    const res = await call(saveColumns, A, body, { group });
    assert.ok(res.statusCode === 400 || res.statusCode === 404, `${group} ${JSON.stringify(body).slice(0, 60)}`);
  }
  assert.strictEqual(rows.size, 0);
  assert.strictEqual((await call(saveColumns, A, { order: keys(40), shown: ['col3'] }, { group: 'comment-periods' })).statusCode, 200);
});

test('a column save and a default save at the same moment both land', async (t) => {
  fakeUserdata(t);
  await save(A, 'Mine');
  const columns = { order: ['name', 'status'], shown: ['status', 'name'] };
  const results = await Promise.all([
    call(saveColumns, A, columns, { group: 'projects' }),
    call(saveDefault, A, { defaultSearch: 'mine' })
  ]);
  assert.deepStrictEqual(results.map(res => res.statusCode), [200, 200]);
  assert.deepStrictEqual(await view(A), { columns: { projects: columns }, defaultSearch: 'mine' });
});

test('a default save keeps the columns saved before it, and the reverse', async (t) => {
  fakeUserdata(t);
  await save(A, 'Mine');
  const columns = { order: ['name'], shown: ['name'] };
  await call(saveColumns, A, columns, { group: 'projects' });
  await call(saveDefault, A, { defaultSearch: 'mine' });
  await call(saveColumns, A, columns, { group: 'documents' });
  assert.deepStrictEqual(await view(A), { columns: { projects: columns, documents: columns }, defaultSearch: 'mine' });
});

test('at 50 searches a new name is refused and an existing name still saves', async (t) => {
  const rows = fakeUserdata(t);
  for (let i = 0; i < 50; i++) {
    rows.set(`${A.sub}/search:s${i}`, { id: `search:s${i}`, userId: A.sub, type: 'search', slug: `s${i}`, name: `s${i}`, params: '' });
  }
  const refused = await save(A, 'One more');
  assert.strictEqual(refused.statusCode, 400);
  assert.ok(!rows.has(`${A.sub}/search:one-more`));

  const resaved = await save(A, 'S7');
  assert.strictEqual(resaved.statusCode, 200);
  assert.strictEqual(resaved.body.replaced, true);
  assert.strictEqual(rows.get(`${A.sub}/search:s7`).params, PARAMS);
});

test('re-saving an existing name keeps its pin and its place as default', async (t) => {
  fakeUserdata(t);
  await save(A, 'Mine');
  await call(updateSearch, A, { pinned: true }, { slug: 'mine' });
  await call(saveDefault, A, { defaultSearch: 'mine' });

  const res = await save(A, 'Mine', 'type=projects');
  assert.strictEqual(res.statusCode, 200);
  const [mine] = await searches(A);
  assert.strictEqual(mine.params, 'type=projects');
  assert.strictEqual(mine.pinned, true);
  assert.strictEqual((await view(A)).defaultSearch, 'mine');
});

test('a rename that keeps the slug changes the name in place', async (t) => {
  fakeUserdata(t);
  await save(A, 'My search');
  await call(updateSearch, A, { pinned: true }, { slug: 'my-search' });

  const res = await call(updateSearch, A, { name: 'My Search' }, { slug: 'my-search' });
  assert.strictEqual(res.statusCode, 200);
  const [mine] = await searches(A);
  assert.strictEqual(mine.slug, 'my-search');
  assert.strictEqual(mine.name, 'My Search');
  assert.strictEqual(mine.params, PARAMS);
  assert.strictEqual(mine.pinned, true);
});

test('a rename onto the slug of another search answers 409 and changes neither', async (t) => {
  fakeUserdata(t);
  await save(A, 'One', 'type=projects');
  await save(A, 'Two', 'type=documents');

  const res = await call(updateSearch, A, { name: 'TWO' }, { slug: 'one' });
  assert.strictEqual(res.statusCode, 409);
  const bySlug = Object.fromEntries((await searches(A)).map(s => [s.slug, s]));
  assert.strictEqual(bySlug.one.params, 'type=projects');
  assert.strictEqual(bySlug.two.params, 'type=documents');
});

test('renaming the default search moves the default to the new slug', async (t) => {
  fakeUserdata(t);
  await save(A, 'Old');
  await call(saveDefault, A, { defaultSearch: 'old' });

  assert.strictEqual((await call(updateSearch, A, { name: 'New' }, { slug: 'old' })).statusCode, 200);
  assert.deepStrictEqual((await searches(A)).map(s => [s.slug, s.params]), [['new', PARAMS]]);
  assert.strictEqual((await view(A)).defaultSearch, 'new');
});

test('deleting the default search clears the default', async (t) => {
  fakeUserdata(t);
  await save(A, 'Old');
  await call(saveDefault, A, { defaultSearch: 'old' });

  assert.strictEqual((await call(deleteSearch, A, undefined, { slug: 'old' })).statusCode, 200);
  assert.strictEqual((await view(A)).defaultSearch, null);
});

test('renaming or deleting another search leaves the default alone', async (t) => {
  fakeUserdata(t);
  await save(A, 'Kept');
  await save(A, 'Other');
  await save(A, 'Gone');
  await call(saveDefault, A, { defaultSearch: 'kept' });

  assert.strictEqual((await call(updateSearch, A, { name: 'Moved' }, { slug: 'other' })).statusCode, 200);
  assert.strictEqual((await call(deleteSearch, A, undefined, { slug: 'gone' })).statusCode, 200);
  assert.strictEqual((await view(A)).defaultSearch, 'kept');
});

test('no audit row carries the saved query string', async (t) => {
  fakeUserdata(t);
  const audits = [];
  t.mock.method(audit, 'auditEvent', (req, event) => { audits.push(event); });
  await save(A, 'Mine');
  await save(A, 'Mine');
  await call(updateSearch, A, { name: 'Renamed', pinned: true }, { slug: 'mine' });
  await call(saveDefault, A, { defaultSearch: 'renamed' });
  await call(deleteSearch, A, undefined, { slug: 'renamed' });

  assert.deepStrictEqual(audits.map(event => event.action),
    ['centre.search.save', 'centre.search.save', 'centre.search.update', 'centre.search.default', 'centre.search.delete']);
  assert.ok(!JSON.stringify(audits).includes('caribou'), JSON.stringify(audits));
});
