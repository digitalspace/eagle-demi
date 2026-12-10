'use strict';

/** `PUT /projects/:id/level` with a `legislationYear`: eagle-api's publish switch (`project.js:776-801`). */

process.env.NODE_ENV = 'test';
// Before src/config loads: a batch of 1 flushes each audit row through the stub transport at once.
process.env.AUDIT_DCR_ENDPOINT = 'https://dcr-test.canadacentral-1.ingest.monitor.azure.com';
process.env.AUDIT_DCR_IMMUTABLE_ID = 'dcr-testimmutableid';
process.env.AUDIT_MAX_BATCH = '1';

const test = require('node:test');
const assert = require('node:assert');

const audit = require('../../../src/utils/audit');
const projects = require('../../../src/repositories/projects');
const projectController = require('../../../src/controllers/nosql/project');
const { mergeEagleOnlyProject } = require('../../../src/merge/project');
const { mockRes } = require('../../helpers/eagle-mirror-fixtures');

audit._setTransport(async () => {});

const WRITER = { realm_access: { roles: ['demi-service-write'] } };
const EAGLE_ID = '5850d1b4652f7e0019b52c0e';

/** A stored Eagle-only row built from a Mongo-shaped push, as the mirror stores it. */
function stored({ current = 'legislation_2002', list = [2002, 2018], blocks = {} } = {}) {
  const raw = {
    _id: EAGLE_ID,
    read: ['public', 'staff', 'sysadmin'],
    currentLegislationYear: current,
    legislationYearList: list,
    legislation_2002: { name: 'Mine 2002', legislationYear: 2002, legislation: '2002 Environmental Assessment Act' },
    legislation_2018: { name: 'Mine 2018', legislationYear: 2018, legislation: '2018 Environmental Assessment Act' },
    legislation_2025: { name: 'Mine 2025', legislationYear: 2025, legislation: 'Building Canada Act' },
    ...blocks
  };
  return { ...mergeEagleOnlyProject(raw), _etag: '"0x1"' };
}

/** Serve `reads` in order, one per getById; capture every upsert. */
function stage(t, reads, upsert = async (doc) => doc) {
  let read = 0;
  t.mock.method(projects, 'getById', async () => structuredClone(reads[Math.min(read++, reads.length - 1)]));
  t.mock.method(projects, 'readForWriteByEagleId', async () => null);
  const writes = [];
  t.mock.method(projects, 'upsert', async (doc) => { writes.push(doc); return upsert(doc); });
  return writes;
}

const publish = async (legislationYear, level = 4) => {
  const res = mockRes();
  const body = { level, confirm: true, reason: 'switch Act', legislationYear };
  await projectController.setLevel({ params: { id: `eagle-${EAGLE_ID}` }, query: {}, user: WRITER, body }, res);
  return res;
};

test('PUT /projects/:id/level legislation year switch', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test("another year with content becomes current and takes the project over; Eagle's copy keeps its year", async () => {
    const writes = stage(t, [stored()]);

    const res = await publish(2018);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(writes[0].name, 'Mine 2018');
    assert.strictEqual(writes[0].legislationYear, 2018);
    assert.ok(writes[0].demiOwnedAt);
    assert.strictEqual(writes[0].sources.eagle.currentLegislationYear, 'legislation_2002',
      'sync-out must see the move, or its PUT writes the 2018 values over Eagle\'s 2002 block');
  });

  await t.test('a project DEMI owns switches to its own copy of the block', async () => {
    const row = stored();
    const owned = {
      ...row, demiOwnedAt: '2026-11-01T00:00:00.000Z', region: 'Peace',
      legislation_2018: { ...row.legislation_2018, region: 'Skeena' }
    };
    const writes = stage(t, [owned]);

    const res = await publish(2018);

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual([writes[0].legislationYear, writes[0].currentLegislationYear], [2018, 'legislation_2018']);
    assert.strictEqual(writes[0].region, 'Skeena');
  });

  await t.test("a project DEMI owns switches against its own year, not Eagle's", async (st) => {
    const rows = [];
    audit._setTransport(async (_stream, batch) => { rows.push(...batch); });
    st.after(() => audit._setTransport(async () => {}));
    const row = stored();
    const owned = {
      ...row, demiOwnedAt: '2026-11-01T00:00:00.000Z',
      sources: { ...row.sources, eagle: { ...row.sources.eagle, currentLegislationYear: 'legislation_2018' } }
    };
    const writes = stage(t, [owned]);

    const res = await publish(2018);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(writes[0].legislationYear, 2018);
    assert.strictEqual(rows[0].Detail.legislationFrom, 'legislation_2002');
  });

  await t.test('the switch keeps every block for the next one', async () => {
    const writes = stage(t, [stored()]);

    await publish('2018');

    assert.strictEqual(writes[0].sources.eagle.legislation_2002.name, 'Mine 2002');
  });

  await t.test('the switch keeps the extension lists DEMI holds for the whole project', async () => {
    const lists = { reviewExtensions: [{ type: 'Extension', appliedTo: 'Assessment', id: 'x1' }], reviewSuspensions: [] };
    const block2018 = {
      name: 'Mine 2018', legislationYear: 2018, legislation: '2018 Environmental Assessment Act',
      reviewExtensions: [], reviewSuspensions: [{ type: 'Suspension', appliedTo: 'Assessment' }]
    };
    const writes = stage(t, [{ ...stored({ blocks: { legislation_2018: block2018 } }), ...lists }]);

    await publish(2018);

    assert.deepStrictEqual([writes[0].reviewExtensions, writes[0].reviewSuspensions],
      [lists.reviewExtensions, []]);
  });

  await t.test('naming the current year publishes without a switch', async () => {
    const writes = stage(t, [stored()]);

    const res = await publish(2002);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(writes[0].name, 'Mine 2002');
  });

  await t.test('a project under a locked Act is a 409 and no write', async () => {
    const writes = stage(t, [stored({ current: 'legislation_2025', list: [2002, 2018, 2025] })]);

    const res = await publish(2018);

    assert.strictEqual(res.statusCode, 409);
    assert.strictEqual(res.body.error, 'Project is under the Building Canada Act');
    assert.strictEqual(writes.length, 0);
  });

  await t.test('a year outside the registry is a 404', async () => {
    const writes = stage(t, [stored()]);

    const res = await publish(2019);

    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(writes.length, 0);
  });

  await t.test('a year not in the project\'s list is a 409', async () => {
    const writes = stage(t, [stored({ list: [2002] })]);

    const res = await publish(2018);

    assert.strictEqual(res.statusCode, 409);
    assert.match(res.body.error, /no content under legislation year 2018/);
    assert.strictEqual(writes.length, 0);
  });

  await t.test('a listed year whose block has no name is a 409', async () => {
    const writes = stage(t, [stored({ blocks: { legislation_2018: { legislationYear: 2018 } } })]);

    const res = await publish(2018);

    assert.strictEqual(res.statusCode, 409);
    assert.strictEqual(writes.length, 0);
  });

  await t.test('a project that moved under a locked Act before the write is a 409', async () => {
    const lost = Object.assign(new Error('etag moved'), { code: 412 });
    const moved = stored({ current: 'legislation_2025', list: [2002, 2018, 2025] });
    const writes = stage(t, [stored(), moved], async () => { throw lost; });

    const res = await publish(2018);

    assert.strictEqual(res.statusCode, 409);
    assert.strictEqual(writes.length, 1, 'only the write that lost the race was sent');
  });

  await t.test('a year below level 4 is a 400', async () => {
    const writes = stage(t, [stored()]);

    const res = await publish(2018, 3);

    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(writes.length, 0);
  });
});
