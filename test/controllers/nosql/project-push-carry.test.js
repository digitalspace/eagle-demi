'use strict';

// A push carries no Track works, so the row it rebuilds takes them back off the stored row, or
// every Eagle save would erase what the nightly sync wrote until the next run.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const projects = require('../../../src/repositories/projects');
const projectController = require('../../../src/controllers/nosql/project');
const syncOut = require('../../../src/sync-out');
const aiSearch = require('../../../src/search/ai-search');
const documents = require('../../../src/repositories/documents');
const { DUPLICATE_ID } = require('../../../src/helpers/duplicate-id');
const { logger } = require('../../../src/utils/logger');
const {
  mockRes, STAFF, PROJECT_EAGLE_ID, eagleProject, storedEagleProject, projectReadForWriteFromGet
} = require('../../helpers/eagle-mirror-fixtures');
const { trackWorks, TRANSITION_DATE } = require('../../fixtures/track-works-contract');

test('PUT /eagle/projects/:eagleId keeps the stored Track works', async (t) => {
  t.beforeEach(() => projectReadForWriteFromGet(t));
  t.afterEach(() => t.mock.restoreAll());

  /** Push an Eagle record that moved from the 2002 Act to 2018 over `existing`; return the write. */
  async function pushOver(existing) {
    t.mock.method(projects, 'getByEagleId', async () => structuredClone(existing));
    let written;
    t.mock.method(projects, 'upsert', async (item) => { written = item; return item; });

    const res = mockRes();
    await projectController.upsertFromEagle({
      params: { eagleId: PROJECT_EAGLE_ID }, query: {}, user: STAFF,
      body: { doc: eagleProject({ legislationYearList: [2002, 2018] }) }
    }, res);
    return { res, written };
  }

  await t.test('works stay and the transitions are rebuilt with the milestone date', async () => {
    const { res, written } = await pushOver(storedEagleProject({
      works: trackWorks(),
      legislationTransitions: [{ fromYear: 2002, toYear: 2018, date: null }]
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(written.id, '207', 'the premise: the Track-matched merge ran');
    assert.deepStrictEqual(written.works, trackWorks());
    assert.deepStrictEqual(written.legislationTransitions,
      [{ fromYear: 2002, toYear: 2018, date: TRANSITION_DATE }]);
  });

  await t.test('a row the works sync never reached gets neither key', async () => {
    const { res, written } = await pushOver(storedEagleProject());

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(written.id, '207', 'the premise: the Track-matched merge ran');
    assert.ok(!('works' in written));
    assert.ok(!('legislationTransitions' in written));
  });
});

test('PUT /eagle/projects/:eagleId on a project DEMI owns', async (t) => {
  t.beforeEach(() => projectReadForWriteFromGet(t));
  t.afterEach(() => t.mock.restoreAll());

  const owned = () => storedEagleProject({
    demiOwnedAt: '2026-11-01T00:00:00.000Z', legislationYear: 2002, legislationYearList: [2002],
    currentLegislationYear: 'legislation_2002', legislation_2002: { name: 'Nicomen Wind Energy', legislationYear: 2002 }
  });

  async function pushOver(existing, doc) {
    t.mock.method(projects, 'getByEagleId', async () => structuredClone(existing));
    let written;
    t.mock.method(projects, 'upsert', async (item) => { written = item; return item; });
    const res = mockRes();
    await projectController.upsertFromEagle({
      params: { eagleId: PROJECT_EAGLE_ID }, query: {}, user: STAFF, body: { doc: eagleProject(doc) }
    }, res);
    return { res, written };
  }

  await t.test("Eagle's delete leaves it live at its own level", async () => {
    const { res, written } = await pushOver(owned(), { isDeleted: true });

    assert.strictEqual(res.statusCode, 200);
    assert.ok(!('isDeleted' in written));
    assert.ok(written.read.includes('public'), JSON.stringify(written.read));
  });

  await t.test("Eagle's year change leaves it under its own year", async () => {
    const { written } = await pushOver(owned(), {
      currentLegislationYear: 'legislation_2018', legislationYearList: [2002, 2018],
      legislation_2018: { name: 'Nicomen Wind Energy', legislationYear: 2018, region: 'Thompson-Nicola' }
    });

    assert.deepStrictEqual([written.legislationYear, written.currentLegislationYear], [2002, 'legislation_2002']);
    assert.deepStrictEqual(written.legislationYearList, [2002]);
    assert.ok(!('legislation_2018' in written));
    assert.ok(!('region' in written), 'a field DEMI does not hold is not taken from Eagle');
  });
});

/** One stored row that every write and the push read and write; `queued` is what sync-out was handed. */
function store(t, row) {
  const state = { row, queued: [] };
  const read = async () => structuredClone(state.row);
  t.mock.method(projects, 'getById', read);
  t.mock.method(projects, 'getByEagleId', read);
  t.mock.method(projects, 'readForWrite', async () => null);
  t.mock.method(projects, 'upsert', async (item) => { state.row = item; return item; });
  t.mock.method(syncOut, 'enqueue', async (item, options) => { state.queued.push({ item, options }); return ['eagle']; });
  return state;
}

const POINT = { type: 'Point', coordinates: [-120.4, 50.6] };

test('a DEMI PUT on an Eagle project', async (t) => {
  t.beforeEach(() => projectReadForWriteFromGet(t));
  t.afterEach(() => t.mock.restoreAll());

  async function put(body, id = '207') {
    const res = mockRes();
    await projectController.updateProject({ params: { id }, query: {}, user: STAFF, body }, res);
    return res;
  }

  const TWIN_ID = `eagle-${PROJECT_EAGLE_ID}`;
  /** The row Eagle alone gave DEMI: no Track source, so its name and the like come from Eagle. */
  const eagleOnly = () => ({
    id: TWIN_ID, eagleId: PROJECT_EAGLE_ID, sourceSystem: 'eagle', name: 'Nicomen Wind Energy',
    read: ['public', 'staff'], isPublished: true, sources: { eagle: { _id: PROJECT_EAGLE_ID, name: 'Nicomen Wind Energy' } }
  });

  await t.test("of sector, then an Eagle push with another sector, keeps DEMI's", async () => {
    const state = store(t, storedEagleProject({ sector: 'Energy' }));

    await put({ sector: 'Mining' });
    const res = mockRes();
    await projectController.upsertFromEagle({
      params: { eagleId: PROJECT_EAGLE_ID }, query: {}, user: STAFF, body: { doc: eagleProject({ sector: 'Transportation' }) }
    }, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(state.row.sector, 'Mining');
  });

  await t.test('of an Eagle field bumps syncVersion and queues the project', async () => {
    const state = store(t, storedEagleProject({ syncVersion: 2 }));

    await put({ sector: 'Mining' });

    assert.strictEqual(state.row.syncVersion, 3);
    assert.deepStrictEqual(state.queued.map(q => [q.item.id, q.options.kind]), [['207', 'project']]);
  });

  await t.test('of a Track field leaves the project Eagle\'s', async () => {
    const state = store(t, storedEagleProject({ syncVersion: 2 }));

    await put({ name: 'Renamed' });

    assert.ok(!('demiOwnedAt' in state.row));
    assert.strictEqual(state.row.syncVersion, 2);
    assert.deepStrictEqual(state.queued, []);
  });

  await t.test('of a new name stamps it with the save time', async () => {
    const state = store(t, storedEagleProject());

    await put({ name: 'Renamed' });

    assert.deepStrictEqual(state.row.staffEditedAt, { name: state.row.updatedAt });
  });

  await t.test('sending the stored name back beside a new description stamps the description only', async () => {
    const state = store(t, storedEagleProject({ name: 'Nicomen Wind Energy' }));

    await put({ name: 'Nicomen Wind Energy', description: 'Staff text' });

    assert.deepStrictEqual(state.row.staffEditedAt, { description: state.row.updatedAt });
  });

  await t.test('ignores a staffEditedAt in the body', async () => {
    const state = store(t, storedEagleProject());

    await put({ name: 'Renamed', staffEditedAt: { name: '2000-01-01T00:00:00.000Z', address: '2000-01-01T00:00:00.000Z' } });

    assert.deepStrictEqual(state.row.staffEditedAt, { name: state.row.updatedAt });
  });

  await t.test('sending null for a field the row lacks stamps nothing for it', async () => {
    const state = store(t, storedEagleProject());

    await put({ name: 'Renamed', address: null });

    assert.deepStrictEqual(state.row.staffEditedAt, { name: state.row.updatedAt });
  });

  await t.test('sending back a description with its newlines escaped stamps nothing for it', async () => {
    const state = store(t, storedEagleProject({ description: 'Line one\nLine two' }));

    await put({ name: 'Renamed', description: 'Line one\\nLine two' });

    assert.deepStrictEqual(state.row.staffEditedAt, { name: state.row.updatedAt });
  });

  await t.test('of a centroid that is not a GeoJSON point in BC stamps nothing for it', async () => {
    const state = store(t, storedEagleProject({ centroid: POINT }));

    await put({ name: 'Renamed', centroid: { type: 'Point', coordinates: [50.6, -120.4] } });

    assert.deepStrictEqual(state.row.staffEditedAt, { name: state.row.updatedAt });
  });

  await t.test('of a new GeoJSON centroid stamps it', async () => {
    const state = store(t, storedEagleProject());

    await put({ centroid: POINT });

    assert.deepStrictEqual(state.row.staffEditedAt, { centroid: state.row.updatedAt });
  });

  await t.test("clearing a GeoJSON centroid stamps it and the push leaves it clear over Track's coordinates", async () => {
    const stored = storedEagleProject({ centroid: POINT });
    Object.assign(stored.sources.track, { longitude: -121.1, latitude: 50.2 });
    const state = store(t, stored);

    await put({ centroid: null });
    await projectController.upsertFromEagle({
      params: { eagleId: PROJECT_EAGLE_ID }, query: {}, user: STAFF, body: { doc: eagleProject() }
    }, mockRes());

    assert.ok(!('demiOwnedAt' in state.row), 'the premise: the row stays Eagle\'s');
    assert.strictEqual(state.row.centroid, null);
    assert.ok(state.row.staffEditedAt.centroid);
  });

  await t.test('sending null for a centroid that is not a GeoJSON point stamps nothing for it', async () => {
    const state = store(t, storedEagleProject({ centroid: [-120.4, 50.6] }));

    await put({ name: 'Renamed', centroid: null });

    assert.deepStrictEqual(state.row.staffEditedAt, { name: state.row.updatedAt });
  });

  const phase = (id, name) => ({ _id: id, name, type: 'projectPhase', legislation: 2002 });
  const EAGLE_PHASE = phase('5cf00c03a266b7e1877504e1', 'Pre-Application');
  const STAFF_PHASE = phase('5cf00c03a266b7e1877504e2', 'Application Review');

  await t.test('of a phase on a row Eagle cannot hand over, then an Eagle push, keeps the staff phase', async () => {
    const stored = storedEagleProject({ currentPhaseName: EAGLE_PHASE, phaseHistory: [EAGLE_PHASE] });
    delete stored.sources.eagle;
    const state = store(t, stored);

    await put({ currentPhaseName: STAFF_PHASE, phaseHistory: [EAGLE_PHASE, STAFF_PHASE], projectState: 'Application Review' });
    await projectController.upsertFromEagle({
      params: { eagleId: PROJECT_EAGLE_ID }, query: {}, user: STAFF,
      body: { doc: eagleProject({ currentPhaseName: EAGLE_PHASE, phaseHistory: [EAGLE_PHASE] }) }
    }, mockRes());

    assert.ok(!('demiOwnedAt' in state.row), 'the premise: the row stays Eagle\'s');
    assert.deepStrictEqual([state.row.currentPhaseName, state.row.phaseHistory, state.row.projectState],
      [STAFF_PHASE, [EAGLE_PHASE, STAFF_PHASE], 'Application Review']);
  });

  await t.test('sending the stored phases back as fresh refs stamps nothing for them', async () => {
    const state = store(t, storedEagleProject({ currentPhaseName: EAGLE_PHASE, phaseHistory: [EAGLE_PHASE] }));

    await put({ name: 'Renamed', currentPhaseName: { ...EAGLE_PHASE, item: 'https://example.org' }, phaseHistory: [{ ...EAGLE_PHASE }] });

    assert.deepStrictEqual(state.row.staffEditedAt, { name: state.row.updatedAt });
  });

  await t.test('that loses an etag race stamps against the row it read again', async () => {
    const state = store(t, storedEagleProject());
    projects.upsert.mock.mockImplementationOnce(async () => {
      state.row = storedEagleProject({ name: 'Renamed' });
      throw Object.assign(new Error('precondition'), { code: 412 });
    });

    const res = await put({ name: 'Renamed' });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(state.row.staffEditedAt, undefined, 'the name the race wrote is no staff edit');
  });

  await t.test('of name and description, then an Eagle push, keeps the staff values', async () => {
    const state = store(t, storedEagleProject());

    await put({ name: 'Nicomen Wind', description: 'Staff text' });
    await projectController.upsertFromEagle({
      params: { eagleId: PROJECT_EAGLE_ID }, query: {}, user: STAFF, body: { doc: eagleProject() }
    }, mockRes());

    assert.deepStrictEqual([state.row.name, state.row.description], ['Nicomen Wind', 'Staff text']);
  });

  /** `PUT /projects/:id/level` with the cascade stubbed; returns the response. */
  async function setLevel(body) {
    t.mock.method(aiSearch, 'writeAcls', async (_index, rows) => rows.length);
    t.mock.method(documents, 'setAclForProject', async () => ({ succeeded: 0, failed: 0, rows: [] }));
    const res = mockRes();
    await projectController.setLevel({ params: { id: '207' }, query: {}, user: STAFF, body }, res);
    return res;
  }

  await t.test('/level takes an Eagle project over: the next push changes only its Eagle copy', async () => {
    const state = store(t, storedEagleProject({ sector: 'Energy' }));

    const level = await setLevel({ level: 3 });
    await projectController.upsertFromEagle({
      params: { eagleId: PROJECT_EAGLE_ID }, query: {}, user: STAFF, body: { doc: eagleProject({ sector: 'Mining' }) }
    }, mockRes());

    assert.strictEqual(level.statusCode, 200);
    assert.ok(state.row.demiOwnedAt);
    assert.strictEqual(state.row.sector, 'Energy');
    assert.strictEqual(state.row.sources.eagle.sector, 'Mining');
  });

  for (const [what, body] of [
    ['an unpublish', { level: 2 }],
    ['a publish', { level: 4, confirm: true, reason: 'Published in EPIC admin' }]
  ]) {
    await t.test(`/level ${what} of an Eagle project bumps syncVersion, queues it and logs the takeover`, async () => {
      const state = store(t, storedEagleProject({ ...(body.level === 4 && { read: ['staff'], isPublished: false }), syncVersion: 2 }));
      const info = [];
      t.mock.method(logger, 'info', (message, meta) => { info.push({ message, meta }); });

      const res = await setLevel(body);

      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(state.row.syncVersion, 3);
      assert.deepStrictEqual(state.queued.map(q => [q.item.id, q.options.kind]), [['207', 'project']]);
      assert.deepStrictEqual(info.filter(line => line.message.includes('took over')).map(line => line.meta.route),
        ['PUT /projects/:id/level']);
    });
  }

  await t.test('/level to the level the project already has takes it over and queues it', async () => {
    const state = store(t, storedEagleProject({ read: ['staff'], isPublished: false }));

    const res = await setLevel({ level: 2 });

    assert.strictEqual(res.statusCode, 200);
    assert.ok(state.row.demiOwnedAt);
    assert.deepStrictEqual(state.queued.map(q => q.options.kind), ['project']);
  });

  await t.test('of dateUpdated alone leaves the project Eagle\'s', async () => {
    const state = store(t, storedEagleProject({ dateUpdated: '2026-01-01T00:00:00.000Z' }));

    await put({ dateUpdated: '2026-11-04T00:00:00.000Z' });

    assert.ok(!('demiOwnedAt' in state.row));
  });

  await t.test('on a twin whose Eagle id several Track rows hold leaves it Eagle\'s', async () => {
    const state = store(t, eagleOnly());
    t.mock.method(projects, 'readForWriteByEagleId', async () => {
      throw Object.assign(new Error('duplicate'), { code: DUPLICATE_ID });
    });

    const res = await put({ sector: 'Mining' }, TWIN_ID);

    assert.strictEqual(res.statusCode, 200);
    assert.ok(!('demiOwnedAt' in state.row));
  });

  await t.test('echoing an unchanged Eagle field leaves the project Eagle\'s', async () => {
    const state = store(t, storedEagleProject({ sector: 'Energy' }));

    await put({ sector: 'Energy', name: 'Renamed' });

    assert.ok(!('demiOwnedAt' in state.row));
  });

  await t.test('of name on a project only Eagle has takes it over', async () => {
    const state = store(t, eagleOnly());

    await put({ name: 'Nicomen Wind' }, TWIN_ID);
    await projectController.upsertFromEagle({
      params: { eagleId: PROJECT_EAGLE_ID }, query: {}, user: STAFF, body: { doc: eagleProject() }
    }, mockRes());

    assert.strictEqual(state.row.name, 'Nicomen Wind');
  });

  await t.test('on the Eagle-only twin beside a Track row leaves the twin Eagle\'s', async () => {
    const state = store(t, eagleOnly());
    t.mock.method(projects, 'readForWriteByEagleId', async () => storedEagleProject());

    await put({ sector: 'Mining' }, TWIN_ID);

    assert.strictEqual(state.row.sector, 'Mining');
    assert.ok(!('demiOwnedAt' in state.row), 'sync-out would send both rows to one Eagle project');
  });

  await t.test('on a row with no Eagle copy leaves it untaken: sync-out would send blanks over Eagle', async () => {
    const stored = storedEagleProject();
    delete stored.sources.eagle;
    const state = store(t, stored);

    await put({ sector: 'Mining' });

    assert.ok(!('demiOwnedAt' in state.row));
  });

  await t.test('that re-points eagleId answers 409 and writes nothing', async () => {
    const state = store(t, storedEagleProject());

    const res = await put({ eagleId: 'aaaaaaaaaaaaaaaaaaaaaaaa', sector: 'Mining' });

    assert.strictEqual(res.statusCode, 409);
    assert.strictEqual(state.row.eagleId, PROJECT_EAGLE_ID);
  });

  await t.test('of tags alone on a taken-over project queues nothing', async () => {
    const state = store(t, storedEagleProject({ demiOwnedAt: '2026-11-01T00:00:00.000Z', syncVersion: 2 }));

    await put({ tags: ['wind'] });

    assert.deepStrictEqual(state.row.tags, ['wind']);
    assert.strictEqual(state.row.syncVersion, 2);
    assert.deepStrictEqual(state.queued, []);
  });
});

test('a POST over a stored project', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const SAVED = '2026-11-01T00:00:00.000Z';

  async function post(body) {
    const res = mockRes();
    await projectController.createProject({ query: {}, user: STAFF, body: { trackProjectId: 207, centroid: POINT, ...body } }, res);
    assert.strictEqual(res.statusCode, 201);
  }

  await t.test('that staff saved lands the posted name and stamps it again', async () => {
    const state = store(t, storedEagleProject({ name: 'Staff name', staffEditedAt: { name: SAVED } }));

    await post({ name: 'Posted name' });

    assert.strictEqual(state.row.name, 'Posted name');
    assert.strictEqual(state.row.staffEditedAt.name, state.row.updatedAt);
  });

  await t.test('without the description staff saved keeps it and its stamp', async () => {
    const state = store(t, storedEagleProject({ description: 'Staff text', staffEditedAt: { description: SAVED } }));

    await post({ name: 'Posted name' });

    assert.strictEqual(state.row.description, 'Staff text');
    assert.deepStrictEqual(state.row.staffEditedAt, { description: SAVED });
  });

  await t.test('staff never saved adds no stamp', async () => {
    const state = store(t, storedEagleProject({ name: 'Nicomen Wind Energy' }));

    await post({ name: 'Posted name' });

    assert.strictEqual(state.row.name, 'Posted name');
    assert.ok(!('staffEditedAt' in state.row));
  });
});
