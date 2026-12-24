'use strict';

/** The intake store against a stubbed Cosmos client: settle only lands on a pending row. */

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const store = require('../../src/intake/store');

const ROW = { id: 'doc-1', projectId: 'proj-1' };

/** The widest field set a release settles: content type, requested read and a publish refusal. */
const WIDEST_RELEASE = {
  scanStatus: 'clean', scanResult: 'No threats found', scannedAt: '2026-11-30T19:10:00.000Z',
  scanSizeBytes: 136, s3Key: 'proj-1/doc1.pdf', fileSize: 136, uploadSha256: 'ab'.repeat(32),
  mimeType: 'application/pdf', read: ['staff'], isPublished: false, publishRefused: 'project-not-public'
};

/** Patches that passed the real `cosmos.patch` checks; with no COSMOS_ENDPOINT nothing is sent. */
function recordPatches(t) {
  const realPatch = cosmos.patch;
  const sent = [];
  t.mock.method(cosmos, 'patch', async (...args) => {
    await realPatch(...args);
    sent.push(args);
    return {};
  });
  return sent;
}

test('settle writes the widest release in the row\'s partition, guarded on pending, status last', async (t) => {
  const sent = recordPatches(t);

  assert.strictEqual(await store.settle(ROW, WIDEST_RELEASE), true);

  const target = ['documents', 'doc-1', 'proj-1'];
  assert.deepStrictEqual(sent.map(args => args.slice(0, 3)), [target, target]);
  assert.ok(sent.every(args => /c\.scanStatus = 'pending'/.test(args[4])), 'every patch guarded on pending');
  const fieldsOf = ops => Object.fromEntries(ops.map(o => [o.path.slice(1), o.value]));
  const { updatedAt, ...written } = { ...fieldsOf(sent[0][3]), ...fieldsOf(sent[1][3]) };
  assert.deepStrictEqual(written, WIDEST_RELEASE);
  assert.ok(updatedAt);
  assert.strictEqual(fieldsOf(sent[1][3]).scanStatus, 'clean');
  assert.strictEqual(fieldsOf(sent[0][3]).scanStatus, undefined);
});

test('settle sends no status patch after a 412 on the detail patch', async (t) => {
  const sent = [];
  t.mock.method(cosmos, 'patch', async (...args) => {
    sent.push(args[3]);
    throw Object.assign(new Error('precondition'), { code: 412 });
  });

  assert.strictEqual(await store.settle(ROW, WIDEST_RELEASE), false);
  assert.strictEqual(sent.length, 1);
  assert.ok(!sent[0].some(o => o.path === '/scanStatus'));
});

test('markPublishRefused sets only publishRefused, guarded on a released row', async (t) => {
  let call;
  t.mock.method(cosmos, 'patch', async (...args) => { call = args; return {}; });

  assert.strictEqual(await store.markPublishRefused(ROW, 'project-not-public'), true);
  const [container, id, partition, ops, condition] = call;
  assert.deepStrictEqual([container, id, partition], ['documents', 'doc-1', 'proj-1']);
  assert.deepStrictEqual(ops, [{ op: 'set', path: '/publishRefused', value: 'project-not-public' }]);
  assert.match(condition, /c\.scanStatus = 'clean'/);
});

test('markPublishRefused reports false on a row that is not released (412)', async (t) => {
  t.mock.method(cosmos, 'patch', async () => { throw Object.assign(new Error('precondition'), { code: 412 }); });

  assert.strictEqual(await store.markPublishRefused(ROW, 'project-not-public'), false);
});

test('settle reports false when the row is no longer pending (412)', async (t) => {
  t.mock.method(cosmos, 'patch', async () => { throw Object.assign(new Error('precondition'), { code: 412 }); });

  assert.strictEqual(await store.settle(ROW, { scanStatus: 'clean' }), false);
});

test('settle rethrows any other Cosmos failure', async (t) => {
  t.mock.method(cosmos, 'patch', async () => { throw Object.assign(new Error('throttled'), { code: 429 }); });

  await assert.rejects(store.settle(ROW, { scanStatus: 'clean' }), /throttled/);
});

test('scannedBytesBetween sums numeric sizes of rows scanned in the window', async (t) => {
  let spec;
  t.mock.method(cosmos, 'queryValue', async (_container, s) => { spec = s; return 1234; });

  const total = await store.scannedBytesBetween('2026-10-01', '2026-11-01');

  assert.strictEqual(total, 1234);
  const params = Object.fromEntries(spec.parameters.map(p => [p.name, p.value]));
  assert.deepStrictEqual(params, { '@from': '2026-10-01', '@to': '2026-11-01' });
  assert.match(spec.query, /SUM\(c\.scanSizeBytes\)/);
  assert.match(spec.query, /c\.scannedAt >= @from AND c\.scannedAt < @to AND IS_NUMBER\(c\.scanSizeBytes\)/);
});

test('scannedBytesBetween reads an empty month as 0', async (t) => {
  t.mock.method(cosmos, 'queryValue', async () => null);

  assert.strictEqual(await store.scannedBytesBetween('2026-10-01', '2026-11-01'), 0);
});

test('listPending asks for one page of pending rows, oldest first, with the fields a release reads', async (t) => {
  let call;
  t.mock.method(cosmos, 'query', async (...args) => { call = args; return { items: [ROW], continuationToken: 'next' }; });

  const page = await store.listPending({ pageSize: 100, continuationToken: 'this' });

  assert.deepStrictEqual(page, { items: [ROW], continuationToken: 'next' });
  const [container, spec, options] = call;
  assert.strictEqual(container, 'documents');
  assert.deepStrictEqual(options, { maxItemCount: 100, continuationToken: 'this' });
  assert.deepStrictEqual(spec.parameters, [{ name: '@pending', value: 'pending' }]);
  assert.match(spec.query, /^SELECT c\.id, c\.projectId, c\.createdAt, c\.requestedRead, c\.s3Key, c\.fileExt, c\.scanRewrites FROM c /);
  assert.match(spec.query, /WHERE c\.scanStatus = @pending ORDER BY c\.createdAt ASC$/);
});

test('countPendingAfter counts pending rows created after the given time', async (t) => {
  let spec;
  t.mock.method(cosmos, 'queryValue', async (_container, s) => { spec = s; return 150; });

  assert.strictEqual(await store.countPendingAfter('2026-10-14T12:00:00.000Z'), 150);
  const params = Object.fromEntries(spec.parameters.map(p => [p.name, p.value]));
  assert.deepStrictEqual(params, { '@pending': 'pending', '@after': '2026-10-14T12:00:00.000Z' });
  assert.match(spec.query, /COUNT\(1\) FROM c WHERE c\.scanStatus = @pending AND c\.createdAt > @after/);
});

test('listStalePending asks for pending rows created before the cutoff', async (t) => {
  let spec;
  t.mock.method(cosmos, 'query', async (_container, s) => { spec = s; return { items: [ROW] }; });

  const rows = await store.listStalePending('2026-10-14T12:00:00.000Z');

  assert.deepStrictEqual(rows, [ROW]);
  const params = Object.fromEntries(spec.parameters.map(p => [p.name, p.value]));
  assert.deepStrictEqual(params, { '@pending': 'pending', '@cutoff': '2026-10-14T12:00:00.000Z' });
  assert.match(spec.query, /c\.scanStatus = @pending AND c\.createdAt < @cutoff/);
  // The timeout pass derives the object key of a row without s3Key from these, and restarts a rewritten one's wait.
  assert.match(spec.query, /^SELECT c\.id, c\.projectId, c\.createdAt, c\.s3Key, c\.fileExt, c\.scanRewrites FROM c /);
});

test('listForProject reads one partition for the given statuses since the given time, newest first', async (t) => {
  let call;
  t.mock.method(cosmos, 'query', async (...args) => { call = args; return { items: [ROW] }; });

  const rows = await store.listForProject('proj-1', ['pending', 'rejected'], '2026-10-28T00:00:00.000Z');

  assert.deepStrictEqual(rows, [ROW]);
  const [container, spec, options] = call;
  assert.strictEqual(container, 'documents');
  assert.deepStrictEqual(options, { partitionKey: 'proj-1' });
  const params = Object.fromEntries(spec.parameters.map(p => [p.name, p.value]));
  assert.deepStrictEqual(params, {
    '@projectId': 'proj-1', '@statuses': ['pending', 'rejected'], '@since': '2026-10-28T00:00:00.000Z'
  });
  assert.match(spec.query,
    /WHERE c\.projectId = @projectId AND ARRAY_CONTAINS\(@statuses, c\.scanStatus\) AND c\.createdAt >= @since/);
  assert.match(spec.query, /ORDER BY c\.createdAt DESC$/);
  assert.match(spec.query, /c\.publishOnRelease,/);
  for (const field of ['documentSource', 'datePosted', 'type', 'milestone', 'legislation', 'documentAuthor']) {
    assert.match(spec.query, new RegExp(`c\\.${field}[, ]`));
  }
});
