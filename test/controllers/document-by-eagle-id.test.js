'use strict';

// Links made from Eagle's record name a DEMI upload by its Eagle id. The real routes, controller and
// document repository run over rows a fake Cosmos filters by the SQL it is sent.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');

const cosmos = require('../../src/db/cosmos-nosql');
const storage = require('../../src/storage');
const { forgetParents } = require('../../src/repositories/parent-gate');
const { useConfig } = require('../helpers/use-config');
const { evaluate } = require('../helpers/updates-store');
const { withServer } = require('../helpers/with-server');

const EAGLE_ID = '6b11bd6698ecaf914c07660e';
const SIGNED = 'https://store.example/signed';
const STAFF = { authorization: `Bearer ${jwt.sign({ sub: 'kc-1', realm_access: { roles: ['staff'] } }, 'suite-only')}` };
const UPLOAD = {
  id: 'demi-doc-1', projectId: '207', sourceSystem: 'demi', eagleId: EAGLE_ID, scanStatus: 'clean', displayName: 'Report',
  s3Key: '207/report.pdf', read: ['staff', 'idir', 'public'], isPublished: true
};
const STAFF_ONLY = { read: ['staff'], isPublished: false };

/** Serve `rows` as the documents container; returns the options of each documents lookup. */
function world(t, rows) {
  forgetParents();
  t.after(() => forgetParents());
  useConfig(t, { keycloakEnabled: false });
  const lookups = [];
  t.mock.method(cosmos, 'query', async () => ({ items: [] }));
  t.mock.method(cosmos, 'readItem', async (_container, id, pk) =>
    structuredClone(rows.find(row => row.id === id && row.projectId === pk)) ?? null);
  t.mock.method(cosmos, 'queryFirst', async (container, spec, options) => {
    if (container !== 'documents') return null;
    lookups.push(options);
    const where = /^SELECT \* FROM c WHERE (.+)$/s.exec(spec.query)[1];
    const params = Object.fromEntries(spec.parameters.map(p => [p.name, p.value]));
    return structuredClone(rows.find(row => evaluate(where, row, params) &&
      (options.partitionKey === undefined || row.projectId === options.partitionKey))) ?? null;
  });
  t.mock.method(storage, 'getDownloadUrl', async () => SIGNED);
  t.mock.method(storage, 'statObject', async () => ({ size: 10, contentType: 'application/pdf' }));
  return lookups;
}

async function call(path, init) {
  let answer;
  await withServer(async (request) => {
    const res = await request(`/api/documents/${path}`, init);
    answer = { status: res.status, location: res.headers.get('location'), text: await res.text() };
  });
  return answer;
}

test('a public upload opens by its Eagle id on every route', async (t) => {
  world(t, [UPLOAD]);

  const record = await call(EAGLE_ID);
  assert.strictEqual(record.status, 200);
  assert.strictEqual(JSON.parse(record.text).id, UPLOAD.id);
  assert.strictEqual(JSON.parse((await call(`${EAGLE_ID}/download`)).text).url, SIGNED);
  assert.strictEqual((await call(`${EAGLE_ID}/download?redirect=1`)).location, SIGNED);
  assert.strictEqual((await call(`${EAGLE_ID}/download`, { method: 'HEAD' })).status, 200);
});

test('a staff-only upload answers 404 by Eagle id without sign-in, and opens for staff', async (t) => {
  world(t, [{ ...UPLOAD, ...STAFF_ONLY }]);

  for (const path of [EAGLE_ID, `${EAGLE_ID}/download`]) {
    assert.strictEqual((await call(path)).status, 404, path);
    assert.strictEqual((await call(path, { headers: STAFF })).status, 200, path);
  }
});

for (const [what, fields] of [
  ['an unscanned', { scanStatus: 'pending' }],
  ['a deleted', { isDeleted: true }],
  ['a sealed', { read: ['compliance'], isPublished: false, sealedAt: '2026-09-01T00:00:00.000Z' }]
]) {
  test(`${what} upload answers 404 by Eagle id, to staff too`, async (t) => {
    world(t, [{ ...UPLOAD, ...fields }]);

    for (const path of [EAGLE_ID, `${EAGLE_ID}/download`]) {
      assert.strictEqual((await call(path, { headers: STAFF })).status, 404, path);
    }
  });
}

test('a document stored under its Eagle id, live or deleted, costs one lookup', async (t) => {
  const eagleDoc = { ...UPLOAD, id: EAGLE_ID, sourceSystem: 'eagle' };
  const lookups = world(t, [eagleDoc]);
  assert.strictEqual((await call(`${EAGLE_ID}/download`)).status, 200);
  assert.strictEqual(lookups.length, 1);

  eagleDoc.isDeleted = true;
  assert.strictEqual((await call(`${EAGLE_ID}/download`)).status, 404);
  assert.strictEqual(lookups.length, 2);
});

test('an id that is no Eagle id is looked up once', async (t) => {
  const lookups = world(t, [UPLOAD]);

  assert.strictEqual((await call('no-such-id')).status, 404);
  assert.strictEqual(lookups.length, 1);
});

test('a named project limits the Eagle id lookup to its rows', async (t) => {
  world(t, [UPLOAD]);

  assert.strictEqual((await call(`${EAGLE_ID}?project=207`)).status, 200);
  assert.strictEqual((await call(`${EAGLE_ID}?project=208`)).status, 404);
});
