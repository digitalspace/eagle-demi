'use strict';

// The List prune deletes stored rows, so each guard is pinned: what it removes, what it refuses to
// read, and what it holds back because other data still names it.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { pruneLists, pruneOwed } = require('../../src/scripts/eagle-lists');
const lists = require('../../src/repositories/lists');

const LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'demi-list-prune-'));
test.after(() => fs.rmSync(LOG_DIR, { recursive: true, force: true }));
let logSeq = 0;
const logPath = () => path.join(LOG_DIR, `prune-${logSeq++}.ndjson`);

const eagleList = (id, extra = {}) =>
  ({ id, eagleId: id, kind: lists.KINDS.LIST, sourceSystem: 'eagle', name: `List ${id}`, _etag: `"${id}"`, ...extra });

/** The lists repository, backed by `rows`; records every delete. */
function fakeRepo(rows, { catalogs = {}, worksCatalog = null } = {}) {
  const deleted = [];
  return {
    KINDS: lists.KINDS,
    deleted,
    listEveryOfKind: async () => rows.map(row => ({ ...row })),
    deleteById: async (id, kind, etag) => { deleted.push([id, kind, etag]); return true; },
    readCatalog: async (year) => catalogs[year] || null,
    readWorksCatalog: async () => worksCatalog
  };
}

/** A repository and reader that fail the test if the prune touches Cosmos at all. */
const untouchable = {
  KINDS: lists.KINDS,
  listEveryOfKind: async () => assert.fail('read the lists container'),
  deleteById: async () => assert.fail('deleted a row'),
  readCatalog: async () => assert.fail('read a catalog'),
  readWorksCatalog: async () => assert.fail('read the works catalog')
};

const readFrom = (byContainer) => async (container) => byContainer[container] || [];
const clean = { fetched: 1, written: 1, skipped: 0, dropped: 0, errors: 0 };
const fullFetch = { count: 1, total: 1 };

test('a live run removes a stored Eagle List the source does not serve and logs its full row', async () => {
  const log = logPath();
  let loggedBeforeDelete = '';
  const stored = fakeRepo([eagleList('L1'), eagleList('L9')]);
  const repo = { ...stored, deleteById: async (...args) => {
    loggedBeforeDelete = fs.readFileSync(log, 'utf8');
    return stored.deleteById(...args);
  } };
  const events = [];

  const result = await pruneLists({
    fetchedIds: new Set(['L1']), fetch: fullFetch, counts: clean, live: true,
    deps: { repo, readAll: readFrom({}), audit: { auditEvent: (_req, e) => events.push(e) }, logPath: log }
  });

  assert.deepStrictEqual(stored.deleted, [['L9', lists.KINDS.LIST, '"L9"']]);
  assert.deepStrictEqual(result.removed, ['L9']);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(log, 'utf8')), eagleList('L9'),
    'the log holds the whole row, so a restore is one upsert');
  assert.match(loggedBeforeDelete, /"id":"L9"/, 'and holds it before the delete, so a failed log write deletes nothing');
  assert.strictEqual(events[0].action, 'list.delete');
  assert.strictEqual(pruneOwed(result, true), false);
});

test('a dry run removes nothing and names what it would remove', async () => {
  const repo = fakeRepo([eagleList('L1'), eagleList('L9')]);

  const result = await pruneLists({
    fetchedIds: new Set(['L1']), fetch: fullFetch, counts: clean, live: false,
    deps: { repo, readAll: readFrom({}), logPath: logPath() }
  });

  assert.deepStrictEqual(repo.deleted, []);
  assert.deepStrictEqual(result.wouldRemove, ['L9']);
  assert.strictEqual(result.log, null, 'and writes no log');
});

test('rows that are not Eagle Lists are never removed', async () => {
  const repo = fakeRepo([
    eagleList('L1'),
    eagleList('O1', { kind: lists.KINDS.ORGANIZATION }),
    eagleList('L7', { eagleId: undefined }),
    eagleList('D1', { sourceSystem: 'demi' })
  ]);

  const result = await pruneLists({
    fetchedIds: new Set(['L1']), fetch: fullFetch, counts: clean, live: true,
    deps: { repo, readAll: readFrom({}), logPath: logPath() }
  });

  assert.deepStrictEqual(repo.deleted, []);
  assert.strictEqual(result.notEagle, 3);
});

test('a fetch that cannot prove it saw every List refuses before reading Cosmos', async (t) => {
  const prune = (fetch, counts) => pruneLists({
    fetchedIds: new Set(), fetch, counts, live: true, deps: { repo: untouchable, readAll: untouchable.listEveryOfKind }
  });

  await t.test('mirror errors', async () => {
    const result = await prune(fullFetch, { ...clean, errors: 2 });
    assert.match(result.refused, /2 List rows failed to mirror/);
    assert.strictEqual(pruneOwed(result, true), true, 'a refused live prune keeps the stage owed');
  });

  await t.test('no total', async () => {
    assert.match((await prune({ count: 1, total: null }, clean)).refused, /no List total/);
  });

  await t.test('no rows', async () => {
    assert.match((await prune({ count: 0, total: 0 }, clean)).refused, /returned no Lists/);
  });
});

test('more rows missing than the ceiling allows refuses before any reference read or delete', async () => {
  const stored = Array.from({ length: 51 }, (_, i) => eagleList(`L${i}`));
  const repo = { ...fakeRepo(stored), deleteById: untouchable.deleteById };

  const result = await pruneLists({
    fetchedIds: new Set(['other']), fetch: fullFetch, counts: clean, live: true,
    deps: { repo, readAll: untouchable.listEveryOfKind }
  });

  assert.match(result.refused, /51 rows not in the source, above the ceiling of 50/);
});

test('a row other data still names is held, not removed, and keeps the stage owed', async (t) => {
  const held = async (byContainer, extra = {}) => {
    const repo = fakeRepo([eagleList('L1'), eagleList('L9')], extra);
    const result = await pruneLists({
      fetchedIds: new Set(['L1']), fetch: fullFetch, counts: clean, live: true,
      deps: { repo, readAll: readFrom(byContainer), logPath: logPath() }
    });
    assert.deepStrictEqual(repo.deleted, []);
    assert.strictEqual(pruneOwed(result, true), true);
    return result.held[0];
  };

  await t.test('a document milestoneId', async () => {
    assert.deepStrictEqual((await held({ documents: [{ milestoneId: 'L9' }] })).refs, { documents: 1 });
  });

  await t.test('a project bare-id eacDecision', async () => {
    assert.deepStrictEqual((await held({ projects: [{ id: 'P1', eacDecision: 'L9' }] })).refs, { projects: 1 });
  });

  await t.test('only a comment period milestone', async () => {
    assert.deepStrictEqual((await held({ commentPeriods: [{ milestone: 'L9' }] })).refs, { commentPeriods: 1 });
  });

  await t.test('only a work', async () => {
    assert.deepStrictEqual((await held({ works: [{ id: 'W1', phases: [{ eagleListId: 'L9' }] }] })).refs, { works: 1 });
  });

  await t.test('only an object key', async () => {
    assert.deepStrictEqual((await held({ projects: [{ id: 'P1', phaseDates: { L9: '2020-01-01' } }] })).refs,
      { projects: 1 });
  });

  await t.test('a phase catalog entry', async () => {
    const catalog = { entries: [{ name: 'Review', catalogId: 'L9' }] };
    assert.deepStrictEqual((await held({}, { catalogs: { 2002: catalog } })).refs, { phaseCatalog: 1 });
  });
});
