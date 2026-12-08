'use strict';

process.env.NODE_ENV = 'test';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert');

const { seed, documentAdmission } = require('../../src/scripts/seed-nosql');
const cosmos = require('../../src/db/cosmos-nosql');
const chunksRepo = require('../../src/repositories/chunks');
const documentsRepo = require('../../src/repositories/documents');
const notificationsRepo = require('../../src/repositories/notifications');
const { readForLevel } = require('../../src/helpers/access-sql');
const { documentChunksStore, chunkOf } = require('../helpers/document-chunks-store');
const { mirrorStore } = require('../helpers/mirror-store');
const { NOW, stubSources, makeRepos, eagleDoc, matchedGuid } = require('../helpers/seed-fixtures');

const feedOf = docs => async (onPage) => {
  await onPage(docs, docs.length, docs.length);
  return { count: docs.length, total: docs.length };
};

test('a document closed before its chunks are patched ends with the mark raised', async (t) => {
  // `milestoneId` differs from the feed, so the seed owes the chunks a re-stamp.
  const row = { id: 'doc1', projectId: '207', sourceSystem: 'eagle', milestoneId: 'm-old', read: readForLevel(4), isPublished: true };
  const store = documentChunksStore(t, row, [chunkOf(row)]);
  const { repos } = makeRepos();
  repos.chunks = chunksRepo;
  repos.documents = {
    ...documentsRepo,
    listSeedKeptIds: repos.documents.listSeedKeptIds,
    bulkUpsertForProject: async (_projectId, [doc]) => {
      store.write(doc);
      return { succeeded: 1, failed: 0, statusCounts: { 200: 1 } };
    }
  };
  const patchChunks = cosmos.bulkVerified;
  let token;
  t.mock.method(cosmos, 'bulkVerified', async (...args) => {
    token = store.document.parentFieldsPendingAt;
    store.write({ read: readForLevel(2), isPublished: false });
    return patchChunks(...args);
  });

  const { stages: { documents } } = await seed(['--live', '--only', 'documents'], {
    sources: { ...stubSources, streamEagleDocuments: feedOf([eagleDoc('doc1', matchedGuid)]) },
    repos, now: NOW, cosmosReady: true
  });

  assert.strictEqual(store.document.parentFieldsPending, true);
  assert.ok(store.document.parentFieldsPendingAt > token, 'a fresh token, so the repair outranks the stamps just written');
  assert.deepStrictEqual([documents.pendingLeftRaised, documents.pendingCleared, documents.pendingConflicts], [['doc1'], 0, 0]);
});

test('a document whose chunks could not be checked fails the run but does not stop it', async () => {
  const { repos } = makeRepos();
  const { getById } = repos.documents;
  Object.assign(repos.documents, {
    pendingRaiseOps: documentsRepo.pendingRaiseOps,
    setParentFieldsPending: async () => ({ status: 'cleared', pendingAt: null }),
    extractionRowsForProject: async (_access, projectId) => ['doc1', 'doc2'].map(id => ({ id, projectId, milestoneId: 'm-old' })),
    getById: async (access, id) => {
      if (id === 'doc1') throw new Error('cosmos unavailable');
      return getById(access, id);
    }
  });

  const { stages: { documents }, failures } = await seed(['--live', '--only', 'documents'],
    { sources: stubSources, repos, now: NOW, cosmosReady: true });

  assert.deepStrictEqual([documents.pendingLeftRaised, documents.pendingCleared], [['doc1'], 1]);
  assert.match(failures.join(), /could not be checked/);
});

const EAGLE_NOTIFICATION = '5efe366b3a147c00223be181';
const SENT = { id: 'b7c1f0de-demi', sourceSystem: 'demi', eagleId: EAGLE_NOTIFICATION, read: readForLevel(4) };

/**
 * A live `--reconcile` seed of pn1, which Eagle files under the notification DEMI created, over pn1 as stored
 * in `partition`. `listed` is what Eagle's notification feed holds.
 */
async function seedUnderSent(t, partition, listed) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-settle-'));
  process.env.RECONCILE_LOG = path.join(logDir, 'reconcile.ndjson');
  t.after(() => {
    delete process.env.RECONCILE_LOG;
    fs.rmSync(logDir, { recursive: true, force: true });
  });
  const store = mirrorStore(t, [
    { container: 'notifications', ...SENT },
    {
      container: 'documents', id: 'pn1', projectId: partition, sourceSystem: 'eagle', read: readForLevel(4),
      contentExtracted: true, contentPageCount: 9
    }
  ]);
  const { repos, written } = makeRepos();
  repos.notifications = notificationsRepo;
  repos.documents = {
    ...documentsRepo,
    // The mirror has no COUNT and evaluates no patch condition.
    countSeededIds: async () => store.rows('documents').length,
    setParentFieldsPending: async () => ({ status: 'cleared', pendingAt: null })
  };
  for (const list of ['listEagleOnlyIds', 'listWithEagleId']) repos.projects[list] = async () => [];
  for (const count of ['countEagleOnlyIds', 'countWithEagleId']) repos.projects[count] = async () => 0;
  const withTotal = items => async (...args) => {
    args.at(-1).onTotal(items.length);
    return items;
  };

  const summary = await seed(['--live', '--reconcile', '--only', 'projects,documents'], {
    sources: {
      ...stubSources, fetchEagleProjects: withTotal(await stubSources.fetchEagleProjects()),
      fetchAllPages: withTotal(listed), streamEagleDocuments: feedOf([eagleDoc('pn1', EAGLE_NOTIFICATION)]),
      eagleRowLive: async () => false
    },
    repos, purge: { purgeDocument: async () => {} }, audit: { auditEvent: () => {} },
    now: NOW, cosmosReady: true, searchReady: true
  });
  assert.deepStrictEqual(summary.failures, []);
  return {
    summary, reStamped: written.reStamped.map(({ id, doc }) => [id, doc.projectId]),
    stored: store.rows('documents').map(row => [row.projectId, row.id, row.contentPageCount])
  };
}

test('a document under a notification created in DEMI', async (t) => {
  for (const [feed, listed] of [['lists', [{ _id: EAGLE_NOTIFICATION }]], ['does not list', []]]) {
    await t.test(`keeps the one row the push stored when Eagle ${feed} the notification`, async (tt) => {
      const { summary, stored } = await seedUnderSent(tt, SENT.id, listed);

      assert.deepStrictEqual(stored, [[SENT.id, 'pn1', 9]]);
      assert.strictEqual(summary.reconcile.documents.deleted, 0);
      assert.strictEqual(summary.stages.documents.notificationParented, 1);
    });
  }

  await t.test('moves off the Eagle id with its extraction state, and its chunks follow', async (tt) => {
    const { stored, reStamped } = await seedUnderSent(tt, EAGLE_NOTIFICATION, [{ _id: EAGLE_NOTIFICATION }]);

    assert.deepStrictEqual(stored, [[SENT.id, 'pn1', 9]]);
    assert.deepStrictEqual(reStamped, [['pn1', SENT.id]]);
  });

});

test('a project that holds the notification\'s Eagle id is the parent only where a push makes it so', async (t) => {
  const takenOver = { ...SENT, id: EAGLE_NOTIFICATION };
  for (const [kind, row, parent] of [['created in DEMI', SENT, '353'], ['taken over from Eagle', takenOver, EAGLE_NOTIFICATION]]) {
    await t.test(`notification ${kind}`, async () => {
      const { admit } = await documentAdmission({ fetchAllPages: async () => [{ _id: EAGLE_NOTIFICATION }] },
        { resolve: () => '353' }, { notifications: { listEvery: async () => [row] } });

      assert.strictEqual(admit(EAGLE_NOTIFICATION), parent);
    });
  }
});
