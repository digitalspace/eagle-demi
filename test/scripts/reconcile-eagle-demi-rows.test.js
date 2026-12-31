'use strict';

// Reconcile and rows DEMI creates itself: one born in DEMI is not gone from Eagle, and once sync-out
// creates its Eagle copy, that copy (named by the row's `eagleId`) is not missing from DEMI.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { listsSummary, reconcile, report, summaryLine } = require('../../src/scripts/reconcile-eagle');
const { EAGLE_API_BASE, PAGE_SIZE, freshById, settledTotal } = require('../../src/seed/sources');

// The shape the organization mirror writes: `eagleId` equal to `id`.
const EAGLE_ORG = { id: '5c1f7a3e9b1d2c0012340001', eagleId: '5c1f7a3e9b1d2c0012340001', kind: 'Organization', sourceSystem: 'eagle', read: ['public'], isPublished: true };
const DEMI_ORG = { id: '0b7c3d5e-1f2a-4b6c-8d9e-0a1b2c3d4e5f', kind: 'Organization', sourceSystem: 'demi', read: ['public'], isPublished: true };
const COPIED_ORG = { ...DEMI_ORG, id: '1c8d4e6f-2a3b-4c7d-9e0f-1b2c3d4e5f60', eagleId: '5c1f7a3e9b1d2c0012340003' };
const GONE_ORG = { id: '5c1f7a3e9b1d2c0012340002', kind: 'Organization', sourceSystem: 'eagle', read: ['public'], isPublished: true };
const UNCLAIMED_ID = '5c1f7a3e9b1d2c0012340004';

test('an organization created in DEMI is counted but is not drift', () => {
  const summary = listsSummary([EAGLE_ORG, DEMI_ORG], new Set([EAGLE_ORG.id]), new Map([[EAGLE_ORG.id, ['public']]]));

  assert.strictEqual(summary.inDemi, 2);
  assert.deepStrictEqual(summary.unpublishedOrDeleted, []);
  assert.deepStrictEqual(summary.aclMismatch, []);
});

test('an Eagle-mirrored organization Eagle no longer publishes is still drift', () => {
  const summary = listsSummary([EAGLE_ORG, GONE_ORG, DEMI_ORG], new Set([EAGLE_ORG.id]), new Map());

  assert.deepStrictEqual(summary.unpublishedOrDeleted.map(row => row.id), [GONE_ORG.id]);
});

test('an organization created in DEMI and then in Eagle holds its Eagle copy and no other', () => {
  const summary = listsSummary([EAGLE_ORG, COPIED_ORG],
    new Set([EAGLE_ORG.id, COPIED_ORG.eagleId, UNCLAIMED_ID]), new Map());

  assert.deepStrictEqual(summary.eagleOnly, [UNCLAIMED_ID]);
  assert.deepStrictEqual(summary.unpublishedOrDeleted, []);
});

test('an Eagle-owned organization keeps its match when a DEMI row claims the same Eagle id', () => {
  const owned = { ...EAGLE_ORG, id: COPIED_ORG.eagleId, eagleId: COPIED_ORG.eagleId };
  const summary = listsSummary([owned, COPIED_ORG], new Set([COPIED_ORG.eagleId]), new Map());

  assert.deepStrictEqual(summary.unpublishedOrDeleted, []);
  assert.deepStrictEqual(summary.eagleOnly, []);
});

test('an organization whose Eagle copy is gone is in no drift bucket', () => {
  const summary = listsSummary([COPIED_ORG], new Set(), new Map());

  assert.deepStrictEqual(summary.eagleOnly, []);
  assert.deepStrictEqual(summary.unpublishedOrDeleted, []);
  assert.deepStrictEqual(summary.trackOnly, []);
  assert.deepStrictEqual(summary.unresolvedParent, []);
});

const LONG_AGO = '2020-01-01T00:00:00.000Z';
const FAR_AHEAD = '2999-01-01T00:00:00.000Z';

/** A row DEMI owns, sent to Eagle at its stored version unless `over` says otherwise. */
const sentRow = (id, over = {}) => ({
  id, eagleId: `copy-${id}`, projectId: '207', sourceSystem: 'demi', read: ['staff', 'idir', 'public'], isPublished: true,
  syncVersion: 2, syncOut: { eagle: { status: 'sent', sentVersion: 2 } }, ...over
});
const STAFF_ONLY = { read: ['staff'], isPublished: false };

/** One project, Track 207 / Eagle P1, holding `rows`, against an Eagle that publishes `eagle` (dataset -> ids). */
function depsFor({ documents = [], periods = [], lists = [], notifications = [], updates = [], comments = {} } = {}, eagle = {}) {
  const none = { listAclRows: async () => [] };
  const listsOf = kind => lists.filter(row => row.kind === kind);
  return {
    sources: {
      EAGLE_API_BASE, PAGE_SIZE, freshById, settledTotal,
      loadTrackProjects: () => [{ track_project_id: 207, name: 'P1', epic_guid: 'P1' }],
      fetchEagleProjects: async () => [{ _id: 'P1' }],
      fetchAllPages: async (base, dataset) => (eagle[dataset] || []).map(id => ({ _id: id, project: 'P1' })),
      streamEagleDocuments: async onPage => onPage((eagle.Document || []).map(id => ({ _id: id, project: 'P1' }))),
      fetchJsonWithHeaders: async (url) => {
        const body = ((eagle.Comment || {})[new URL(url).searchParams.get('period')] || []).map(id => ({ _id: id }));
        return { body, headers: new Headers({ 'x-total-count': String(body.length) }) };
      }
    },
    projects: {
      listNative: async () => [],
      listWithEagleId: async () => [{ id: '207', eagleId: 'P1', sourceSystem: 'track' }],
      countWithEagleId: async () => 1
    },
    documents: {
      listSeededIds: async () => [], countSeededIds: async () => 0,
      // As stored: the owned read selects no `sourceSystem`.
      listOwnedCopies: async () => documents.map(({ sourceSystem: _omitted, ...row }) => row),
      countOwnedCopies: async () => documents.length,
      countParentFieldsPending: async () => 0
    },
    commentPeriods: {
      listEveryByProject: async projectId => (projectId === '207' ? periods : []),
      countEveryByProject: async projectId => (projectId === '207' ? periods.length : 0)
    },
    lists: {
      KINDS: { LIST: 'List', ORGANIZATION: 'Organization' },
      listEveryOfKind: async kind => listsOf(kind), countByKind: async kind => listsOf(kind).length
    },
    notifications: { listEvery: async () => notifications, count: async () => notifications.length },
    updates: { listEvery: async () => updates, count: async () => updates.length },
    comments: {
      listEveryByPeriod: async periodId => comments[periodId] || [],
      countByPeriod: async periodId => (comments[periodId] || []).length
    },
    users: none, groups: none, inspections: none
  };
}

/** Both lists of one summary section. */
const copiesOf = ({ copyNotPublic, copyStillPublic }) => ({ copyNotPublic, copyStillPublic });

// Per kind: a public row Eagle does not list, a closed one it still lists, and one of each in step.
const MIXED = [sentRow('lost'), sentRow('open', STAFF_ONLY), sentRow('live'), sentRow('closed', STAFF_ONLY)];
const MIXED_EAGLE = ['copy-open', 'copy-live'];
const KINDS = [
  { section: 'documents', dataset: 'Document', rows: { documents: MIXED } },
  { section: 'commentPeriods', dataset: 'CommentPeriod', rows: { periods: MIXED } },
  { section: 'lists', dataset: 'Organization', rows: { lists: MIXED.map(row => ({ ...row, kind: 'Organization' })) } },
  { section: 'notifications', dataset: 'ProjectNotification', rows: { notifications: MIXED } },
  { section: 'updates', dataset: 'RecentActivity', rows: { updates: MIXED } }
];

for (const { section, dataset, rows } of KINDS) {
  test(`${section}: a sent DEMI row is listed when Eagle shows its copy at the other level`, async () => {
    const summary = await reconcile([], depsFor(rows, { [dataset]: MIXED_EAGLE }));

    assert.deepStrictEqual(copiesOf(summary[section]), { copyNotPublic: ['lost'], copyStillPublic: ['open'] });
  });
}

test('a row whose latest change Eagle has not been sent is in neither list', () => {
  const behind = { syncVersion: 3 };
  const neverSent = { syncOut: { eagle: { status: 'failed', failedVersion: 2 } } };
  const summary = listsSummary([
    sentRow('lost-behind', behind), sentRow('open-behind', { ...behind, ...STAFF_ONLY }),
    sentRow('lost-unsent', neverSent), sentRow('open-unsent', { ...neverSent, ...STAFF_ONLY })
  ], new Set(['copy-open-behind', 'copy-open-unsent']), new Map());

  assert.deepStrictEqual(copiesOf(summary), { copyNotPublic: [], copyStillPublic: [] });
});

test('a document deleted in DEMI that Eagle still lists is still public there', async () => {
  const summary = await reconcile([], depsFor({ documents: [sentRow('d1', { isDeleted: true })] }, { Document: ['copy-d1'] }));

  assert.deepStrictEqual(copiesOf(summary.documents), { copyNotPublic: [], copyStillPublic: ['d1'] });
});

test('an Update scheduled for later is not missing from Eagle until its date', async () => {
  const update = (id, publishDate) => sentRow(id, { status: 'published', publishDate });
  const summary = await reconcile([], depsFor({ updates: [update('later', FAR_AHEAD), update('past', LONG_AGO)] }));

  assert.deepStrictEqual(summary.updates.copyNotPublic, ['past']);
});

test('--comments lists comment copies, read under the Eagle id of a period DEMI made', async () => {
  const period = sentRow('period-1');
  const summary = await reconcile(['--comments'], depsFor(
    { periods: [period], comments: { 'period-1': MIXED } },
    { CommentPeriod: [period.eagleId], Comment: { [period.eagleId]: MIXED_EAGLE } }));

  assert.deepStrictEqual(copiesOf(summary.comments), { copyNotPublic: ['lost'], copyStillPublic: ['open'] });
});

test('filled copy lists reach the report and --json, and change nothing in the alert line', async () => {
  const inStep = await reconcile([], depsFor());
  const summary = await reconcile([], depsFor({ documents: MIXED }, { Document: MIXED_EAGLE }));

  assert.strictEqual(summary.drift, 0);
  assert.strictEqual(summaryLine(summary), summaryLine(inStep));

  const text = report(summary, { json: true });
  assert.match(text, /copyNotPublic .*: 1 — lost$/m);
  assert.match(text, /copyStillPublic .*: 1 — open$/m);
  const { documents } = JSON.parse(text.slice(text.indexOf('\n{') + 1));
  assert.deepStrictEqual(copiesOf(documents), { copyNotPublic: ['lost'], copyStillPublic: ['open'] });
});
