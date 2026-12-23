'use strict';

// The backfill's hold on chunk `read`, over the real repositories: what it finds, what it writes, and that
// a document it cannot prove right is left marked or fails the run.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cosmos = require('../../src/db/cosmos-nosql');
const documents = require('../../src/repositories/documents');
const { readForLevel } = require('../../src/helpers/access-sql');
const { logger } = require('../../src/utils/logger');
const { backfill, exitCodeFor } = require('../../src/scripts/backfill-chunk-parent-fields');
const { storedDocument } = require('../helpers/eagle-mirror-fixtures');
const { documentChunksStore, chunkOf } = require('../helpers/document-chunks-store');

const PUBLIC = readForLevel(4);
const STAFF_ONLY = readForLevel(2);
const FLAGGED = { parentFieldsPending: true, parentFieldsPendingAt: '2026-09-01T00:00:00.000Z' };
const NEWER = '2026-09-02T00:00:00.000Z';
// A fixed start: a mark raised in the same millisecond would not outrank the stamp this run left on the chunks.
const STARTED = '2026-09-03T00:00:00.000Z';
const PROJECT = ['--project', '207'];
const NONE = { aclTooNarrow: 0, aclTooWide: 0, aclSameLevel: 0, aclUnknown: 0 };

const rowAt = (read, overrides) => storedDocument({ read, isPublished: read.includes('public'), ...overrides });
const search = { listStaleChunkIds: async () => ({ rows: [], total: 0, complete: true }) };

/** The script over the mocked Cosmos. `repository` replaces named document functions. */
async function runBackfill(argv, repository = {}) {
  const summary = await backfill(argv, { search, documents: { ...documents, ...repository }, now: STARTED });
  const { aclTooNarrow, aclTooWide, aclSameLevel, aclUnknown } = summary;
  return { summary, code: exitCodeFor(summary), acl: { aclTooNarrow, aclTooWide, aclSameLevel, aclUnknown } };
}

/** Runs `land` once, right after the first chunk patch is stored. */
function afterChunkPatch(t, land) {
  const patchChunks = cosmos.bulkVerified;
  let landed = false;
  t.mock.method(cosmos, 'bulkVerified', async (...args) => {
    const result = await patchChunks(...args);
    if (!landed) {
      landed = true;
      land();
    }
    return result;
  });
}

test('backfill of chunk read', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demi-backfill-read-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.beforeEach((tt) => { for (const name of ['info', 'warn', 'error']) tt.mock.method(logger, name, () => {}); });

  const FAULTS = [
    ['a public document with staff-only chunks', PUBLIC, STAFF_ONLY, 'aclTooNarrow'],
    ['a closed document with public chunks', STAFF_ONLY, PUBLIC, 'aclTooWide'],
    ['chunks at the right level with another list', STAFF_ONLY, ['staff', 'sysadmin'], 'aclSameLevel']
  ];
  for (const [name, read, held, counter] of FAULTS) {
    await t.test(`${name}: a dry run counts it and writes nothing, --live puts it right`, async (tt) => {
      const store = documentChunksStore(tt, rowAt(read, FLAGGED), [chunkOf(rowAt(held))]);
      const before = structuredClone([store.document, store.chunks]);

      const dry = await runBackfill(PROJECT);
      assert.deepStrictEqual([dry.acl, dry.code], [{ ...NONE, [counter]: 1 }, 0]);
      assert.deepStrictEqual([store.document, store.chunks], before);

      const live = await runBackfill(['--live', ...PROJECT]);
      assert.deepStrictEqual([live.summary.pendingCleared, live.code], [1, 0]);
      const [chunk] = store.chunks;
      assert.deepStrictEqual([chunk.read, chunk.isPublished], [read, read.includes('public')]);

      assert.deepStrictEqual((await runBackfill(PROJECT)).acl, NONE);
    });
  }

  await t.test('a dry run leaves the mark of a document whose chunks already match', async (tt) => {
    const store = documentChunksStore(tt, rowAt(PUBLIC, FLAGGED), [chunkOf(rowAt(PUBLIC))]);

    const { acl } = await runBackfill(PROJECT);

    assert.deepStrictEqual([acl, store.patches], [NONE, 0]);
  });

  await t.test('a repaired document that had no mark gets none', async (tt) => {
    const store = documentChunksStore(tt, rowAt(PUBLIC), [chunkOf(rowAt(STAFF_ONLY))]);

    const { summary, code } = await runBackfill(['--live', ...PROJECT]);

    assert.deepStrictEqual([summary.settledUnflagged, summary.pendingMissed, code], [1, 0, 0]);
    assert.strictEqual(store.patches, 0, 'the document row is not written');
  });

  await t.test('a row that arrives with no read is counted, left alone and fails the run', async (tt) => {
    const store = documentChunksStore(tt, rowAt(PUBLIC), [chunkOf(rowAt(PUBLIC), { typeId: 'stale' })]);
    const before = structuredClone(store.chunks);
    const { read: _read, ...withoutRead } = store.document;

    const { acl, code } = await runBackfill(['--live', ...PROJECT], { parentFieldRowsForProject: async () => [withoutRead] });

    assert.deepStrictEqual([acl, code], [{ ...NONE, aclUnknown: 1 }, 1]);
    assert.deepStrictEqual(store.chunks, before);
  });

  await t.test('an unflagged document that closes during its patch ends marked, and --pending closes its chunks', async (tt) => {
    const store = documentChunksStore(tt, rowAt(PUBLIC), [chunkOf(rowAt(STAFF_ONLY))]);
    afterChunkPatch(tt, () => store.write({ read: STAFF_ONLY, isPublished: false }));

    const first = await runBackfill(['--live', ...PROJECT]);
    assert.deepStrictEqual([first.summary.pendingReraised, first.code], [1, 1]);
    assert.strictEqual(store.document.parentFieldsPending, true);

    const repair = await runBackfill(['--live', '--pending']);
    assert.deepStrictEqual([repair.summary.pendingCleared, repair.code], [1, 0]);
    assert.deepStrictEqual([store.chunks[0].read, store.document.parentFieldsPending], [STAFF_ONLY, false]);
  });

  await t.test('an unflagged document whose patch failed part way ends marked', async (tt) => {
    const unpatched = chunkOf(rowAt(STAFF_ONLY), { id: 'c1' });
    const store = documentChunksStore(tt, rowAt(PUBLIC), [chunkOf(rowAt(STAFF_ONLY)), unpatched]);
    afterChunkPatch(tt, () => {
      store.chunks[1] = unpatched;
      throw new Error('socket hang up');
    });

    const { summary, code } = await runBackfill(['--live', ...PROJECT]);

    assert.deepStrictEqual([summary.failedDocuments, code], [1, 1]);
    assert.strictEqual(store.document.parentFieldsPending, true);
  });

  await t.test('a mark a newer change owns is left up and does not fail the run', async (tt) => {
    const store = documentChunksStore(tt, rowAt(PUBLIC, FLAGGED), [chunkOf(rowAt(STAFF_ONLY))]);
    afterChunkPatch(tt, () => store.write({ parentFieldsPendingAt: NEWER }));

    const { summary, code } = await runBackfill(['--live', ...PROJECT]);

    assert.deepStrictEqual([summary.pendingConflicts, summary.pendingReraised, code], [1, 0, 0]);
    assert.deepStrictEqual([store.document.parentFieldsPending, store.document.parentFieldsPendingAt], [true, NEWER]);
  });

  await t.test('a flagged document still waiting for its scan is cleared, not reported as gone', async (tt) => {
    const store = documentChunksStore(tt, rowAt(PUBLIC, { ...FLAGGED, scanStatus: 'pending' }), []);

    const { summary, code } = await runBackfill(['--live', ...PROJECT]);

    assert.deepStrictEqual([summary.pendingCleared, code], [1, 0]);
    assert.strictEqual(store.document.parentFieldsPending, false);
  });

  const corpus = { listDistinctProjectIds: async () => ['207'], countVisible: async () => 1 };
  const oneWithoutRead = [rowAt(PUBLIC), { ...rowAt(PUBLIC), id: 'no-read', read: undefined }];
  const UNPROVED = [
    ['a row with no read', 'aclUnknown', { parentFieldRowsForProject: async () => oneWithoutRead }],
    ['a check that failed', 'settleFailed', { getById: async () => { throw new Error('cosmos unavailable'); } }]
  ];
  for (const [name, counter, fault] of UNPROVED) {
    await t.test(`${name} fails the corpus run, and the next run walks its partition again`, async (tt) => {
      documentChunksStore(tt, rowAt(PUBLIC), [chunkOf(rowAt(STAFF_ONLY))]);
      const argv = ['--live', '--state', path.join(dir, `${counter}.json`)];

      const first = await runBackfill(argv, { ...corpus, ...fault });
      assert.deepStrictEqual([first.summary[counter], first.code], [1, 1]);

      const second = await runBackfill(argv, corpus);
      assert.deepStrictEqual([second.summary.resumed, second.summary.documents, second.code], [0, 1, 0]);
    });
  }
});
