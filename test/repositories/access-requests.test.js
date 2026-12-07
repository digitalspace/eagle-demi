'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const cosmos = require('../../src/db/cosmos-nosql');
const accessRequests = require('../../src/repositories/access-requests');

const PENDING = {
  id: accessRequests.pendingId('epic_track', 'u1'), appName: 'epic_track', userId: 'u1', username: 'plee@idir',
  status: 'PENDING', createdAt: '2026-12-04T17:00:00.000Z', _etag: '"e1"'
};

function container(t, result) {
  const batches = [];
  t.mock.method(cosmos, 'getContainer', () => ({
    items: { batch: async (operations, partitionKey) => { batches.push({ operations, partitionKey }); return { result }; } }
  }));
  return batches;
}

test('a decision writes the decided copy and deletes the pending row in one batch in the app partition', async (t) => {
  const batches = container(t, [{ statusCode: 201 }, { statusCode: 204 }]);

  const decided = await accessRequests.decide(PENDING, { status: 'APPROVED', decidedBy: 'admin-sub' });

  assert.strictEqual(batches.length, 1);
  const [{ operations, partitionKey }] = batches;
  assert.strictEqual(partitionKey, 'epic_track');
  assert.deepStrictEqual(operations.map(op => op.operationType), ['Create', 'Delete']);
  assert.strictEqual(operations[1].id, PENDING.id);
  const body = operations[0].resourceBody;
  assert.notStrictEqual(body.id, PENDING.id);
  assert.strictEqual(body.status, 'APPROVED');
  assert.strictEqual(body.decidedBy, 'admin-sub');
  assert.strictEqual(body.userId, 'u1');
  assert.ok(!('_etag' in body));
  assert.deepStrictEqual(decided, body);
});

test('a second decision fails with the delete\'s status', async (t) => {
  container(t, [{ statusCode: 424 }, { statusCode: 404 }]);
  await assert.rejects(
    accessRequests.decide(PENDING, { status: 'REJECTED', decidedBy: 'admin-sub' }),
    err => err.statusCode === 404
  );
});

test('reopen writes the pending row back and deletes the decided copy in one batch', async (t) => {
  const batches = container(t, [{ statusCode: 201 }, { statusCode: 204 }]);

  await accessRequests.reopen({ ...PENDING, id: 'decided-uuid', status: 'APPROVED' }, PENDING);

  const [{ operations, partitionKey }] = batches;
  assert.strictEqual(partitionKey, 'epic_track');
  assert.deepStrictEqual(operations.map(op => [op.operationType, op.id || op.resourceBody.id]), [['Create', PENDING.id], ['Delete', 'decided-uuid']]);
  assert.strictEqual(operations[0].resourceBody.status, 'PENDING');
  assert.ok(!('_etag' in operations[0].resourceBody));
});

test('a pending row a concurrent call wrote first is returned with created false', async (t) => {
  t.mock.method(cosmos, 'create', async () => { throw Object.assign(new Error('conflict'), { code: 409 }); });
  t.mock.method(cosmos, 'readItem', async (container, id, pk) => (id === PENDING.id && pk === 'epic_track' ? PENDING : null));

  const { request, created } = await accessRequests.createPending({ appName: 'epic_track', userId: 'u1', username: 'plee@idir' });

  assert.strictEqual(created, false);
  assert.strictEqual(request, PENDING);
});

test('findById reads one partition when given the app and queries across partitions without it', async (t) => {
  const reads = [];
  const queries = [];
  t.mock.method(cosmos, 'readItem', async (...args) => { reads.push(args); return PENDING; });
  t.mock.method(cosmos, 'queryFirst', async (...args) => { queries.push(args); return PENDING; });

  await accessRequests.findById(PENDING.id, 'epic_track');
  assert.deepStrictEqual(reads, [['accessRequests', PENDING.id, 'epic_track']]);
  assert.strictEqual(queries.length, 0);

  await accessRequests.findById(PENDING.id);
  assert.strictEqual(reads.length, 1);
  assert.strictEqual(queries.length, 1);
  const [container, spec, options] = queries[0];
  assert.strictEqual(container, 'accessRequests');
  assert.deepStrictEqual(spec.parameters, [{ name: '@id', value: PENDING.id }]);
  assert.strictEqual(options, undefined, 'no partition key: the read crosses partitions');
});
