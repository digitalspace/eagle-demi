'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const documents = require('../../src/repositories/documents');
const { systemAccess } = require('../../src/helpers/access-sql');

/** Serve `pages` in order and return the calls made for them. */
function servePages(tt, pages) {
  const left = [...pages];
  const { mock } = tt.mock.method(cosmos, 'query', async () => left.shift());
  return () => mock.calls.map(({ arguments: [, spec, options] }) => ({ spec, options }));
}

// Here, not in the backfill's tests: those run on a double with its own copy of the projection. The
// no-project twin's SELECT is pinned in `repositories.test.js`.
test('parentFieldRowsForProject selects the read[] the walk copies onto chunks', async (t) => {
  const calls = servePages(t, [{ items: [] }]);

  await documents.parentFieldRowsForProject(systemAccess(), '207');

  const columns = calls()[0].spec.query.split(' FROM ')[0].replace('SELECT ', '').split(', ');
  assert.ok(columns.includes('c.read'), `read is missing from: ${columns}`);
});

test('listParentFieldsPending for one project reads every page of that partition only', async (t) => {
  const calls = servePages(t, [
    { items: [{ id: 'd1', projectId: '207' }], continuationToken: 'page2' },
    { items: [{ id: 'd2', projectId: '207' }] }
  ]);

  const rows = await documents.listParentFieldsPending(systemAccess(), { projectId: 207 });

  assert.deepStrictEqual(rows.map(row => row.id), ['d1', 'd2']);
  assert.deepStrictEqual(calls().map(call => call.options),
    [{ partitionKey: '207' }, { partitionKey: '207', continuationToken: 'page2' }]);
  const { query, parameters } = calls()[0].spec;
  assert.match(query, /c\.projectId = @projectId/);
  assert.match(query, /c\.parentFieldsPending = @pending/);
  assert.ok(parameters.some(p => p.name === '@projectId' && p.value === '207'));
});
