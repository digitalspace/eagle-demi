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
