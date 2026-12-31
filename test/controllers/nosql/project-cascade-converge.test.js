'use strict';

/**
 * A project row that moves while a level change or its cascade is in flight. Each writer that
 * moves the level must cascade the level it wrote, and a cascade must end on the stored level.
 */

process.env.NODE_ENV = 'test';
// Before src/config loads: the audit writer is inert without the DCR pair, and a batch of 1 sends each row at once.
process.env.AUDIT_DCR_ENDPOINT = 'https://dcr-test.canadacentral-1.ingest.monitor.azure.com';
process.env.AUDIT_DCR_IMMUTABLE_ID = 'dcr-testimmutableid';
process.env.AUDIT_MAX_BATCH = '1';

const test = require('node:test');
const assert = require('node:assert');

const audit = require('../../../src/utils/audit');
const projects = require('../../../src/repositories/projects');
const documents = require('../../../src/repositories/documents');
const commentPeriods = require('../../../src/repositories/comment-periods');
const aiSearch = require('../../../src/search/ai-search');
const updateAcl = require('../../../src/helpers/update-acl');
const syncOut = require('../../../src/sync-out');
const projectController = require('../../../src/controllers/nosql/project');
const projectCascade = require('../../../src/domain/project-cascade');
const { logger } = require('../../../src/utils/logger');
const { readForLevel } = require('../../../src/helpers/access-sql');
const {
  mockRes, STAFF, PROJECT_EAGLE_ID, PUBLIC_ACL, PRIVATE_ACL, eagleProject, storedEagleProject
} = require('../../helpers/eagle-mirror-fixtures');
const { writeRaceStore, projectRow, PUBLIC, OWN_PUBLIC } = require('../../helpers/engagement-race-store');

const ETAG_READ = '"0x8DC1"';
const ETAG_LANDED = '"0x8DC2"';
const STAFF_ONLY = { sub: 'kc-2', preferred_username: 'staff.person', realm_access: { roles: ['staff'] } };

const lostRace = () => Object.assign(new Error('lost its etag race'), { code: 412 });
const atLevel2 = (etag) => storedEagleProject({ _etag: etag, isPublished: false, read: [...PRIVATE_ACL] });
const atLevel4 = (etag) => storedEagleProject({ _etag: etag });

let auditRows = [];
audit._setTransport(async (_stream, batch) => { auditRows.push(...batch); });

/**
 * `getById` answers `reads` in turn, the first `losses` upserts 412, and the convergence read
 * answers `stored` (default: whatever the last upsert landed). Returns what each writer was asked.
 */
function race(t, { reads = [], losses = 0, stored, failDocumentsOnce = false } = {}) {
  auditRows = [];
  let read = 0;
  let landed = null;
  const upserted = [];
  const cascaded = [];
  t.mock.method(projects, 'getById', async () => reads[Math.min(read++, reads.length - 1)]);
  t.mock.method(projects, 'upsert', async (item, options) => {
    upserted.push({ item, options });
    if (upserted.length <= losses) throw lostRace();
    landed = item;
    return item;
  });
  t.mock.method(projects, 'readForWrite', async () => (stored === undefined ? landed : stored));
  t.mock.method(aiSearch, 'writeAcls', async (_index, rows) => rows.length);
  t.mock.method(documents, 'setAclForProject', async (_access, projectId, docRead) => {
    cascaded.push(docRead);
    if (failDocumentsOnce && cascaded.length === 1) throw new Error('documents container busy');
    return { succeeded: 0, failed: 0, rows: [] };
  });
  t.mock.method(commentPeriods, 'setAclForProject', async () => ({ succeeded: 0, failed: 0, rows: [] }));
  t.mock.method(updateAcl, 'setAclForProject', async () => ({ succeeded: 0, failed: 0 }));
  for (const level of ['info', 'warn', 'error']) t.mock.method(logger, level, () => {});
  return { upserted, cascaded };
}

const setLevel = (user, body) => projectController.setLevel({ params: { id: '207' }, query: {}, user, body }, mockRes());

test('a level change retried after a race judges and cascades from the row that won', async (t) => {
  // Read at 2, opened to 4 by another request, then this retry writes 2 back over it: the
  // documents that request opened stay public unless this write cascades its own level.
  t.afterEach(() => t.mock.restoreAll());
  const { upserted, cascaded } = race(t, { reads: [atLevel2(ETAG_READ), atLevel4(ETAG_LANDED)], losses: 1 });

  const res = await setLevel(STAFF, { level: 2 });

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(upserted[1].options.etag, ETAG_LANDED);
  assert.deepStrictEqual(cascaded, [readForLevel(2)], 'the retry moved the level, so it owes the cascade');
  const [row] = auditRows;
  assert.deepStrictEqual([row.Action, row.Detail.from], ['record.takedown', 4]);
});

test('a staff level change that finds level 4 on its retry is refused, not written', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const { upserted, cascaded } = race(t, { reads: [atLevel2(ETAG_READ), atLevel4(ETAG_LANDED)], losses: 1 });

  const res = await setLevel(STAFF_ONLY, { level: 2 });

  assert.strictEqual(res.statusCode, 403);
  assert.deepStrictEqual(res.body,
    { error: 'Only sysadmin may pull a record back from level 4. See /demi/runbooks/takedown/ on the docs site.' });
  assert.strictEqual(upserted.length, 1, 'only the attempt that lost its race was sent');
  assert.deepStrictEqual(cascaded, []);
});

test('a cascade whose project closed under it runs again with the stored read', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const closed = atLevel2(ETAG_LANDED);
  const { cascaded } = race(t, { stored: closed, failDocumentsOnce: true });
  const pending = [];
  t.mock.method(projects, 'patchCascadePending', async (...args) => { pending.push(args); });

  const failure = await projectCascade.runCascade(atLevel4(ETAG_READ), PROJECT_EAGLE_ID);

  assert.deepStrictEqual(cascaded, [PUBLIC_ACL, PRIVATE_ACL]);
  assert.strictEqual(failure, null, 'the second pass re-derives every row, so its result is the answer');
  assert.deepStrictEqual(pending, []);
});

test('the owed-cascade marker lands on a row that moved since the write', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  race(t, { stored: atLevel4(ETAG_LANDED) });
  t.mock.method(aiSearch, 'writeAcls', async () => { throw new Error('search is down'); });
  const etags = [];
  t.mock.method(projects, 'patchCascadePending', async (id, at, etag) => {
    etags.push(etag);
    if (etags.length === 1) throw lostRace();
  });

  const failure = await projectCascade.runCascade(atLevel4(ETAG_READ), PROJECT_EAGLE_ID);

  assert.ok(failure);
  assert.deepStrictEqual(etags, [ETAG_READ, ETAG_LANDED], 'owing a cascade is never wrong, so the 412 is retried once');
});

test('a post under the project\'s DEMI id closes and reopens with it', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  for (const [named, over] of [['with no Eagle id', {}], ['given an Eagle id since', { eagleId: PROJECT_EAGLE_ID }]]) {
    await t.test(`project ${named}`, async (t) => {
      const store = writeRaceStore(t, [projectRow(PUBLIC, over), {
        container: 'updates', id: 'u1', projectId: '207', sourceSystem: 'demi', status: 'published',
        read: OWN_PUBLIC, isPublished: true, sources: { demi: { read: OWN_PUBLIC, status: 'published' } }
      }]);

      await store.setProject(PRIVATE_ACL);
      assert.strictEqual(store.row('updates', 'u1').isPublished, false);
      assert.ok(!store.row('updates', 'u1').read.includes('public'));

      await store.setProject(PUBLIC);
      assert.strictEqual(store.row('updates', 'u1').isPublished, true);
    });
  }
});

const TWIN = `eagle-${PROJECT_EAGLE_ID}`;
const trackRow = (read, over = {}) => projectRow(read, { eagleId: PROJECT_EAGLE_ID, trackProjectId: 207, sourceSystem: 'track', ...over });
/** The Eagle-only row, DEMI-owned with Eagle's copy public, so a restore moves its level. */
const twinRow = (read, over = {}) => projectRow(read, {
  id: TWIN, eagleId: PROJECT_EAGLE_ID, sourceSystem: 'eagle', demiOwnedAt: '2026-10-30T00:00:00.000Z',
  sources: { eagle: { _id: PROJECT_EAGLE_ID, read: [...PUBLIC_ACL] } }, ...over
});
const post = (id, projectId, read) => ({
  container: 'updates', id, projectId, sourceSystem: 'demi', status: 'published',
  read: [...read], isPublished: read.includes('public'), sources: { demi: { read: OWN_PUBLIC, status: 'published' } }
});
/** A post names the twin by its DEMI id when a Track row holds the Eagle id (`domain/updates.js:storedParentId`). */
const posts = (read) => [post('by-eagle-id', PROJECT_EAGLE_ID, read), post('by-twin-id', TWIN, read)];
const published = (store) => Object.fromEntries(store.rows('updates').map(row => [row.id, row.isPublished]));

const onTwin = (handler, body) => projectController[handler]({ params: { id: TWIN }, query: {}, user: STAFF, body }, mockRes());
const publishTwin = () => onTwin('setLevel', { level: 4, confirm: true, reason: 'publish' });

/** Each route that moves a project's level; the twin and the posts start at `read`. */
const TWIN_MOVES = [
  { name: 'a level change', read: PRIVATE_ACL, move: publishTwin, opens: true },
  { name: 'a delete', read: PUBLIC, move: () => onTwin('deleteProject'), opens: false },
  { name: 'a restore', read: PRIVATE_ACL, over: { isDeleted: true }, move: () => onTwin('restoreProject'), opens: true }
];

test('a move of the Eagle-only twin', async (t) => {
  t.beforeEach(() => t.mock.method(syncOut, 'enqueue', async () => []));
  t.afterEach(() => t.mock.restoreAll());

  for (const { name, read, over, move, opens } of TWIN_MOVES) {
    await t.test(`${name} beside a Track row leaves that row's posts and carries the twin's own`, async (t) => {
      const store = writeRaceStore(t, [trackRow(read), twinRow(read, over), ...posts(read)]);

      const res = await move();

      assert.strictEqual(res.statusCode, 200);
      assert.deepStrictEqual(published(store), { 'by-eagle-id': !opens, 'by-twin-id': opens });
    });

    await t.test(`${name} with no Track row carries the posts under both ids`, async (t) => {
      const store = writeRaceStore(t, [twinRow(read, over), ...posts(read)]);

      const res = await move();

      assert.strictEqual(res.statusCode, 200);
      assert.deepStrictEqual(published(store), { 'by-eagle-id': opens, 'by-twin-id': opens });
    });
  }

  await t.test('beside several Track rows leaves the posts under the Eagle id', async (t) => {
    const store = writeRaceStore(t,
      [trackRow(PRIVATE_ACL), trackRow(PRIVATE_ACL, { id: '208' }), twinRow(PRIVATE_ACL), ...posts(PRIVATE_ACL)]);

    const res = await publishTwin();

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(published(store)['by-eagle-id'], false);
  });

  await t.test('whose Track row cannot be looked up answers 500 and writes nothing', async (t) => {
    const store = writeRaceStore(t, [trackRow(PRIVATE_ACL), twinRow(PRIVATE_ACL)]);
    t.mock.method(projects, 'readForWriteByEagleId', async () => { throw new Error('projects container busy'); });

    const res = await publishTwin();

    assert.strictEqual(res.statusCode, 500);
    assert.deepStrictEqual(store.writes, []);
  });
});

test('narrowing the twin is audited under the caller', async (t) => {
  t.beforeEach(() => t.mock.method(syncOut, 'enqueue', async () => []));
  t.afterEach(() => t.mock.restoreAll());
  const narrowings = () => auditRows.filter(row => row.Action === 'project.narrowTwin')
    .map(row => ({ actor: row.ActorId, target: row.TargetId, detail: row.Detail }));

  await t.test('on an Eagle push', async (t) => {
    writeRaceStore(t, [trackRow(PUBLIC), twinRow(PUBLIC)]);
    auditRows = [];

    const res = await projectController.upsertFromEagle({
      params: { eagleId: PROJECT_EAGLE_ID }, query: {}, user: STAFF, body: { doc: eagleProject({ read: [...PRIVATE_ACL] }) }
    }, mockRes());

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(narrowings(),
      [{ actor: STAFF.sub, target: TWIN, detail: { from: 4, to: 2, deleteFlagMoved: false, trackRow: '207' } }]);
  });

  await t.test('on a delete of the Track row', async (t) => {
    writeRaceStore(t, [trackRow(PUBLIC), twinRow(PUBLIC)]);
    auditRows = [];

    const res = await projectController.deleteProject({ params: { id: '207' }, query: {}, user: STAFF }, mockRes());

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(narrowings(),
      [{ actor: STAFF.sub, target: TWIN, detail: { from: 4, to: 2, deleteFlagMoved: true, trackRow: '207' } }]);
  });
});
