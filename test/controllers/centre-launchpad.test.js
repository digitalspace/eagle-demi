'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const cosmos = require('../../src/db/cosmos-nosql');
const { mockRes } = require('../helpers/mock-res');
const { applications } = require('../../src/controllers/centre');
const { saveOrder, saveBookmarks } = require('../../src/controllers/centre-launchpad');

// Two users the eagle-admin-console mapper gives the same preferred_username; only sub differs.
const A = { preferred_username: 'Automated', sub: 'f8fb05eb-293b-408d-a2eb-b73851cdfcc8' };
const B = { preferred_username: 'Automated', sub: 'b60d1a25-6386-4a5c-bb3c-263a81ff95aa' };

/** A stand-in `userdata` container keyed on (partition, id), with Cosmos's 404 and 409 answers. */
function fakeUserdata(t) {
  const rows = new Map();
  const key = (id, partition) => `${partition}/${id}`;
  const fail = code => Object.assign(new Error(`cosmos ${code}`), { code });
  t.mock.method(cosmos, 'query', async () => ({ items: [] }));
  t.mock.method(cosmos, 'readItem', async (c, id, partition) => structuredClone(rows.get(key(id, partition)) || null));
  t.mock.method(cosmos, 'create', async (c, item) => {
    if (rows.has(key(item.id, item.userId))) throw fail(409);
    rows.set(key(item.id, item.userId), structuredClone(item));
    return item;
  });
  t.mock.method(cosmos, 'patch', async (c, id, partition, ops) => {
    const row = rows.get(key(id, partition));
    if (!row) throw fail(404);
    for (const { path, value } of ops) {
      const parts = path.split('/').slice(1);
      const last = parts.pop();
      parts.reduce((node, part) => node[part], row)[last] = value;
    }
    return row;
  });
  return rows;
}

const call = async (handler, user, body, params = {}) => {
  const res = mockRes();
  await handler({ user, body, params, headers: {} }, res);
  return res;
};

const tiles = async (user) => {
  const res = mockRes();
  await applications({ user }, res);
  return Object.fromEntries(res.body.map(app => [app.name, app]));
};

test('order and bookmarks are stored per sub, so one preferred_username does not share them', async (t) => {
  const rows = fakeUserdata(t);
  assert.strictEqual((await call(saveOrder, A, { order: ['intranet', 'epic_track'] })).statusCode, 200);
  const bookmark = { label: ' Work plans ', url: 'https://example.gov.bc.ca/plans' };
  assert.strictEqual((await call(saveBookmarks, A, { bookmarks: [bookmark] }, { app: 'epic_track' })).statusCode, 200);
  assert.deepStrictEqual([...rows.keys()], [`${A.sub}/launchpad`]);

  const forA = await tiles(A);
  assert.strictEqual(forA.intranet.sortOrder, 0);
  assert.strictEqual(forA.epic_track.sortOrder, 1);
  assert.strictEqual(forA.epic_engage.sortOrder, null);
  assert.deepStrictEqual(forA.epic_track.bookmarks, [{ label: 'Work plans', url: bookmark.url }]);
  // The order save is still there after the bookmark save.
  assert.deepStrictEqual(rows.get(`${A.sub}/launchpad`).order, ['intranet', 'epic_track']);

  const forB = await tiles(B);
  assert.ok(Object.values(forB).every(app => app.sortOrder === null && app.bookmarks.length === 0));
});

test('order refuses unknown, inactive and repeated app names', async (t) => {
  fakeUserdata(t);
  for (const order of [['nope'], ['eagle_centre'], ['epic_track', 'epic_track'], 'epic_track']) {
    const res = await call(saveOrder, A, { order });
    assert.strictEqual(res.statusCode, 400, JSON.stringify(order));
    assert.strictEqual(typeof res.body.error, 'string');
  }
});

test('bookmarks refuse a fourth entry, a non-http scheme and an over-long label or url', async (t) => {
  const rows = fakeUserdata(t);
  const ok = { label: 'Plans', url: 'https://example.gov.bc.ca/' };
  const refused = [
    [ok, ok, ok, ok],
    [{ label: 'x', url: 'javascript:alert(1)' }],
    [{ label: 'x', url: 'data:text/html,hi' }],
    [{ label: 'x', url: '/relative' }],
    [{ label: '', url: ok.url }],
    [{ label: 'x'.repeat(101), url: ok.url }],
    [{ label: 'x', url: `https://example.gov.bc.ca/${'a'.repeat(2048)}` }]
  ];
  for (const bookmarks of refused) {
    const res = await call(saveBookmarks, A, { bookmarks }, { app: 'epic_track' });
    assert.strictEqual(res.statusCode, 400, JSON.stringify(bookmarks).slice(0, 80));
    assert.strictEqual(typeof res.body.error, 'string');
  }
  assert.strictEqual(rows.size, 0);
  assert.strictEqual((await call(saveBookmarks, A, { bookmarks: [ok, ok, ok] }, { app: 'epic_track' })).statusCode, 200);
  assert.strictEqual((await call(saveBookmarks, A, { bookmarks: [ok] }, { app: 'nope' })).statusCode, 404);
});
