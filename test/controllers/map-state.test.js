'use strict';

// The saved map state against an in-memory `userdata` container whose replace honours the etag.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const audit = require('../../src/utils/audit');
const controller = require('../../src/controllers/map/state');
const { mockRes } = require('../helpers/mock-res');

const ALICE = '0a0a0a0a-0000-4000-8000-000000000001';
const BOB = '0b0b0b0b-0000-4000-8000-000000000002';
const STATE = {
  applied: [{ layer: 'eao-project-features', opacity: 0.8 }],
  favourites: [{ layer: 'WHSE_ADMIN_BOUNDARIES.PIP_CONSULTATION_AREAS_SP', folder: 'f-1' }],
  folders: [{ id: 'f-1', name: 'Consultation' }]
};

function userdataStore(t) {
  const items = new Map();
  let revision = 0;
  const key = (id, partition) => `${partition}|${id}`;
  const stamp = item => ({ ...structuredClone(item), _etag: `"${++revision}"` });
  t.mock.method(cosmos, 'readItem', async (c, id, partition) => structuredClone(items.get(key(id, partition)) || null));
  t.mock.method(cosmos, 'create', async (c, item) => {
    if (items.has(key(item.id, item.userId))) throw Object.assign(new Error('Conflict'), { code: 409 });
    items.set(key(item.id, item.userId), stamp(item));
    return structuredClone(items.get(key(item.id, item.userId)));
  });
  t.mock.method(cosmos, 'replace', async (c, id, partition, item, etag) => {
    const current = items.get(key(id, partition));
    if (!current) throw Object.assign(new Error('Not Found'), { code: 404 });
    if (etag && etag !== current._etag) throw Object.assign(new Error('Precondition Failed'), { code: 412 });
    items.set(key(id, partition), stamp(item));
    return structuredClone(items.get(key(id, partition)));
  });
  const audits = [];
  t.mock.method(audit, 'auditEvent', (req, event) => audits.push(event));
  return { items, audits };
}

const caller = (sub, extra = {}) => ({ user: { sub, realm_access: { roles: ['staff'] } }, query: {}, params: {}, headers: {}, ...extra });
const save = (sub, body, ifMatch) => call(controller.putMapState, caller(sub, { body, headers: ifMatch ? { 'if-match': ifMatch } : {} }));

async function call(handler, req) {
  const res = mockRes();
  await handler(req, res);
  return res;
}

test('the state is stored under the token sub, and another user sees only their own', async (t) => {
  const store = userdataStore(t);
  assert.strictEqual((await save(ALICE, STATE)).statusCode, 201);

  assert.deepStrictEqual([...store.items.keys()], [`${ALICE}|map:state`]);
  const bob = await call(controller.getMapState, caller(BOB));
  assert.deepStrictEqual(bob.body, { applied: [], favourites: [], folders: [], updatedAt: null });
  assert.strictEqual(bob.headers.etag, undefined);
  const alice = await call(controller.getMapState, caller(ALICE));
  assert.deepStrictEqual(alice.body.favourites, STATE.favourites);
  assert.strictEqual(alice.headers['cache-control'], 'private, no-store');
});

test('a save over a stale ETag gets 412, and a save with no If-Match over a saved state gets 428', async (t) => {
  const store = userdataStore(t);
  const first = await save(ALICE, STATE);
  const second = await save(ALICE, { ...STATE, applied: [] }, first.headers.etag);
  assert.strictEqual(second.statusCode, 200);

  assert.strictEqual((await save(ALICE, STATE, first.headers.etag)).statusCode, 412);
  assert.strictEqual((await save(ALICE, STATE)).statusCode, 428);
  const read = await call(controller.getMapState, caller(ALICE));
  assert.deepStrictEqual(read.body.applied, []);
  assert.strictEqual(read.headers.etag, second.headers.etag);
  assert.deepStrictEqual(store.audits.map(event => event.action), ['map.state.update', 'map.state.update']);
});

test('a state over its limits or with a dangling folder is refused and nothing is stored', async (t) => {
  const store = userdataStore(t);
  const applied = Array.from({ length: 51 }, (_, i) => ({ layer: `layer-${i}`, opacity: 1 }));

  assert.strictEqual((await save(ALICE, { ...STATE, applied })).statusCode, 400);
  assert.strictEqual((await save(ALICE, { ...STATE, folders: [] })).statusCode, 400);
  assert.strictEqual((await save(ALICE, { ...STATE, userId: BOB })).statusCode, 400);
  const twice = await save(ALICE, { ...STATE, applied: [STATE.applied[0], { ...STATE.applied[0], opacity: 0.2 }] });
  assert.match(twice.body.error, /eao-project-features is listed twice/);
  assert.strictEqual(store.items.size, 0);
});

test('a state within every list limit but over 96 KB as JSON is refused', async (t) => {
  const store = userdataStore(t);
  // Control characters escape to six bytes each, so valid names can still push the body past the cap.
  const folders = Array.from({ length: 50 }, (_, i) => ({ id: String(i).padStart(64, '0'), name: `${'\u0001'.repeat(119)}x` }));
  const favourites = Array.from({ length: 200 }, (_, i) => ({ layer: `L${i}`.padEnd(200, 'x'), folder: folders[0].id }));
  const applied = favourites.slice(0, 50).map(({ layer }) => ({ layer, opacity: 1 }));

  const res = await save(ALICE, { applied, favourites, folders });
  assert.match(res.body.error, /at most 98304 bytes/);
  assert.strictEqual(store.items.size, 0);
});

test('a save naming a revision that no longer exists gets 412', async (t) => {
  userdataStore(t);
  assert.strictEqual((await save(ALICE, STATE, '"7"')).statusCode, 412);
});

test('folder names are stored trimmed', async (t) => {
  userdataStore(t);
  await save(ALICE, { ...STATE, folders: [{ id: 'f-1', name: '  Consultation  ' }] });
  const read = await call(controller.getMapState, caller(ALICE));
  assert.strictEqual(read.body.folders[0].name, 'Consultation');
});
