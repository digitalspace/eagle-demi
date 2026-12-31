'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { seed } = require('../../src/scripts/seed-nosql');
const { redactForAccess } = require('../../src/vis/redact');
const { logger } = require('../../src/utils/logger');
const { NOW, eagleProject, matchedGuid, stubSources, makeRepos } = require('../helpers/seed-fixtures');

const EAGLE_ONLY_ID = '5cf00c03a266b7e18775abcd';
const REGULATION = { _id: 'r1', name: 'Reviewable Projects Regulation', item: null };

const block = (year, extra = {}) => ({
  name: `Nicomen under ${year}`, legislationYear: year, eaStatus: `Stored ${year}`, ...extra
});

/** The Eagle copy a push stored: every block, less any year `blocks` sets to undefined. */
const storedEagle = (blocks = {}, extra = {}) => ({
  _id: matchedGuid,
  currentLegislationYear: 'legislation_2018',
  legislationYearList: [1996, 2002, 2018],
  legislation_1996: block(1996),
  legislation_2002: block(2002),
  legislation_2018: block(2018),
  ...blocks,
  ...extra
});

const storedRow = (eagle, extra = {}) => ({ id: '207', eagleId: matchedGuid, sources: { eagle }, ...extra });

/** Re-seed one stored row against one flat feed record, or an empty feed for null; return the row written for it. */
async function reseed(stored, feed, nativeRows = []) {
  const { written, repos } = makeRepos();
  repos.projects.listNative = async () => nativeRows;
  repos.projects.getById = async (_access, id) => (id === stored.id ? stored : null);
  const sources = {
    ...stubSources,
    fetchEagleProjects: async () => (feed
      ? [{ ...eagleProject(matchedGuid, 'Nicomen Wind (Eagle)'), legislationYear: 2018, ...feed }]
      : [])
  };
  const summary = await seed(['--live', '--only', 'projects'], { sources, repos, now: NOW, cosmosReady: true });
  return { row: written.projects.find(p => p.id === stored.id), counts: summary.stages.projects };
}

/** The proponent id and name at one place. */
const pairOf = (record) => [record.proponentId, record.proponentName];

test('a re-seed keeps the legislation blocks the flat feed lacks', async (t) => {
  await t.test('the other years stand, and the feed wins the current one', async () => {
    const { row, counts } = await reseed(storedRow(storedEagle()), { eaStatus: 'Fresh' });

    for (const holder of [row, row.sources.eagle]) {
      assert.deepStrictEqual([holder.legislation_1996.eaStatus, holder.legislation_2002.eaStatus], ['Stored 1996', 'Stored 2002']);
      assert.deepStrictEqual([holder.eaStatus, holder.legislation_2018.eaStatus], ['Fresh', 'Fresh']);
      assert.strictEqual(holder.currentLegislationYear, 'legislation_2018');
      assert.deepStrictEqual(holder.legislationYearList, [1996, 2002, 2018]);
    }
    assert.deepStrictEqual(row.assessments.map(one => one.legislationYear), [1996, 2002, 2018]);
    assert.deepStrictEqual([counts.blocksCarried, counts.blocksSkipped], [1, 0]);
  });

  await t.test('a project Eagle moved to a new year keeps the year it left', async () => {
    const eagle = storedEagle({ legislation_1996: undefined, legislation_2018: undefined },
      { currentLegislationYear: 'legislation_2002', legislationYearList: [2002] });
    const { row } = await reseed(storedRow(eagle), { eaStatus: 'Fresh' });

    assert.strictEqual(row.currentLegislationYear, 'legislation_2018');
    assert.deepStrictEqual(row.legislationYearList, [2002, 2018]);
    assert.deepStrictEqual([row.legislation_2002.eaStatus, row.legislation_2018.eaStatus], ['Stored 2002', 'Fresh']);
  });

  await t.test('a field cleared in Eagle stays cleared', async () => {
    const eagle = storedEagle({ legislation_2018: block(2018, { sector: 'Mines' }) });
    const { row } = await reseed(storedRow(eagle, { sector: 'Mines' }), { sector: '' });

    assert.ok(!row.sector);
    assert.ok(!row.legislation_2018.sector);
  });

  await t.test('the feed proponent beats the stored pair, and another year keeps its own', async () => {
    const pair = { proponentId: 'org-1', proponentName: 'Stored Org' };
    const eagle = storedEagle({ legislation_2002: block(2002, pair), legislation_2018: block(2018, pair) }, pair);
    const { row } = await reseed(storedRow(eagle, pair), { proponent: { _id: 'org-2', name: 'Feed Org' } });

    assert.strictEqual(row.proponentId, 'org-2');
    for (const holder of [row.legislation_2018, row.sources.eagle, row.sources.eagle.legislation_2018]) {
      assert.deepStrictEqual(pairOf(holder), ['org-2', 'Feed Org']);
      assert.strictEqual(holder.proponent, 'org-2');
    }
    assert.deepStrictEqual(pairOf(row.legislation_2002), ['org-1', 'Stored Org']);
  });

  await t.test('a hidden proponent name stays hidden from the public in every block', async () => {
    const eagle = storedEagle({ legislation_2018: block(2018, { proponent: 'org-1', proponentId: 'org-1', proponentName: 'Feed Org' }) });
    const { row } = await reseed(storedRow(eagle, { vis: { proponentName: 2 } }),
      { proponent: { _id: 'org-1', name: 'Feed Org', address1: '1 Main St', read: ['public'] } });

    const body = redactForAccess('projects', row, null);
    assert.strictEqual(body.legislation_2018.proponent, 'org-1');
    assert.doesNotMatch(JSON.stringify(body), /Feed Org/);
  });

  await t.test('a feed proponent with no name never takes the stored organization\'s', async () => {
    const eagle = storedEagle({ legislation_2018: block(2018, { proponentId: 'org-1', proponentName: 'Stored Org' }) });
    const { row } = await reseed(storedRow(eagle), { proponent: 'org-2' });

    assert.deepStrictEqual(pairOf(row.legislation_2018), ['org-2', undefined]);
  });

  await t.test('an Eagle-only row keeps the stored pair when the feed names no proponent', async () => {
    const pair = { proponentId: 'org-1', proponentName: 'Stored Org' };
    const eagle = storedEagle({ legislation_2018: block(2018, pair) }, { _id: EAGLE_ONLY_ID });
    const { row } = await reseed({ id: `eagle-${EAGLE_ONLY_ID}`, eagleId: EAGLE_ONLY_ID, sources: { track: null, eagle } },
      { _id: EAGLE_ONLY_ID });

    for (const holder of [row, row.legislation_2018, row.sources.eagle, row.sources.eagle.legislation_2018]) {
      assert.deepStrictEqual(pairOf(holder), ['org-1', 'Stored Org']);
    }
  });

  await t.test('the regulation of the current block stands on the row and in the block', async () => {
    const eagle = storedEagle({ legislation_2018: block(2018, { applicableRegulation: REGULATION }) });
    const { row } = await reseed(storedRow(eagle), {});

    assert.deepStrictEqual(row.applicableRegulation, REGULATION);
    assert.deepStrictEqual(row.legislation_2018.applicableRegulation, REGULATION);
  });

  await t.test('the blocks of another Eagle project do not carry', async () => {
    const { row, counts } = await reseed(storedRow(storedEagle({}, { _id: 'another-project' })), {});

    for (const holder of [row, row.sources.eagle]) {
      assert.deepStrictEqual([holder.legislation_1996, holder.legislation_2018, holder.legislationYearList],
        [undefined, undefined, undefined]);
    }
    assert.deepStrictEqual([counts.blocksCarried, counts.blocksSkipped], [0, 0]);
  });

  await t.test('a feed with no usable year carries no block, and says so', async (tt) => {
    const warned = [];
    tt.mock.method(logger, 'warn', (message, meta) => warned.push(meta));
    const { row, counts } = await reseed(storedRow(storedEagle()), { legislationYear: null });

    assert.deepStrictEqual([row.legislation_1996, row.legislationYearList], [undefined, undefined]);
    assert.deepStrictEqual([counts.blocksCarried, counts.blocksSkipped], [0, 1]);
    assert.deepStrictEqual(warned.map(meta => meta.projectId), ['207']);
  });

  await t.test('a project missing from the feed is counted and logged once', async (tt) => {
    const warned = [];
    tt.mock.method(logger, 'warn', (message, meta) => warned.push(meta));
    const { counts } = await reseed(storedRow(storedEagle()), null);

    assert.deepStrictEqual([counts.blocksCarried, counts.blocksSkipped], [0, 1]);
    assert.deepStrictEqual(warned.map(meta => meta.projectId), ['207']);
  });
});

test('a re-seed keeps the Track phases and works of a row with no stored blocks', async () => {
  const phases = [{ name: 'Early Engagement', startDate: '2020-01-01T00:00:00.000Z' }];
  const works = [{ trackWorkId: 11, title: 'Nicomen EA', eaAct: '2018 Act', phases: [] }];
  const { row } = await reseed({ id: '207', eagleId: matchedGuid, phases, works }, {});

  assert.deepStrictEqual(row.phases, phases);
  assert.deepStrictEqual(row.works, works);
  assert.deepStrictEqual(row.assessments.flatMap(one => one.trackWorkIds), [11]);
});

test('a Track row that lost its Eagle id to a native project stays without it when its phases carry', async () => {
  const native = { id: '1234', eagleId: matchedGuid, name: 'Native', read: ['public'], isPublished: true,
    shortCode: 'native', sources: {}, syncOut: { eagle: { mintedId: matchedGuid } } };
  const phases = [{ name: 'Early Engagement' }];
  const { row } = await reseed({ id: '207', eagleId: null, phases }, {}, [native]);

  assert.deepStrictEqual(row.phases, phases);
  assert.strictEqual(row.eagleId, null);
});
