'use strict';

/**
 * `readForWrite`: the unfiltered existence check a mirror write makes before it chooses create or
 * an etag-guarded replace. It skips `canRead`, so it must stay on the write side.
 */

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const cosmos = require('../../src/db/cosmos-nosql');
const commentPeriods = require('../../src/repositories/comment-periods');
const comments = require('../../src/repositories/comments');
const documents = require('../../src/repositories/documents');
const lists = require('../../src/repositories/lists');
const projects = require('../../src/repositories/projects');
const { logger } = require('../../src/utils/logger');

const SRC = path.join(__dirname, '..', '..', 'src');

/** One stored row per partition key, answered by point read or by the cross-partition query. */
function stored(t, rows) {
  const queries = [];
  t.mock.method(cosmos, 'readItem', async (_container, id, pk) =>
    rows.find(r => r.id === id && r.pk === pk) || null);
  t.mock.method(cosmos, 'query', async (container, spec) => {
    queries.push({ container, spec });
    const id = spec.parameters.find(p => p.name === '@id').value;
    return { items: rows.filter(r => r.id === id), continuationToken: undefined, requestCharge: 0 };
  });
  return queries;
}

test('readForWrite on the parent-partitioned mirrors', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test('a period in the named project is one point read, no query', async () => {
    const queries = stored(t, [{ id: 'p1', pk: '207' }]);

    const row = await commentPeriods.readForWrite('p1', '207');

    assert.deepStrictEqual({ row, queries }, { row: { id: 'p1', pk: '207' }, queries: [] });
  });

  await t.test('a comment in the named period is one point read, no query', async () => {
    const queries = stored(t, [{ id: 'c1', pk: 'period1' }]);

    const row = await comments.readForWrite('c1', 'period1');

    assert.deepStrictEqual({ row, queries }, { row: { id: 'c1', pk: 'period1' }, queries: [] });
  });

  await t.test('a row that moved parent is found across partitions, with no ACL predicate', async () => {
    const queries = stored(t, [{ id: 'p1', pk: '208', read: ['compliance'] }]);

    const row = await commentPeriods.readForWrite('p1', '207');

    assert.deepStrictEqual(row, { id: 'p1', pk: '208', read: ['compliance'] });
    assert.doesNotMatch(queries[0].spec.query, /read/);
  });

  await t.test('an id held in two partitions, neither expected, is refused and logged without content', async () => {
    stored(t, [
      { id: 'c1', pk: 'a', periodId: 'a', comment: 'secret text' },
      { id: 'c1', pk: 'b', periodId: 'b' }
    ]);
    const logged = [];
    t.mock.method(logger, 'error', (message, meta) => { logged.push(meta); });

    await assert.rejects(comments.readForWrite('c1', 'z'), { code: 'DUPLICATE_ID' });

    assert.deepStrictEqual(logged, [{ container: 'comments', id: 'c1', partitionKeys: ['a', 'b'] }]);
  });

  await t.test('a document in the expected partition wins over a copy elsewhere, with no query', async () => {
    const queries = stored(t, [
      { id: 'd1', pk: '207', projectId: '207' },
      { id: 'd1', pk: '208', projectId: '208' }
    ]);

    const row = await documents.readForWrite('d1', '207');

    assert.deepStrictEqual({ row, queries }, { row: { id: 'd1', pk: '207', projectId: '207' }, queries: [] });
  });

  await t.test('a document held in two other partitions is refused', async () => {
    stored(t, [{ id: 'd1', pk: '207', projectId: '207' }, { id: 'd1', pk: '208', projectId: '208' }]);
    t.mock.method(logger, 'error', () => {});

    await assert.rejects(documents.readForWrite('d1', '209'), { code: 'DUPLICATE_ID' });
  });

  await t.test('the two copies of a half-finished move are one document, and the marked copy wins', async () => {
    stored(t, [
      { id: 'd1', pk: '207', projectId: '207' },
      { id: 'd1', pk: '208', projectId: '208', movedFromProjectId: '207' }
    ]);

    const row = await documents.readForWrite('d1', '209');

    assert.deepStrictEqual(row, { id: 'd1', pk: '208', projectId: '208', movedFromProjectId: '207' });
  });

  await t.test('a marker naming a third partition does not excuse a duplicate', async () => {
    stored(t, [
      { id: 'd1', pk: '207', projectId: '207' },
      { id: 'd1', pk: '208', projectId: '208', movedFromProjectId: '100' }
    ]);
    t.mock.method(logger, 'error', () => {});

    await assert.rejects(documents.readForWrite('d1', '209'), { code: 'DUPLICATE_ID' });
  });

  await t.test('a project by Eagle id is found with no ACL predicate', async () => {
    const specs = [];
    t.mock.method(cosmos, 'query', async (_container, spec) => {
      specs.push(spec);
      return { items: [{ id: '207', eagleId: '588511d0aaecd9001b825604' }] };
    });

    const row = await projects.readForWriteByEagleId('588511d0aaecd9001b825604');

    assert.strictEqual(row.id, '207');
    assert.doesNotMatch(specs[0].query, /read/);
    assert.match(specs[0].query, /\bc\.eagleId = @eagleId\b/);
    assert.deepStrictEqual(specs[0].parameters,
      [{ name: '@eagleId', value: '588511d0aaecd9001b825604' }]);
  });

  await t.test('an organization by Eagle id is one partition, with no ACL predicate', async () => {
    const calls = [];
    t.mock.method(cosmos, 'query', async (container, spec, options) => {
      calls.push({ container, spec, options });
      return { items: [{ id: 'native-1', kind: 'Organization', eagleId: '58850f69aaecd9001b8085cc' }] };
    });

    const row = await lists.readForWriteByEagleId('58850f69aaecd9001b8085cc', lists.KINDS.ORGANIZATION);

    assert.strictEqual(row.id, 'native-1');
    assert.strictEqual(calls[0].container, 'lists');
    assert.deepStrictEqual(calls[0].options, { partitionKey: 'Organization' });
    assert.doesNotMatch(calls[0].spec.query, /read/);
    assert.deepStrictEqual(calls[0].spec.parameters, [
      { name: '@kind', value: 'Organization' }, { name: '@eagleId', value: '58850f69aaecd9001b8085cc' }
    ]);
  });

  const EAGLE_ID = '588511d0aaecd9001b825604';
  const projectRows = (t, items) =>
    t.mock.method(cosmos, 'query', async () => ({ items: items.map(row => ({ ...row })) }));

  await t.test('a Track row beside its eagle-<id> twin is not refused, and the Track row wins', async () => {
    projectRows(t, [
      { id: `eagle-${EAGLE_ID}`, eagleId: EAGLE_ID, sourceSystem: 'eagle' },
      { id: '351', eagleId: EAGLE_ID, sourceSystem: 'track' }
    ]);

    const row = await projects.readForWriteByEagleId(EAGLE_ID);

    assert.strictEqual(row.id, '351');
  });

  await t.test('two Track rows sharing an Eagle id are refused', async () => {
    projectRows(t, [
      { id: '351', eagleId: EAGLE_ID }, { id: '352', eagleId: EAGLE_ID },
      { id: `eagle-${EAGLE_ID}`, eagleId: EAGLE_ID }
    ]);
    const logged = [];
    t.mock.method(logger, 'error', (message, meta) => { logged.push(meta); });

    await assert.rejects(projects.readForWriteByEagleId(EAGLE_ID), { code: 'DUPLICATE_ID' });

    assert.deepStrictEqual(logged, [{
      container: 'projects', id: EAGLE_ID, partitionKeys: ['351', '352', `eagle-${EAGLE_ID}`]
    }]);
  });
});

/** Every .js file under `dir`, as a path relative to src/. */
function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.js') ? [path.relative(SRC, full)] : [];
  });
}

test('readForWrite is reached only from the mirror write paths', () => {
  // Named files, not directories: a new caller of an unfiltered read is a decision, not a default.
  const ALLOWED = new Set([
    'controllers/nosql/comment-period.js',
    'controllers/nosql/comment.js',
    'controllers/nosql/document.js',
    'controllers/nosql/engage-comment-period.js',
    'controllers/nosql/group.js',
    'controllers/nosql/inspection.js',
    'controllers/nosql/notification.js',
    'controllers/nosql/organization.js',
    // The PDF title writer: it must see a row's full state to refuse or restore it; answers carry no row.
    'controllers/nosql/pdf-title.js',
    'controllers/nosql/project.js',
    // A Track delete must find a row hidden from the machine principal, as the Eagle push does.
    'controllers/nosql/track-push.js',
    'controllers/nosql/update.js',
    'controllers/nosql/user.js',
    // A taken-over group's parent, read to derive the group's read: a filtered read would miss a sealed one.
    'domain/groups.js',
    // The cascade re-reads the project it just wrote, whatever its level, to see whether it moved.
    'domain/project-cascade.js',
    // The twin restore: it must find the `eagle-<id>` copy a DEMI delete narrowed, whatever its level.
    'domain/project-rows.js',
    'helpers/parent-admit.js',
    'helpers/project-twin.js',
    // An Update's parent, read to narrow the Update's own read: a filtered read would miss a sealed one.
    'helpers/update-acl.js',
    'helpers/update-parent.js',
    'repositories/_sql.js',
    'repositories/comment-periods.js',
    'repositories/comments.js',
    'repositories/documents.js',
    'repositories/groups.js',
    // Also `findParent`: a child's cap must come from its parent whatever level that parent is at.
    'repositories/inspections.js',
    'repositories/lists.js',
    'repositories/notifications.js',
    'repositories/projects.js',
    // Staff-history writes, each guarded on the row it read; no route calls them yet.
    'repositories/project-staff-history.js',
    'repositories/updates.js',
    'repositories/users.js',
    // The archive restore: it must see a sealed row's pdfTitle record to refuse or update it.
    'scripts/restore-originals.js',
    // Clears a parked title: it must see the row's pdfTitle record to refuse or finish it.
    'scripts/clear-parked-title.js',
    // The List backfill replaces a stored row whatever its level, as every mirror does.
    'scripts/eagle-lists.js',
    // Repair clears `syncOut.<target>.sentVersion` on the row so the worker resends it, sealed or not.
    'scripts/reconcile-engage.js',
    // The first-send list: a dry run needs the row as the worker reads it; a sealed one is only counted.
    'scripts/sync-out-first-send.js',
    // The Track push matches a row by its Eagle id and its `eagle-<id>` twin, as the run's full list does.
    'scripts/sync-track-projects.js',
    // Track's work, phase and event writes, and the nightly works pass: each must find a hidden project row.
    'scripts/sync-works.js',
    'scripts/track-record-write.js',
    // The index row, built from the stored row whatever its level, as the indexer would; never a response.
    'search/document-query.js',
    // Sync-out writes `syncOut` and `eagleId` back onto the row it sends, sealed or not.
    'sync-out/index.js',
    // Each kind's repository as the sync-out worker reads it.
    'sync-out/kinds.js',
    // Refuses to adopt an Eagle period DEMI already holds as an Eagle-owned row, whatever its level.
    'sync-out/eagle.js',
    // A parent company's or proponent's Eagle id, and a mirror row under the minted id, whatever their level.
    'sync-out/eagle-organization.js',
    'sync-out/eagle-project.js',
    // A document's parent project send record, and a mirror row under the minted id, whatever their level.
    'sync-out/eagle-document.js',
    // A comment's period Eagle id, and a mirror row under the minted id, whatever their level.
    'sync-out/eagle-comment.js',
    // A mirror row under the minted id, whatever its level.
    'sync-out/eagle-notification.js',
    // A parent notification's Eagle id, and a mirror row under the minted id, whatever their level.
    'sync-out/eagle-update.js'
  ].map(file => path.join(...file.split('/'))));
  const allowed = (file) => ALLOWED.has(file);

  const outside = sourceFiles(SRC)
    .filter(file => /readForWrite/.test(fs.readFileSync(path.join(SRC, file), 'utf8')))
    .filter(file => !allowed(file));

  assert.deepStrictEqual(outside, []);
});
