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

test('an entry with an unknown key or a bad optional field is refused', async (t) => {
  const store = userdataStore(t);
  const [applied] = STATE.applied;
  const [favourite] = STATE.favourites;

  for (const body of [
    { ...STATE, applied: [{ ...applied, colour: 'red' }] },
    { ...STATE, favourites: [{ ...favourite, sortOrder: 1 }] },
    { ...STATE, folders: [{ ...STATE.folders[0], open: true }] },
    { ...STATE, applied: [{ ...applied, title: 'x'.repeat(201) }] },
    { ...STATE, favourites: [{ ...favourite, packageId: 'x'.repeat(101) }] },
    { ...STATE, favourites: [{ ...favourite, description: 'x'.repeat(1001) }] },
    { ...STATE, applied: [{ ...applied, lastUpdated: '2024-02-30' }] },
    { ...STATE, applied: [{ ...applied, lastUpdated: '2024-02-01T00:00:00Z' }] },
    { ...STATE, folders: [{ ...STATE.folders[0], collapsed: 'yes' }] }
  ]) {
    assert.strictEqual((await save(ALICE, body)).statusCode, 400, JSON.stringify(body));
  }
  assert.strictEqual(store.items.size, 0);
});

test('catalogue details on applied and favourite entries and a collapsed folder round-trip', async (t) => {
  userdataStore(t);
  const details = { title: 'Consultation areas', packageId: 'a1b2c3d4-0000-4000-8000-000000000003', description: 'Areas to consult.', lastUpdated: '2024-02-29' };
  const body = {
    applied: [{ ...STATE.applied[0], ...details }],
    favourites: [{ ...STATE.favourites[0], ...details }],
    folders: [{ ...STATE.folders[0], collapsed: true }]
  };

  assert.strictEqual((await save(ALICE, body)).statusCode, 201);
  const read = await call(controller.getMapState, caller(ALICE));
  assert.deepStrictEqual({ applied: read.body.applied, favourites: read.body.favourites, folders: read.body.folders }, body);
});

test('every list full with each text field at its cap fits, and control characters past 1280 KB do not', async (t) => {
  const store = userdataStore(t);
  const wide = n => '€'.repeat(n);
  const layer = i => `L${i}`.padEnd(200, 'x');
  const details = { title: wide(200), packageId: wide(100), description: wide(1000), lastUpdated: '2024-02-29' };
  const folders = Array.from({ length: 50 }, (_, i) => ({ id: String(i).padStart(64, '0'), name: wide(120), collapsed: false }));
  const favourites = Array.from({ length: 200 }, (_, i) => ({ layer: layer(i), folder: folders[0].id, ...details }));
  const applied = Array.from({ length: 50 }, (_, i) => ({ layer: layer(i), opacity: 0.30000000000000004, ...details }));
  assert.strictEqual((await save(ALICE, { applied, favourites, folders })).statusCode, 201);

  // Control characters escape to six bytes each, so valid text can still push the body past the cap.
  const description = '\u0001'.repeat(1000);
  const res = await save(BOB, {
    applied: applied.map(({ layer: key }) => ({ layer: key, opacity: 1, description })),
    favourites: favourites.map(({ layer: key }) => ({ layer: key, folder: null, description })),
    folders: []
  });
  assert.match(res.body.error, /at most 1310720 bytes/);
  assert.strictEqual(store.items.size, 1);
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
