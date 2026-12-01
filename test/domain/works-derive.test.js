'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const config = require('../../src/config');
const cosmos = require('../../src/db/cosmos-nosql');
const phaseCatalog = require('../../src/domain/phase-catalog');
const works = require('../../src/repositories/works');
const { logger } = require('../../src/utils/logger');
const { TRACK_ACT_YEAR } = require('../../src/merge/assessment-work');
const { publicWorksOf } = require('../../src/seed/track-mappers');
const { deriveInputs, loadWorks, sheetWorksOf, sheetWorksSummaryOf, workplansOf } = require('../../src/domain/works-derive');

test('deriveInputs', async (t) => {
  const stored = [
    { id: 'track-2', projectId: 'p1', trackWorkId: 2, workType: 'Assessment', simpleTitle: 'Mine', eaAct: null,
      phases: [{ trackName: 'Early Engagement', phaseCodeId: 7, milestones: [{ name: 'Start' }] }] },
    { id: 'track-3', projectId: 'p1', deleted: true, pushStamps: { work: 5 } },
    { id: 'track-9', projectId: 'p2', trackWorkId: 9, phases: [] }
  ];
  const row = { id: 'p1', sources: { track: { name: 'Pine Mine' } } };
  const queried = [];
  const worksRead = config.worksRead;

  t.beforeEach(() => {
    queried.length = 0;
    t.mock.method(cosmos, 'query', async (container, _spec, { partitionKey }) => {
      queried.push(container);
      return { items: stored.filter(doc => doc.projectId === partitionKey), continuationToken: undefined };
    });
  });
  t.afterEach(() => {
    config.worksRead = worksRead;
    t.mock.restoreAll();
  });

  await t.test('with WORKS_READ off it is empty and reads no container', async () => {
    config.worksRead = false;

    assert.deepStrictEqual(await deriveInputs(row), {});
    assert.deepStrictEqual(queried, []);
  });

  await t.test('with WORKS_READ on it gives the project\'s live works in public shape, named by the catalog', async () => {
    config.worksRead = true;
    const catalog = { [TRACK_ACT_YEAR]: [{ catalogId: 'eagle-ee', name: 'Early Engagement', trackPhaseCodeIds: [7] }] };
    t.mock.method(phaseCatalog, 'load', async () => catalog);

    const out = await deriveInputs(row);

    assert.strictEqual(out.catalog, catalog);
    assert.deepStrictEqual(out.worksForDerive.map(w => [w.trackWorkId, w.title, w.phases[0].catalogId, w.milestones.length]),
      [[2, 'Pine Mine - Assessment - Mine', 'eagle-ee', 1]]);
  });

  await t.test('an empty catalog goes as undefined, so the name rules apply', async () => {
    config.worksRead = true;
    t.mock.method(phaseCatalog, 'load', async () => ({ [TRACK_ACT_YEAR]: [] }));

    const out = await deriveInputs(row);

    assert.strictEqual(out.catalog, undefined);
    assert.strictEqual(out.worksForDerive[0].phases[0].catalogId, 'track-7');
  });
});

const sheetId = (n) => `sheet-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const trackWork = (n, fields) => ({ id: `track-${n}`, projectId: 'p1', trackWorkId: n, source: 'track', owner: 'track',
  workTypeId: 7, simpleTitle: `track-${n}`, phases: [], ...fields });
const sheetWork = (n, fields) => ({ id: sheetId(n), projectId: 'p1', source: 'sheet', owner: 'sheet',
  workTypeCode: 'amendment', simpleTitle: `sheet-${n}`, sourceKey: `key-${n}`, phases: [], ...fields });
const markerDoc = (fields) => ({ id: 'sheet-override', projectId: 'p1', kind: 'override', source: 'sheet', owner: 'sheet',
  active: true, boundaryAtLoad: '2025-01-01', certificates: [], hidden: [], trackAlive: [], untilTrack: [],
  pairedTrackWorkIds: [], batchId: 'batch-1', provenance: {}, schemaVersion: 1, ...fields });
const pair = (track, sheet) => ({ trackWorkId: `track-${track}`, sheetWorkId: sheetId(sheet) });
const assessment = trackWork(6, { workTypeId: 6, workState: 'COMPLETED', startDate: '2020-03-01', decisionDate: '2023-10-10' });

/** Stores `docs` with `marker` beside them; returns the ids of every point read. */
function store(t, docs, marker) {
  const reads = [];
  t.mock.method(phaseCatalog, 'load', async () => ({}));
  t.mock.method(cosmos, 'query', async () => ({ items: docs.map(doc => structuredClone(doc)), continuationToken: undefined }));
  t.mock.method(cosmos, 'readItem', async (container, id) => {
    reads.push(id);
    return id === 'sheet-override' && marker ? structuredClone(marker) : null;
  });
  return reads;
}

/** Sorted titles `loadWorks` shows for `docs` with `marker` stored beside them. */
async function shown(t, docs, marker, sources = ['track', 'sheet']) {
  store(t, docs, marker);
  return (await loadWorks({ id: 'p1' }, { sources })).worksForDerive.map(work => work.title).sort();
}

test('loadWorks', async (t) => {
  await t.test('sheet works hidden until listed', async (t) => {
    const before = { worksRead: config.worksRead, worksReadSources: config.worksReadSources };
    t.after(() => Object.assign(config, before));
    store(t, [trackWork(2), sheetWork(1, { workTypeCode: 'assessment' })], null);
    config.worksRead = true;
    config.worksReadSources = ['track'];
    assert.deepStrictEqual((await deriveInputs({ id: 'p1' })).worksForDerive.map(w => w.title), ['track-2']);
    config.worksReadSources = ['track', 'sheet'];
    assert.deepStrictEqual((await deriveInputs({ id: 'p1' })).worksForDerive.map(w => w.title).sort(), ['sheet-1', 'track-2']);
  });

  await t.test('loadWorks honours explicit sources', async (t) => {
    const docs = [trackWork(2), sheetWork(1, { workTypeCode: 'assessment' })];
    assert.deepStrictEqual(await shown(t, docs, null, ['sheet']), ['sheet-1']);
  });

  await t.test('publicWorksOf over listForRead equals publicWorksOf over listByProject on a Track fixture', async (t) => {
    const milestone = { name: 'Start', position: 1, eventType: 'Milestone', actualDate: '2021-02-01', anticipatedDate: '2021-01-25',
      outcome: 'Done', numberOfDays: 0, trackEventId: 31, sourceRef: { milestone: 1 } };
    const phase = { trackName: 'Early Engagement', phaseCodeId: 7, trackPhaseId: 21, startDate: '2021-02-01', endDate: '2021-05-01',
      numberOfDays: 89, legislated: true, sortOrder: 1, isCompleted: true, isSuspended: false, suspendedDate: null,
      sourceRef: { phase: 1 }, milestones: [milestone] };
    store(t, [trackWork(2, { workTypeId: 6, workType: 'Assessment', eaAct: 'EA Act (2018)', eaActId: 3, startDate: '2021-02-01',
      isActive: true, workState: 'COMPLETED', decisionDate: '2023-06-01', anticipatedDecisionDate: '2023-05-15', outcome: 'Issued',
      sourceKey: 'track:2', provenance: { from: 'nightly' }, phases: [phase] })], null);
    const row = { id: 'p1', sources: { track: { name: 'Pine Mine' } } };
    assert.deepStrictEqual((await loadWorks(row)).worksForDerive, publicWorksOf(await works.listByProject('p1'), row));
  });

  await t.test('with track not listed, a matching Track amendment does not drop an untilTrack sheet work', async (t) => {
    const docs = [sheetWork(1, { startDate: '2024-09-01' }), trackWork(9, { startDate: '2024-09-11' })];
    assert.deepStrictEqual(await shown(t, docs, markerDoc({ untilTrack: [sheetId(1)] }), ['sheet']), ['sheet-1']);
  });

  await t.test('a marker the validator refuses is logged by error path, never by value', async (t) => {
    const warn = t.mock.method(logger, 'warn', () => {});
    await shown(t, [], markerDoc({ boundaryAtLoad: '2025-06-01' }));
    assert.deepStrictEqual(warn.mock.calls.map(call => call.arguments[1]), [{ projectId: 'p1', paths: ['boundaryAtLoad'] }]);
  });

  await t.test('with sheet not listed, the marker is not read', async (t) => {
    const reads = store(t, [trackWork(7, { decisionDate: '2024-06-01' })],
      markerDoc({ hidden: [pair(7, 1)], pairedTrackWorkIds: ['track-7'] }));
    await loadWorks({ id: 'p1' }, { sources: ['track'] });
    assert.deepStrictEqual(reads, []);
  });
});

const amendments = [
  trackWork(7, { decisionDate: '2024-06-01' }), trackWork(8, { decisionDate: '2024-06-01' }),
  sheetWork(1, { decisionDate: '2024-06-01' }), sheetWork(2, { decisionDate: '2024-03-01' })
];
const listed = { hidden: [pair(7, 1)], pairedTrackWorkIds: ['track-7'] };

test('the sheet override on read', async (t) => {
  await t.test('an active marker hides a listed Track amendment decided 2024-06-01, shows an unlisted one decided the same day, and shows the sheet amendments closed before the boundary', async (t) => {
    assert.deepStrictEqual(await shown(t, amendments, markerDoc(listed)), ['sheet-1', 'sheet-2', 'track-8']);
  });

  await t.test('an active marker hides a listed Track type 16 work and keeps types 11 and 15 shown', async (t) => {
    const docs = [trackWork(16, { workTypeId: 16, decisionDate: '2024-06-01' }),
      trackWork(11, { workTypeId: 11, decisionDate: '2024-06-01' }), trackWork(15, { workTypeId: 15, decisionDate: '2024-06-01' }),
      sheetWork(1, { decisionDate: '2024-06-01' }), sheetWork(2, { decisionDate: '2024-06-01' }), sheetWork(3, { decisionDate: '2024-06-01' })];
    const marker = markerDoc({ hidden: [pair(16, 1), pair(11, 2), pair(15, 3)], pairedTrackWorkIds: ['track-16', 'track-11', 'track-15'] });
    assert.deepStrictEqual(await shown(t, docs, marker), ['sheet-1', 'sheet-2', 'sheet-3', 'track-11', 'track-15']);
  });

  await t.test('a Track amendment decided on the boundary is shown', async (t) => {
    const docs = [trackWork(7, { decisionDate: '2025-01-01' }), sheetWork(1, { decisionDate: '2024-12-20' })];
    assert.deepStrictEqual(await shown(t, docs, markerDoc(listed)), ['sheet-1', 'track-7']);
  });

  await t.test('an inactive marker shows Track\'s amendments and hides the sheet\'s', async (t) => {
    assert.deepStrictEqual(await shown(t, amendments, markerDoc({ ...listed, active: false })), ['track-7', 'track-8']);
  });

  await t.test('a project with no marker hides no Track work and shows no sheet amendment', async (t) => {
    assert.deepStrictEqual(await shown(t, amendments, null), ['track-7', 'track-8']);
  });

  await t.test('a marker owned by demi or failing the validator is treated as missing', async (t) => {
    assert.deepStrictEqual(await shown(t, amendments, markerDoc({ ...listed, owner: 'demi' })), ['track-7', 'track-8']);
    t.mock.restoreAll();
    assert.deepStrictEqual(await shown(t, amendments, markerDoc({ ...listed, boundaryAtLoad: '2025-06-01' })), ['track-7', 'track-8']);
  });

  await t.test('a Track amendment started 2024-11-01 and decided 2025-03-01 stays shown under an active marker', async (t) => {
    const docs = [trackWork(7, { startDate: '2024-11-01', decisionDate: '2025-03-01' }), sheetWork(1, { decisionDate: '2024-12-20' })];
    assert.deepStrictEqual(await shown(t, docs, markerDoc(listed)), ['sheet-1', 'track-7']);
  });

  await t.test('an open Track amendment started 2024-11-01 stays shown under an active marker', async (t) => {
    const docs = [trackWork(7, { startDate: '2024-11-01', workState: 'IN_PROGRESS' }), sheetWork(1, { decisionDate: '2024-12-20' })];
    assert.deepStrictEqual(await shown(t, docs, markerDoc(listed)), ['sheet-1', 'track-7']);
  });

  await t.test('a completed Track Assessment decided 2023-10-10 moves B: a sheet amendment closed 2023-11-01 is dropped and a Track amendment decided 2023-11-01 is shown', async (t) => {
    const docs = [assessment, trackWork(7, { decisionDate: '2023-11-01' }), sheetWork(1, { decisionDate: '2023-11-01' })];
    assert.deepStrictEqual(await shown(t, docs, markerDoc(listed)), ['track-6', 'track-7']);
  });

  await t.test('B moved to 2023-10-10: a hidden pair whose sheet amendment closed 2023-11-01 is dropped shows its Track amendment decided 2023-10-05', async (t) => {
    const docs = [assessment, trackWork(7, { decisionDate: '2023-10-05' }), sheetWork(1, { decisionDate: '2023-11-01' })];
    assert.deepStrictEqual(await shown(t, docs, markerDoc(listed)), ['track-6', 'track-7']);
  });

  await t.test('an untilTrack sheet amendment shows, and is dropped once a Track amendment starting 10 days from it is in the read', async (t) => {
    const waiting = sheetWork(1, { startDate: '2024-09-01' });
    const marker = markerDoc({ untilTrack: [sheetId(1)] });
    assert.deepStrictEqual(await shown(t, [waiting], marker), ['sheet-1']);
    t.mock.restoreAll();
    assert.deepStrictEqual(await shown(t, [waiting, trackWork(9, { startDate: '2024-09-11' })], marker), ['track-9']);
  });

  await t.test('a Track amendment equally near two untilTrack sheet works drops only the one with the smaller id', async (t) => {
    const docs = [sheetWork(2, { startDate: '2024-09-21' }), sheetWork(1, { startDate: '2024-09-01' }),
      trackWork(9, { startDate: '2024-09-11' })];
    const marker = markerDoc({ untilTrack: [sheetId(1), sheetId(2)] });
    assert.deepStrictEqual(await shown(t, docs, marker), ['sheet-2', 'track-9']);
  });

  await t.test('an untilTrack sheet work whose only sameEvent candidate is in pairedTrackWorkIds still shows', async (t) => {
    const docs = [sheetWork(1, { startDate: '2024-09-01' }), trackWork(9, { startDate: '2024-09-11' })];
    const marker = markerDoc({ untilTrack: [sheetId(1)], pairedTrackWorkIds: ['track-9'] });
    assert.deepStrictEqual(await shown(t, docs, marker), ['sheet-1', 'track-9']);
  });
});

const sheetCases = [
  [amendments, markerDoc(listed)],
  [amendments, markerDoc({ ...listed, active: false })],
  [amendments, null],
  [amendments.filter(work => work.id !== 'track-7'), markerDoc(listed)],
  [[trackWork(7, { decisionDate: '2025-03-01' }), sheetWork(1, { decisionDate: '2024-06-01' })], markerDoc(listed)],
  [[assessment, trackWork(7, { decisionDate: '2023-11-01' }), sheetWork(1, { decisionDate: '2023-11-01' })], markerDoc(listed)],
  [[sheetWork(1, { startDate: '2024-09-01' }), trackWork(9, { startDate: '2024-09-11' })], markerDoc({ untilTrack: [sheetId(1)] })],
  [[sheetWork(2, { startDate: '2024-09-21' }), sheetWork(1, { startDate: '2024-09-01' }), trackWork(9, { startDate: '2024-09-11' })],
    markerDoc({ untilTrack: [sheetId(1), sheetId(2)] })],
  [[...amendments, sheetWork(3, { startDate: '2024-09-01' })], markerDoc({ ...listed, untilTrack: [sheetId(3)] })]
];

test('sheetWorksOf', async (t) => {
  await t.test('shownAfterFlip and replaces match what a track and sheet read shows and hides', async (t) => {
    for (const [docs, marker] of sheetCases) {
      store(t, docs, marker);
      const read = (await loadWorks({ id: 'p1' }, { sources: ['track', 'sheet'] })).worksForDerive;
      const expected = read.filter(work => work.source === 'sheet').map(work => work.workId).sort();
      const readIds = new Set(read.map(work => work.workId));
      const hidden = docs.filter(work => work.source === 'track' && !readIds.has(work.id)).map(work => work.id).sort();
      const { works: sheet } = await sheetWorksOf({ id: 'p1' });
      assert.deepStrictEqual(sheet.filter(work => work.shownAfterFlip).map(work => work.workId).sort(), expected);
      assert.deepStrictEqual(sheet.flatMap(work => work.replaces.map(track => track.workId)).sort(), hidden);
      t.mock.restoreAll();
    }
  });

  await t.test('lists every sheet work with its untilTrack flag and the Track work each replaces', async (t) => {
    store(t, [...amendments, sheetWork(3, { startDate: '2024-09-01' })], markerDoc({ ...listed, untilTrack: [sheetId(3)] }));
    const out = await sheetWorksOf({ id: 'p1' });
    assert.deepStrictEqual([out.overrideActive, out.boundary], [true, '2025-01-01']);
    assert.deepStrictEqual(out.works.map(work => [work.title, work.untilTrack, work.replaces]), [
      ['sheet-1', false, [{ workId: 'track-7', title: 'track-7', startDate: null, decisionDate: '2024-06-01' }]],
      ['sheet-2', false, []],
      ['sheet-3', true, []]
    ]);
  });
});

/** Stores the docs of several projects, and their markers and staff documents, behind the cross-partition reads. */
function storeAcross(t, docs, markers) {
  t.mock.method(phaseCatalog, 'load', async () => ({}));
  t.mock.method(cosmos, 'query', async (container, spec) => {
    const id = spec.parameters.find(p => p.name === '@id');
    return { items: structuredClone(id ? markers.filter(doc => doc.id === id.value) : docs), continuationToken: undefined };
  });
}

test('sheetWorksSummaryOf', async (t) => {
  await t.test('gives each project the Act counts and pill counts its sheetWorksOf read gives', async (t) => {
    const actYears = [1996, 2002, 2018];
    const projectCases = sheetCases.map(([docs, marker], i) => [`p${i}`,
      docs.map((doc, n) => ({ ...doc, projectId: `p${i}`, ...(doc.source === 'sheet' && { actYear: actYears[n % 3] }) })),
      marker && { ...marker, projectId: `p${i}` }]);
    const expected = [];
    for (const [projectId, docs, marker] of projectCases) {
      store(t, docs, marker);
      const { works: sheet } = await sheetWorksOf({ id: projectId });
      const count = test => sheet.filter(test).length;
      expected.push({ projectId, act1996: count(w => w.actYear === 1996), act2002: count(w => w.actYear === 2002),
        hidden: count(w => !w.shownAfterFlip), replaces: count(w => w.shownAfterFlip && w.replaces.length > 0),
        untilTrack: count(w => w.shownAfterFlip && !w.replaces.length && w.untilTrack) });
      t.mock.restoreAll();
    }
    storeAcross(t, projectCases.flatMap(([, docs]) => docs), projectCases.flatMap(([, , marker]) => (marker ? [marker] : [])));

    const summary = await sheetWorksSummaryOf(projectCases.map(([id]) => ({ id })).reverse());

    assert.deepStrictEqual(summary, expected);
    assert.ok(['act1996', 'act2002', 'hidden', 'replaces', 'untilTrack'].every(key => expected.some(row => row[key] > 0)),
      'the cases reach every count');
  });

  await t.test('leaves out a project with no sheet work and gives 2018 or undated sheet works no Act count', async (t) => {
    storeAcross(t, [{ ...trackWork(2), projectId: 'p-track' }, { ...sheetWork(1, { actYear: 2018 }), projectId: 'p-old' },
      { ...sheetWork(2), projectId: 'p-old' }], []);

    assert.deepStrictEqual(await sheetWorksSummaryOf([{ id: 'p-track' }, { id: 'p-old' }]),
      [{ projectId: 'p-old', act1996: 0, act2002: 0, hidden: 2, replaces: 0, untilTrack: 0 }]);
  });
});

test('workplansOf marks a Track type 8 milestone a submission and leaves types 33 and 37 other', async (t) => {
  const events = [8, 33, 37].map(eventType => ({ eventType, name: `Event ${eventType}`, actualDate: '2024-04-01' }));
  storeAcross(t, [{ ...assessment, phases: [{ trackPhaseId: 1, startDate: '2020-03-01', milestones: events }] }], []);

  const [work] = await workplansOf([{ id: 'p1' }], '2026-11-27');

  assert.deepStrictEqual(work.milestones.map(m => [m.eventType, m.kind]), [[8, 'submission'], [33, 'other'], [37, 'other']]);
});

test('workplansOf judges a Track phase\'s extension and interregnum against the limit on their actual dates', async (t) => {
  // The extension falls before the limit and the interregnum after it, so neither covers; the last has not happened.
  const events = [[10, '2024-05-01T07:00:00.000Z', 5], [11, '2024-05-25T07:00:00.000Z', 5], [10, null, 40]]
    .map(([eventType, actualDate, numberOfDays]) => ({ eventType, name: `Event ${eventType}`, actualDate, numberOfDays }));
  const phase = { trackPhaseId: 1, startDate: '2024-04-01', endDate: '2024-06-01', numberOfDays: 45, legislated: 1,
    isCompleted: true, milestones: events };
  storeAcross(t, [{ ...assessment, phases: [phase] }], []);

  const [{ phases: [{ timeLimit }] }] = await workplansOf([{ id: 'p1' }], '2026-11-27');

  assert.deepStrictEqual([timeLimit.allowedDays, timeLimit.overDays, timeLimit.coveredByExtension], [55, 6, false]);
});

const STAFF_ONE = { name: 'Staff One', role: 'Work Lead', username: '00000000-0000-0000-0000-000000000000@idir',
  email: 'staff.one@example.invalid' };
const staffDoc = (projectId, entries) => ({ id: 'track-staff', projectId, kind: 'track-staff', owner: 'track', works: entries });

test('workplansOf joins each Track work\'s team and staff from its staff document, and none to a sheet work or a work it lacks', async (t) => {
  const shownSheet = sheetWork(1, { workTypeCode: 'assessment' });
  storeAcross(t, [trackWork(1), trackWork(2), shownSheet], [staffDoc('p1', {
    'track-1': { team: 'Team One', staff: [{ ...STAFF_ONE, phone: '000-000-0000' }] },
    [shownSheet.id]: { team: 'Team One', staff: [STAFF_ONE] }
  })]);

  const rows = await workplansOf([{ id: 'p1' }], '2026-11-27');

  assert.deepStrictEqual(Object.fromEntries(rows.map(row => [row.workId, [row.team, row.staff]])), {
    'track-1': ['Team One', [STAFF_ONE]], 'track-2': [null, []], [shownSheet.id]: [null, []]
  });
});

test('workplansOf gives a sheet work the team and staff of the Track work it replaces', async (t) => {
  storeAcross(t, [trackWork(7, { decisionDate: '2024-06-01' }), sheetWork(1, { decisionDate: '2024-06-01' })],
    [markerDoc(listed), staffDoc('p1', { 'track-7': { team: 'Team One', staff: [STAFF_ONE] } })]);

  const rows = await workplansOf([{ id: 'p1' }], '2026-11-27');

  assert.deepStrictEqual(rows.map(row => [row.workId, row.team, row.staff]), [[sheetId(1), 'Team One', [STAFF_ONE]]]);
});

test('workplansOf puts the same projectEpd and projectLead on every row, from the Track staff a sheet work replaces', async (t) => {
  const epd = { ...STAFF_ONE, name: 'Staff Two', role: 'Responsible EPD', email: 'staff.two@example.invalid' };
  storeAcross(t, [trackWork(7, { decisionDate: '2024-06-01' }), sheetWork(1, { decisionDate: '2024-06-01' }),
    trackWork(8, { decisionDate: '2024-06-01' })], [markerDoc(listed), staffDoc('p1', { 'track-7': { team: 'Team One', staff: [STAFF_ONE, epd] } })]);

  const rows = await workplansOf([{ id: 'p1' }], '2024-08-01');

  const { role: _lead, ...lead } = STAFF_ONE;
  const { role: _epd, ...shownEpd } = epd;
  assert.deepStrictEqual(rows.map(row => [row.workId, row.projectEpd, row.projectLead]),
    [['track-8', shownEpd, lead], [sheetId(1), shownEpd, lead]]);
});

test('workplansOf takes the projectLead from a paused Track work only while the project is active', async (t) => {
  const paused = trackWork(1, { workState: 'IN_PROGRESS', isActive: false, startDate: '2024-01-01' });
  storeAcross(t, [paused], [staffDoc('p1', { 'track-1': { team: 'Team One', staff: [STAFF_ONE] } })]);

  const leadOf = async (row) => (await workplansOf([row], '2026-11-27')).map(r => [r.activityGroup, r.projectLead?.name ?? null]);

  assert.deepStrictEqual([await leadOf({ id: 'p1' }), await leadOf({ id: 'p1', eacDecision: { name: 'Certificate Issued' } })],
    [[['active', 'Staff One']], [['steady-state', null]]]);
});

test('workplansOf gives every row of a project the same activityGroup', async (t) => {
  const running = trackWork(1, { workState: 'IN_PROGRESS', isActive: true });
  const ended = sheetWork(1, { workTypeCode: 'assessment', decisionDate: '1999-01-01' });
  const inProject = (projectId, docs) => docs.map(doc => ({ ...doc, projectId }));
  storeAcross(t, [...inProject('p-active', [running, ended]), ...inProject('p-done', [assessment, ended]),
    ...inProject('p-steady', [assessment, ended])], []);
  const refused = { eacDecision: { name: 'Certificate Refused' } };

  const rows = await workplansOf([{ id: 'p-active', ...refused }, { id: 'p-done', ...refused }, { id: 'p-steady' }], '2026-11-27');

  const groups = Map.groupBy(rows, row => row.projectId);
  assert.deepStrictEqual([...groups].map(([projectId, works]) => [projectId, works.length, [...new Set(works.map(w => w.activityGroup))]]),
    [['p-active', 2, ['active']], ['p-done', 2, ['did-not-proceed']], ['p-steady', 2, ['steady-state']]]);
});

test('workplansOf groups a project by its shown works only, so a running Track work the override hides does not make it active', async (t) => {
  // Decided before the boundary, so the override hides it whatever its state says.
  const hiddenRunning = trackWork(7, { decisionDate: '2024-06-01', workState: 'IN_PROGRESS', isActive: true });
  storeAcross(t, [hiddenRunning, sheetWork(1, { decisionDate: '2024-06-01' })], [markerDoc(listed)]);

  const rows = await workplansOf([{ id: 'p1', eacDecision: { name: 'Certificate Refused' } }], '2026-11-27');

  assert.deepStrictEqual(rows.map(row => [row.workId, row.activityGroup]), [[sheetId(1), 'did-not-proceed']]);
});
