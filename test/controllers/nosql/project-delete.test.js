'use strict';

// A deleted project keeps its row for staff and reconcile, but leaves `public` out of read[], so the
// anonymous GET /projects/:id answers 404 and the project drops from public lists and search.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const projects = require('../../../src/repositories/projects');
const documents = require('../../../src/repositories/documents');
const aiSearch = require('../../../src/search/ai-search');
const syncOut = require('../../../src/sync-out');
const projectController = require('../../../src/controllers/nosql/project');
const { canRead, readForLevel } = require('../../../src/helpers/access-sql');
const { redactForAccess } = require('../../../src/vis/redact');
const {
  mockRes, STAFF, PROJECT_EAGLE_ID, PUBLIC_ACL, anonymous, staff, eagleProject, storedEagleProject,
  projectReadForWriteFromGet
} = require('../../helpers/eagle-mirror-fixtures');

const STAFF_ONLY = { read: ['staff'], isPublished: false };
const TWIN_ID = `eagle-${PROJECT_EAGLE_ID}`;
const HELD_AT = '2026-11-01T00:00:00.000Z';

/** A project DEMI took over, with Eagle's copy public; deleted unless `overrides` say otherwise. */
function ownedProject(overrides = {}) {
  const stored = storedEagleProject({ demiOwnedAt: '2026-10-30T00:00:00.000Z', isDeleted: true, ...STAFF_ONLY, ...overrides });
  stored.sources.eagle.read = [...PUBLIC_ACL];
  return stored;
}

/** What eagle-api sends: the raw Mongo record, content under its block, the flag on the top level. */
function rawEagleProject(top = {}) {
  const { _id, read, ...content } = eagleProject();
  return { _id, read, currentLegislationYear: 'legislation_2018', legislation_2018: content, ...top };
}

/** Stub the stored row and the visibility cascade; record what the controller wrote and indexed. */
function stage(t, stored, { twin = null, docsFail = false, losses = 0 } = {}) {
  const seen = { writes: [], indexed: [], cascaded: [], removed: 0, pending: [] };
  t.mock.method(projects, 'getByEagleId', async () => structuredClone(stored));
  t.mock.method(projects, 'getById', async () => structuredClone(stored));
  t.mock.method(projects, 'readForWrite', async (id) => (id === TWIN_ID ? structuredClone(twin) : null));
  t.mock.method(projects, 'upsert', async (item, opts) => {
    if (seen.writes.length < losses) {
      seen.writes.push({ item, opts, lost: true });
      throw Object.assign(new Error('precondition failed'), { code: 412 });
    }
    seen.writes.push({ item, opts });
    return item;
  });
  t.mock.method(projects, 'deleteById', async () => { seen.removed += 1; });
  t.mock.method(projects, 'patchCascadePending', async (id, at) => { seen.pending.push({ id, at }); });
  t.mock.method(aiSearch, 'writeAcls', async (_index, rows) => { seen.indexed.push(...rows); return rows.length; });
  t.mock.method(documents, 'setAclForProject', async (_access, projectId, read) => {
    seen.cascaded.push({ projectId, read });
    return { succeeded: docsFail ? 0 : 1, failed: docsFail ? 1 : 0, rows: [] };
  });
  Object.defineProperty(seen, 'written', { get: () => seen.writes.filter(w => !w.lost).at(0)?.item });
  return seen;
}

async function push(doc) {
  const res = mockRes();
  await projectController.upsertFromEagle({
    params: { eagleId: PROJECT_EAGLE_ID }, query: {}, user: STAFF, body: { doc }
  }, res);
  return res;
}

async function restore(id = '207') {
  const res = mockRes();
  await projectController.restoreProject({ params: { id }, query: {}, user: STAFF }, res);
  return res;
}

async function del(id = '207') {
  const res = mockRes();
  await projectController.deleteProject({ params: { id }, query: {}, user: STAFF }, res);
  return res;
}

function assertHiddenFromPublic(seen) {
  assert.strictEqual(seen.written.isDeleted, true);
  assert.strictEqual(seen.written.isPublished, false);
  assert.strictEqual(canRead(seen.written, anonymous()), false, 'the anonymous GET answers 404');
  assert.strictEqual(canRead(seen.written, staff()), true, 'staff still read the row');
  assert.strictEqual(seen.removed, 0, 'never a hard delete');
  assert.deepStrictEqual(seen.indexed[0], { id: '207', read: seen.written.read, isPublished: false },
    'the index row narrows, so public lists and search drop it');
  assert.ok(!seen.cascaded[0].read.includes('public'), 'the documents follow');
}

test('an Eagle push with isDeleted', async (t) => {
  t.beforeEach(() => projectReadForWriteFromGet(t));
  t.afterEach(() => t.mock.restoreAll());

  await t.test('true leaves public out of read[] and keeps the row', async () => {
    const seen = stage(t, storedEagleProject());

    const res = await push(rawEagleProject({ isDeleted: true }));

    assert.strictEqual(res.statusCode, 200);
    assertHiddenFromPublic(seen);
    assert.strictEqual(seen.written.sources.eagle.isDeleted, true);
  });

  await t.test('false restores a project Eagle publishes', async () => {
    const seen = stage(t, storedEagleProject({ isDeleted: true, ...STAFF_ONLY }));

    await push(rawEagleProject({ isDeleted: false }));

    assert.ok(seen.written.read.includes('public'));
    assert.strictEqual(seen.written.isPublished, true);
    assert.ok(!('isDeleted' in seen.written));
  });

  await t.test('absent restores a delete Eagle made', async () => {
    const stored = storedEagleProject({ isDeleted: true, ...STAFF_ONLY });
    stored.sources.eagle.isDeleted = true;
    const seen = stage(t, stored);

    await push(rawEagleProject());

    assert.strictEqual(seen.written.id, '207', 'the premise: the Track-matched merge ran');
    assert.ok(seen.written.read.includes('public'));
    assert.ok(!('isDeleted' in seen.written));
  });

  await t.test('absent restores an Eagle-side delete on the twin too, without widening it', async () => {
    const eagleDeleted = (row) => ({ ...row, isDeleted: true, ...STAFF_ONLY,
      sources: { ...row.sources, eagle: { ...(row.sources && row.sources.eagle), isDeleted: true } } });
    const twin = eagleDeleted({ id: TWIN_ID, eagleId: PROJECT_EAGLE_ID });
    const seen = stage(t, eagleDeleted(storedEagleProject()), { twin });

    await push(rawEagleProject());

    const twinWrite = seen.writes.find(w => w.item.id === TWIN_ID);
    assert.ok(!('isDeleted' in twinWrite.item), 'else PUT /level on the twin answers 409 for good');
    assert.ok(!('isDeleted' in twinWrite.item.sources.eagle));
    assert.ok(!twinWrite.item.read.includes('public'));
  });

  await t.test('true leaves the twin\'s own DEMI delete as it is', async () => {
    const twin = { id: TWIN_ID, eagleId: PROJECT_EAGLE_ID, isDeleted: true, ...STAFF_ONLY, sources: { eagle: {} } };
    const seen = stage(t, storedEagleProject(), { twin });

    await push(rawEagleProject({ isDeleted: true }));

    assert.strictEqual(seen.written.id, '207', 'the premise: the Track row took the Eagle delete');
    assert.deepStrictEqual(seen.writes.filter(w => w.item.id === TWIN_ID), [],
      'an Eagle-side flag on the twin would let Eagle republishing undo its delete');
  });

  await t.test('true on a DEMI-deleted row keeps the delete DEMI\'s', async () => {
    const seen = stage(t, storedEagleProject({ isDeleted: true, ...STAFF_ONLY }));

    await push(rawEagleProject({ isDeleted: true }));

    assert.strictEqual(seen.written.isDeleted, true);
    assert.ok(!('isDeleted' in seen.written.sources.eagle), 'a later push without the flag would undo it');
  });

  await t.test('absent leaves a DEMI delete standing', async () => {
    const seen = stage(t, storedEagleProject({ isDeleted: true, ...STAFF_ONLY }));

    await push(rawEagleProject());

    assert.strictEqual(seen.written.id, '207', 'the premise: the Track-matched merge ran');
    assert.strictEqual(seen.written.isDeleted, true);
    assert.ok(!seen.written.read.includes('public'));
  });
});

test('DELETE /projects/:id', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test('flags the row and leaves public out of read[], guarded on the read revision', async () => {
    const seen = stage(t, storedEagleProject({ _etag: 'rev-1' }));

    const res = await del();

    assert.strictEqual(res.statusCode, 200);
    assertHiddenFromPublic(seen);
    assert.deepStrictEqual(seen.writes[0].opts, { etag: 'rev-1' });
  });

  await t.test('writes no owed-cascade marker: only the Track route does', async () => {
    const seen = stage(t, storedEagleProject());

    const res = await del();

    assert.strictEqual(res.statusCode, 200);
    assert.ok(!('cascadePendingAt' in seen.written));
    assert.deepStrictEqual(seen.pending, []);
  });

  await t.test('staff see the flag in the body; an anonymous view never carries it', async () => {
    const seen = stage(t, storedEagleProject());

    const res = await del();

    assert.strictEqual(res.body.deleted.isDeleted, true);
    const publicRow = { ...seen.written, read: ['public'], isPublished: true };
    assert.ok(!('isDeleted' in redactForAccess('projects', publicRow, anonymous())));
  });

  await t.test('a lost race rebuilds from the re-read row', async () => {
    const seen = stage(t, storedEagleProject(), { losses: 1 });

    const res = await del();

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(seen.writes.length, 2);
    assert.strictEqual(seen.written.isDeleted, true);
  });

  await t.test('a race lost on every try is a 503', async () => {
    const seen = stage(t, storedEagleProject(), { losses: 99 });

    const res = await del();

    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(seen.written, undefined);
  });

  await t.test('a failed cascade is a 500 and leaves the cascade owed', async () => {
    const seen = stage(t, storedEagleProject(), { docsFail: true });

    const res = await del();

    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(seen.pending.length, 1);
    assert.ok(seen.pending[0].at, 'marked, not cleared');
  });

  await t.test('a repeat writes nothing', async () => {
    const seen = stage(t, storedEagleProject({ isDeleted: true, ...STAFF_ONLY }));

    const res = await del();

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(seen.writes.length, 0);
    assert.strictEqual(seen.cascaded.length, 0);
  });

  await t.test('takes over a delete the seed made, so Eagle republishing cannot undo it', async () => {
    const stored = storedEagleProject({ isDeleted: true, ...STAFF_ONLY });
    stored.sources.eagle.isDeleted = true;
    const seen = stage(t, stored);

    const res = await del();

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(seen.written.isDeleted, true);
    assert.ok(!('isDeleted' in seen.written.sources.eagle));
  });

  await t.test('a repeat retries a cascade the first call left owed', async () => {
    const seen = stage(t, storedEagleProject({ isDeleted: true, ...STAFF_ONLY, cascadePendingAt: '2026-10-30T00:00:00.000Z' }));

    const res = await del();

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(seen.writes.length, 0);
    assert.strictEqual(seen.cascaded.length, 1);
    assert.deepStrictEqual(seen.pending, [{ id: '207', at: null }]);
  });

  await t.test('narrows the Eagle-only twin beside a Track row', async () => {
    const twin = { id: TWIN_ID, eagleId: PROJECT_EAGLE_ID, read: ['public', 'staff'], isPublished: true };
    const seen = stage(t, storedEagleProject(), { twin });

    const res = await del();

    assert.strictEqual(res.statusCode, 200);
    const twinWrite = seen.writes.find(w => w.item.id === TWIN_ID);
    assert.ok(twinWrite, 'the twin was written');
    assert.ok(!twinWrite.item.read.includes('public'));
    assert.strictEqual(twinWrite.item.isDeleted, true, 'else PUT /projects/eagle-<id>/level republishes it');
  });

  await t.test('takes over a delete the seed made on the twin', async () => {
    const twin = { id: TWIN_ID, eagleId: PROJECT_EAGLE_ID, isDeleted: true, ...STAFF_ONLY,
      sources: { eagle: { isDeleted: true } } };
    const seen = stage(t, storedEagleProject(), { twin });

    const res = await del();

    assert.strictEqual(res.statusCode, 200);
    const twinWrite = seen.writes.find(w => w.item.id === TWIN_ID);
    assert.strictEqual(twinWrite.item.isDeleted, true);
    assert.ok(!('isDeleted' in twinWrite.item.sources.eagle), 'else Eagle republishing undoes the twin\'s delete');
  });

  await t.test('a repeat still narrows a twin left public', async () => {
    const twin = { id: TWIN_ID, eagleId: PROJECT_EAGLE_ID, read: ['public', 'staff'], isPublished: true };
    const seen = stage(t, storedEagleProject({ isDeleted: true, ...STAFF_ONLY }), { twin });

    const res = await del();

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(seen.writes.map(w => w.item.id), [TWIN_ID], 'only the twin is written');
    assert.ok(!seen.writes[0].item.read.includes('public'));
  });

  await t.test('takes the project over, so a later Eagle push keeps DEMI\'s values', async () => {
    projectReadForWriteFromGet(t);
    const seen = stage(t, storedEagleProject({ sector: 'Energy' }));

    await del();
    const after = stage(t, seen.written);
    await push(eagleProject({ sector: 'Mining' }));

    assert.strictEqual(after.written.sector, 'Energy');
  });

  await t.test('an unknown project is a 404', async () => {
    t.mock.method(projects, 'getById', async () => null);

    const res = await del('nope');

    assert.strictEqual(res.statusCode, 404);
  });
});

test('PUT /projects/:id/level refuses a deleted project', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const seen = stage(t, storedEagleProject({ isDeleted: true, ...STAFF_ONLY }));

  const res = mockRes();
  await projectController.setLevel({
    params: { id: '207' }, query: {}, user: STAFF, body: { level: 4, confirm: true, reason: 'republish' }
  }, res);

  assert.strictEqual(res.statusCode, 409);
  assert.deepStrictEqual(res.body, { error: 'Project is deleted' });
  assert.strictEqual(seen.writes.length, 0);
});

test('PUT /projects/:id/restore', async (t) => {
  let queued;
  t.beforeEach(() => {
    projectReadForWriteFromGet(t);
    queued = [];
    t.mock.method(syncOut, 'enqueue', async (row) => { queued.push(row); return ['eagle']; });
  });
  t.afterEach(() => t.mock.restoreAll());

  await t.test('of a native project clears isDeleted and keeps the read the delete left', async () => {
    const seen = stage(t, {
      id: '207', trackProjectId: 207, sourceSystem: 'track', eagleId: PROJECT_EAGLE_ID,
      sources: { eagle: { _id: PROJECT_EAGLE_ID, read: [...PUBLIC_ACL] } }, isDeleted: true, read: ['team'], isPublished: false
    });

    const res = await restore();

    assert.strictEqual(res.statusCode, 200);
    assert.ok(!('isDeleted' in seen.written));
    assert.deepStrictEqual(seen.written.read, ['team'], 'widening stays with /level');
  });

  await t.test('of a project DEMI took over and deleted returns read to Eagle\'s level', async () => {
    const seen = stage(t, ownedProject());

    await restore();

    assert.ok(seen.written.read.includes('public'), 'Eagle never saw the delete, so its level stands');
    assert.strictEqual(seen.written.isPublished, true);
    assert.ok(seen.cascaded[0].read.includes('public'), 'the documents follow');
  });

  await t.test('of a project DEMI held, then deleted, keeps the held read and the hold', async () => {
    const seen = stage(t, ownedProject({ read: ['team'], levelHeldAt: HELD_AT }));

    await restore();

    assert.deepStrictEqual(seen.written.read, ['team'], 'widening a held project stays with /level');
    assert.strictEqual(seen.written.levelHeldAt, HELD_AT);
    assert.strictEqual(seen.written.isPublished, false);
    assert.deepStrictEqual(seen.cascaded, []);
  });

  await t.test('of a project DEMI owns that Eagle deleted keeps the read the delete left', async () => {
    const stored = ownedProject();
    stored.sources.eagle.isDeleted = true;
    const seen = stage(t, stored);

    await restore();

    assert.deepStrictEqual(seen.written.read, STAFF_ONLY.read, 'Eagle\'s copy is deleted, so its read is no level');
    assert.strictEqual(seen.written.isPublished, false);
  });

  await t.test('of an owned project with no stored Eagle copy keeps its read', async () => {
    const stored = ownedProject({ read: ['team'] });
    delete stored.sources.eagle;
    const seen = stage(t, stored);

    await restore();

    assert.deepStrictEqual(seen.written.read, ['team']);
    assert.deepStrictEqual(seen.cascaded, []);
  });

  await t.test('after a DELETE over a project Eagle deleted stays at staff: the DELETE holds it', async () => {
    const stored = storedEagleProject({ isDeleted: true, ...STAFF_ONLY });
    stored.sources.eagle = { ...stored.sources.eagle, isDeleted: true, read: [...PUBLIC_ACL] };
    const deleted = stage(t, stored);
    await del();
    assert.ok(deleted.written.demiOwnedAt && deleted.written.levelHeldAt, 'the premise: taken over and held');
    const seen = stage(t, deleted.written);

    await restore();

    assert.deepStrictEqual(seen.written.read, STAFF_ONLY.read);
    assert.strictEqual(seen.written.isPublished, false);
  });

  await t.test('after a DELETE of an owned project below Eagle\'s level keeps that level: the DELETE holds it', async () => {
    const deleted = stage(t, ownedProject({ isDeleted: undefined, read: ['team'], isPublished: false }));
    await del();
    const seen = stage(t, deleted.written);

    await restore();

    assert.deepStrictEqual(seen.written.read, ['team']);
    assert.ok(seen.written.levelHeldAt);
  });

  await t.test('after an Eagle delete push onto a DEMI-deleted project stays at staff: the push holds it', async () => {
    const pushed = stage(t, ownedProject());
    await push(rawEagleProject({ isDeleted: true }));
    const seen = stage(t, pushed.written);

    await restore();

    assert.deepStrictEqual(seen.written.read, STAFF_ONLY.read, 'Eagle\'s copy is deleted, so its level is no target');
  });

  await t.test('after Eagle publishes a project DEMI deleted stays at staff: the push holds it', async () => {
    const stored = ownedProject();
    stored.sources.eagle.read = readForLevel(2);
    const pushed = stage(t, stored);
    await push(rawEagleProject());
    const seen = stage(t, pushed.written);

    await restore();

    assert.deepStrictEqual(seen.written.read, STAFF_ONLY.read, 'Eagle\'s level is above the one the delete found');
  });

  await t.test('after an Eagle edit push during a DEMI delete returns to Eagle\'s level: the push holds nothing', async () => {
    const pushed = stage(t, ownedProject());
    const doc = rawEagleProject();
    doc.legislation_2018.name = 'Nicomen Wind Energy, renamed';
    await push(doc);
    const seen = stage(t, pushed.written);

    await restore();

    assert.ok(!seen.written.levelHeldAt);
    assert.ok(seen.written.read.includes('public'));
  });

  await t.test('after a PUT to a deleted project stays at staff: the PUT takes nothing over', async () => {
    const stored = storedEagleProject({ isDeleted: true, ...STAFF_ONLY, syncVersion: 4 });
    stored.sources.eagle.read = [...PUBLIC_ACL];
    const updated = stage(t, stored);
    const res = mockRes();
    await projectController.updateProject({ params: { id: '207' }, query: {}, user: STAFF, body: { sector: 'Energy' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(!updated.written.demiOwnedAt);
    assert.deepStrictEqual(queued, []);
    const seen = stage(t, updated.written);

    await restore();

    assert.deepStrictEqual(seen.written.read, STAFF_ONLY.read);
    assert.deepStrictEqual(seen.cascaded, []);
  });

  await t.test('sends nothing to Eagle: sent at staff, it would unpublish Eagle\'s live copy', async () => {
    const seen = stage(t, storedEagleProject({ isDeleted: true, ...STAFF_ONLY, syncVersion: 4 }));

    await restore();

    assert.strictEqual(seen.written.syncVersion, 4);
    assert.deepStrictEqual(queued, []);
  });

  await t.test('then /level on a project deleted before takeover takes it over and queues it', async () => {
    const seen = stage(t, storedEagleProject({ isDeleted: true, ...STAFF_ONLY, syncVersion: 4 }));
    await restore();
    const after = stage(t, seen.written);

    const level = mockRes();
    await projectController.setLevel({
      params: { id: '207' }, query: {}, user: STAFF, body: { level: 4, confirm: true, reason: 'republish' }
    }, level);

    assert.strictEqual(level.statusCode, 200);
    assert.ok(after.written.demiOwnedAt);
    assert.strictEqual(after.written.syncVersion, 5);
    assert.deepStrictEqual(queued.map(row => row.id), ['207']);
  });

  await t.test('clears the DEMI delete on the Eagle-only twin, without widening it', async () => {
    const twin = { id: TWIN_ID, eagleId: PROJECT_EAGLE_ID, isDeleted: true, ...STAFF_ONLY, sources: { eagle: {} } };
    const seen = stage(t, storedEagleProject({ isDeleted: true, ...STAFF_ONLY }), { twin });

    await restore();

    const twinWrite = seen.writes.find(w => w.item.id === TWIN_ID);
    assert.ok(!('isDeleted' in twinWrite.item), 'else PUT /level on the twin answers 409 for good');
    assert.deepStrictEqual(twinWrite.item.read, STAFF_ONLY.read);
  });

  await t.test('of a project Eagle deleted leaves the twin\'s own DEMI delete', async () => {
    const stored = storedEagleProject({ isDeleted: true, ...STAFF_ONLY });
    stored.sources.eagle.isDeleted = true;
    const twin = { id: TWIN_ID, eagleId: PROJECT_EAGLE_ID, isDeleted: true, ...STAFF_ONLY, sources: { eagle: {} } };
    const seen = stage(t, stored, { twin });

    await restore();

    assert.strictEqual(seen.written.id, '207', 'the premise: the Track row was restored');
    assert.deepStrictEqual(seen.writes.filter(w => w.item.id === TWIN_ID), []);
  });

  await t.test('takes over an Eagle delete, so the next Eagle push carrying the flag leaves it live', async () => {
    const stored = storedEagleProject({ isDeleted: true, ...STAFF_ONLY });
    stored.sources.eagle.isDeleted = true;
    const seen = stage(t, stored);

    await restore();
    const after = stage(t, seen.written);
    await push(rawEagleProject({ isDeleted: true }));

    assert.ok(!('isDeleted' in after.written));
  });

  await t.test('of a project that is not deleted answers 409 and writes nothing', async () => {
    const seen = stage(t, storedEagleProject());

    const res = await restore();

    assert.strictEqual(res.statusCode, 409);
    assert.strictEqual(seen.writes.length, 0);
  });
});
