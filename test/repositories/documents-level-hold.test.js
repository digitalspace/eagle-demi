'use strict';

// A level write's hold fields: the reason travels with the stamp, and a cleared hold or a take-over
// drops the level-3 release marker.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const documents = require('../../src/repositories/documents');
const { systemAccess } = require('../../src/helpers/access-sql');

/** The patch `setPublished` sends, as path -> op. */
async function patchOf(t, level, options) {
  let sent;
  t.mock.method(cosmos, 'patch', async (_container, _id, _pk, ops) => { sent = ops; return {}; });
  await documents.setPublished('d1', '207', level, options);
  return new Map(sent.map(op => [op.path, op]));
}

test('clearing the hold clears its reason and the level-3 marker', async (t) => {
  const ops = await patchOf(t, 4, { levelHeldAt: null });

  assert.strictEqual(ops.get('/levelHeldReason').value, null);
  assert.strictEqual(ops.get('/levelThreeReleasedAt').value, null);
});

test('a stamp with no reason, as moveImage sends, writes the reason null', async (t) => {
  const ops = await patchOf(t, 2, { levelHeldAt: '2026-12-01T00:00:00.000Z' });

  assert.strictEqual(ops.get('/levelHeldReason').value, null);
});

test('no hold option, as the sealed release sends, leaves reason and marker as stored', async (t) => {
  const ops = await patchOf(t, 2, {});

  assert.ok(!ops.has('/levelHeldReason') && !ops.has('/levelThreeReleasedAt'), [...ops.keys()].join(', '));
});

test('read and ownRead are written as given, and a take-over drops the marker', async (t) => {
  const ops = await patchOf(t, 2, { read: ['staff'], ownRead: ['staff', 'idir'], takeOver: true });

  assert.deepStrictEqual(ops.get('/read').value, ['staff']);
  assert.deepStrictEqual(ops.get('/ownRead').value, ['staff', 'idir']);
  assert.strictEqual(ops.get('/isPublished').value, false);
  assert.strictEqual(ops.get('/sourceSystem').value, 'demi');
  assert.strictEqual(ops.get('/syncVersion').op, 'incr');
  assert.strictEqual(ops.get('/levelThreeReleasedAt').value, null);
});

test('an eagle-admin reason never replaces another reason on a held row', () => {
  const held = { levelHeldAt: '2026-10-01T00:00:00.000Z', levelHeldReason: 'incident 12' };
  const stamp = '2026-12-01T00:00:00.000Z';

  assert.strictEqual(documents.levelHeldReasonAfter(held, null, 'x'), null);
  assert.strictEqual(documents.levelHeldReasonAfter(held, undefined, ' legal hold '), 'legal hold');
  assert.strictEqual(documents.levelHeldReasonAfter(held, undefined, 'Unpublished in eagle-admin'), undefined);
  assert.strictEqual(documents.levelHeldReasonAfter(held, stamp, 'Comment attachment rejected'), 'incident 12');
  assert.strictEqual(documents.levelHeldReasonAfter({}, stamp, 'Comment attachment rejected'),
    'Comment attachment rejected');
});

test('the owned-copies read returns a taken-over row and no Eagle-sourced one', async (t) => {
  const rows = [
    { id: 'a1', eagleId: 'a1', projectId: '207', sourceSystem: 'demi' },
    { id: 'e1', eagleId: 'e1', projectId: '207', sourceSystem: 'eagle' }
  ];
  t.mock.method(cosmos, 'query', async (_container, spec) => {
    const wanted = spec.parameters.find(p => p.name === '@sourceSystem').value;
    return { items: rows.filter(row => row.sourceSystem === wanted) };
  });

  const owned = await documents.listOwnedCopies(systemAccess());

  assert.deepStrictEqual(owned.map(row => row.id), ['a1']);
});

test('the owned-copies count filters exactly as the owned-copies read', async (t) => {
  const specs = [];
  t.mock.method(cosmos, 'query', async (_container, spec) => { specs.push(spec); return { items: [] }; });
  t.mock.method(cosmos, 'queryValue', async (_container, spec) => { specs.push(spec); return 0; });
  const access = { tier: 'public', roles: ['public'] };

  await documents.listOwnedCopies(access);
  await documents.countOwnedCopies(access);

  const where = spec => ({ where: spec.query.slice(spec.query.indexOf(' FROM c WHERE ')), parameters: spec.parameters });
  const [list, count] = specs.map(where);
  assert.deepStrictEqual(count, list);
});
