'use strict';

// GET /admin/map/loads and /admin/map/loads/:id: map admins only; `:id` carries the report summary.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const kc = require('../../src/centre/keycloak-admin');
const cosmos = require('../../src/db/cosmos-nosql');
const { mockRes } = require('../helpers/mock-res');
const { useEnv } = require('../helpers/sync-out-eagle');
const { listLoads, getLoad } = require('../../src/controllers/map/admin-loads');

const SUB = '0b0b0b0b-0000-4000-8000-000000000001';
const MAP_ADMIN = { id: 'g-admin', name: 'ADMIN', path: '/MAP/ADMIN', attributes: { level: ['2'] } };
const LOAD = {
  id: 'load:load-1', type: 'load', loadId: 'load-1', layer: 'eao-project-features', status: 'committed', _etag: '"e1"',
  report: { ok: true, counts: { rows: 6 }, warningCount: 1, warnings: [{ code: 'unmatched-track-id', trackId: '999', count: 1 }] }
};

function caller(t, groups) {
  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read' });
  t.mock.method(kc, 'userGroups', async () => groups);
  t.mock.method(cosmos, 'readItem', async () => structuredClone(LOAD));
  t.mock.method(cosmos, 'query', async () => ({ items: [{ loadId: 'load-1', status: 'committed' }] }));
  return { user: { sub: SUB, realm_access: { roles: ['staff'] } }, query: {}, params: { id: 'load-1' } };
}

test('a staff caller without map admin gets 403 on both load routes', async (t) => {
  const req = caller(t, []);
  const list = mockRes();
  const one = mockRes();
  await listLoads(req, list);
  await getLoad(req, one);
  assert.strictEqual(list.statusCode, 403);
  assert.strictEqual(one.statusCode, 403);
});

test('a map admin reads a load with its report summary', async (t) => {
  const res = mockRes();
  await getLoad(caller(t, [MAP_ADMIN]), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.report.warnings[0].trackId, '999');
  assert.strictEqual(res.body._etag, undefined);
});

test('a map admin lists loads', async (t) => {
  const res = mockRes();
  await listLoads(caller(t, [MAP_ADMIN]), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.items[0].loadId, 'load-1');
});
