'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const config = require('../../src/config');
const monitor = require('../../src/azure/monitor');
const { recopyEagleFields, exitCodeFor } = require('../../src/scripts/recopy-eagle-fields');

const SINCE = ['--since', '2026-11-05T00:00:00Z'];
const LIVE = [...SINCE, '--live', '--ids-file', 'ids.txt'];
const PIN = '5f0000000000000000000001';

/** A mirrored project whose Eagle copy gained a pin DEMI never took; no stamp, no sync-out version. */
const mirrored = (id, extra = {}) => ({
  id, eagleId: `e${id}`, sourceSystem: 'track', _etag: `etag-${id}`,
  sources: { track: { id }, eagle: { _id: `e${id}`, pins: [{ _id: PIN }] } },
  pins: [],
  ...extra
});
const PIN_CHANGE = { pins: { from: [], to: [PIN] } };

/** The rows of a `distinct TargetType, TargetId` answer that the KQL's target and action filters let through. */
function auditAnswer(query, rows) {
  const listed = (re) => ((query.match(re) || [])[1] || '').match(/'[^']+'/g) || [];
  const types = listed(/TargetType in \(([^)]*)\)/);
  const excluded = listed(/Action !in \(([^)]*)\)/);
  const suffixes = [...query.matchAll(/Action endswith '([^']+)'/g)].map(m => m[1]);
  return rows
    .filter(r => types.includes(`'${r.TargetType}'`))
    .filter(r => !excluded.includes(`'${r.Action}'`) && !suffixes.some(s => r.Action.endsWith(s)))
    .map(({ TargetType, TargetId }) => ({ TargetType, TargetId }));
}

/**
 * Fakes for every read and write. `audit.targets` pass through the sent KQL's action filter; `audit.total` is the
 * window's row count, `audit.fail` throws; `ids` maps each reviewed key to its dry-run changes.
 */
function harness(t, { projectRows = [], orgRows = [], audit = {}, ids = {}, workspace = 'ws-analytics' } = {}) {
  const saved = { a: config.analyticsWorkspaceCustomerId, b: config.auditWorkspaceCustomerId };
  config.analyticsWorkspaceCustomerId = workspace;
  config.auditWorkspaceCustomerId = '';
  t.after(() => { config.analyticsWorkspaceCustomerId = saved.a; config.auditWorkspaceCustomerId = saved.b; });

  const calls = { queries: [], reads: 0, writes: [] };
  const deps = {
    now: new Date('2026-12-07T00:00:00Z'),
    readFile: () => Object.entries(ids).map(([key, changes]) => `${key} ${JSON.stringify(changes)}`).join('\n'),
    monitor: {
      auditSource: monitor.auditSource,
      async queryLogs(workspaceId, query) {
        calls.queries.push({ workspaceId, query });
        if (audit.fail) throw new Error('403 Forbidden');
        if (query.includes('count()')) return [{ n: audit.total ?? 5 }];
        return auditAnswer(query, audit.targets || []);
      }
    },
    projects: {
      async listVisible() { calls.reads++; return { items: projectRows }; },
      async upsert(row, opts) { calls.writes.push({ row, opts }); return row; }
    },
    lists: {
      KINDS: { ORGANIZATION: 'Organization' },
      async listEveryOfKind() { calls.reads++; return orgRows; },
      async upsert(row, existing) { calls.writes.push({ row, existing }); return row; }
    }
  };
  return { deps, calls };
}

const target = (TargetId, Action = 'project.update', TargetType = 'project') => ({ TargetType, TargetId, Action });

test('recopyEagleFields', async (t) => {
  await t.test('copies an unedited row that differs through the etag-guarded write; pushes and reads are no edit', async (t) => {
    const org = {
      id: 'o1', kind: 'Organization', sourceSystem: 'eagle', read: ['staff'], isPublished: false,
      sources: { eagle: { _id: 'o1', read: ['public', 'staff'] } }
    };
    const eagleLists = {
      pinsRead: ['public', 'staff'], pinsHistory: [{ pins: [PIN] }],
      reviewExtensions: [{ type: 'Extension' }], reviewSuspensions: [{ type: 'Suspension' }]
    };
    const row = mirrored('102', { pinsRead: ['staff'] });
    Object.assign(row.sources.eagle, eagleLists);
    const { deps, calls } = harness(t, {
      projectRows: [row], orgRows: [org],
      audit: { targets: [target('102', 'project.push'), target('o1', 'organization.read', 'organization')] },
      ids: {
        'project:102': {
          ...PIN_CHANGE,
          reviewExtensions: { from: null, to: eagleLists.reviewExtensions },
          reviewSuspensions: { from: null, to: eagleLists.reviewSuspensions },
          pinsRead: { from: ['staff'], to: eagleLists.pinsRead },
          pinsHistory: { from: null, to: eagleLists.pinsHistory }
        },
        'organization:o1': { read: { from: ['staff'], to: ['public', 'staff'] }, isPublished: { from: false, to: true } }
      }
    });
    const reviewed = deps.readFile();
    deps.readFile = () => `# reviewed 2026-12-07\n\n${reviewed}\n\n`;

    const summary = await recopyEagleFields(LIVE, deps);

    assert.strictEqual(summary.written, 2);
    assert.strictEqual(exitCodeFor(summary), 0);
    const [project, organization] = calls.writes;
    assert.deepStrictEqual(project.row.pins, [PIN], 'Eagle pins land as ids');
    const { pinsRead, pinsHistory, reviewExtensions, reviewSuspensions } = project.row;
    assert.deepStrictEqual({ pinsRead, pinsHistory, reviewExtensions, reviewSuspensions }, eagleLists);
    assert.strictEqual(project.opts.etag, 'etag-102');
    assert.deepStrictEqual(organization.row.read, ['public', 'staff']);
    assert.strictEqual(organization.row.isPublished, true);
    assert.strictEqual(organization.existing, org, 'the stored row supplies the etag');
  });

  await t.test('a dry run reports the copy and writes nothing', async (t) => {
    const { deps, calls } = harness(t, { projectRows: [mirrored('102')] });

    const summary = await recopyEagleFields(SINCE, deps);

    assert.strictEqual(summary.copy, 1);
    assert.deepStrictEqual(calls.writes, []);
  });

  await t.test('copies a Track row whose eagle-<id> twin was only narrowed by a push', async (t) => {
    const { deps } = harness(t, {
      projectRows: [mirrored('102')],
      audit: { targets: [target('eagle-e102', 'project.narrowTwin')] }
    });

    const summary = await recopyEagleFields(SINCE, deps);

    assert.strictEqual(summary.copy, 1);
    assert.strictEqual(summary.kept, 0);
  });

  // Every staff-write trace keeps the row, even with its key and changes in the reviewed ids file.
  const relinked = mirrored('207', {
    eagleId: 'eX', pins: ['staffpin'], pinsRead: ['staff'], projectCACPublished: false,
    sources: { track: { id: '207' }, eagle: { _id: 'eX', pins: ['eaglepin'], pinsRead: ['public', 'staff'], projectCACPublished: true } }
  });
  const kept = [
    { name: 'a pin edit known only from an EagleAudit_CL row', row: mirrored('101'), targets: [target('101')] },
    { name: 'demiOwnedAt', row: mirrored('103', { demiOwnedAt: '2026-11-20T00:00:00Z' }) },
    { name: 'a staffEditedAt stamp', row: mirrored('104', { staffEditedAt: { name: '2026-11-20T00:00:00Z' } }) },
    { name: 'syncVersion above 0', row: mirrored('105', { syncVersion: 2 }) },
    {
      name: "an organization with sourceSystem 'demi'", kind: 'organization',
      row: { id: 'o2', kind: 'Organization', sourceSystem: 'demi', read: ['staff'], sources: { eagle: { read: ['public'] } } }
    },
    {
      name: 'staff pins and an unpublished CAC on the eagle-<id> twin before the Track relink',
      row: relinked, targets: [target('eagle-eX')]
    },
    {
      name: 'an edit on a twin folded into this Track row', row: mirrored('208'),
      extraRows: [{ id: 'eagle-eY', eagleId: 'eY', sourceSystem: 'eagle', foldedInto: '208', sources: {} }],
      targets: [target('eagle-eY')]
    },
    {
      // The ids file holds the twin's exact dry-run changes, so only the verdict can stop the write.
      name: 'a CAC unpublish audited only on the Track row it is folded into',
      row: {
        id: 'eagle-eZ', eagleId: 'eZ', sourceSystem: 'eagle', foldedInto: '209', projectCACPublished: false,
        sources: { eagle: { _id: 'eZ', projectCACPublished: true } }
      },
      extraRows: [mirrored('209', { eagleId: 'eZ', sources: { track: { id: '209' }, eagle: { _id: 'eZ' } } })],
      targets: [target('209', 'project.cac.update')],
      changes: { projectCACPublished: { from: false, to: true } }
    },
    {
      name: 'a staffEditedAt stamp only on the Track row it is folded into',
      row: { id: 'eagle-eW', eagleId: 'eW', sourceSystem: 'eagle', foldedInto: '210', sources: { eagle: { pins: [PIN] } } },
      extraRows: [mirrored('210', { eagleId: 'eW', staffEditedAt: { name: '2026-11-20T00:00:00Z' }, sources: { track: {}, eagle: {} } })],
      changes: { pins: { from: null, to: [PIN] } }
    },
    {
      name: 'an organization audit event and no other trace', kind: 'organization',
      row: { id: 'o3', kind: 'Organization', sourceSystem: 'eagle', read: ['staff'], sources: { eagle: { read: ['public'] } } },
      targets: [target('o3', 'organization.unpublish', 'organization')]
    }
  ];
  for (const c of kept) {
    await t.test(`keeps a row with ${c.name}`, async (t) => {
      const kind = c.kind || 'project';
      const { deps, calls } = harness(t, {
        [kind === 'project' ? 'projectRows' : 'orgRows']: [c.row, ...(c.extraRows || [])],
        audit: { targets: c.targets || [] },
        ids: { [`${kind}:${c.row.id}`]: c.changes || {} }
      });

      const summary = await recopyEagleFields(LIVE, deps);

      assert.strictEqual(summary.kept, 1);
      assert.strictEqual(summary.copy, 0);
      assert.deepStrictEqual(calls.writes, [], 'a staff-written row is never overwritten');
    });
  }

  const listed = [
    { name: 'without sources.eagle', row: { id: '106', eagleId: 'e106', sourceSystem: 'track', sources: { track: {}, eagle: null } } },
    { name: 'whose Eagle pins are not a list', row: mirrored('107', { sources: { track: {}, eagle: { pins: PIN } } }) }
  ];
  for (const c of listed) {
    await t.test(`lists a mirrored row ${c.name} and never writes it`, async (t) => {
      const { deps, calls } = harness(t, { projectRows: [c.row], ids: { [`project:${c.row.id}`]: {} } });

      const summary = await recopyEagleFields(LIVE, deps);

      assert.strictEqual(summary.listed, 1);
      assert.strictEqual(exitCodeFor(summary), 1, 'a reviewed key that is no copy fails the run');
      assert.deepStrictEqual(calls.writes, []);
    });
  }

  await t.test('skips a reviewed copy whose stored values moved since the dry run', async (t) => {
    const { deps, calls } = harness(t, {
      projectRows: [mirrored('102', { pins: ['added-after-review'] })],
      ids: { 'project:102': PIN_CHANGE }
    });

    const summary = await recopyEagleFields(LIVE, deps);

    assert.strictEqual(summary.unmatched, 1);
    assert.deepStrictEqual(calls.writes, []);
  });

  await t.test('a write that loses the etag race is counted failed and exits non-zero', async (t) => {
    const { deps } = harness(t, { projectRows: [mirrored('102')], ids: { 'project:102': PIN_CHANGE } });
    deps.projects.upsert = async () => { throw Object.assign(new Error('Precondition Failed'), { code: 412 }); };

    const summary = await recopyEagleFields(LIVE, deps);

    assert.strictEqual(summary.failed, 1);
    assert.strictEqual(summary.written, 0);
    assert.strictEqual(exitCodeFor(summary), 1);
  });

  await t.test('a failed audit read copies nothing and exits non-zero', async (t) => {
    const { deps, calls } = harness(t, { projectRows: [mirrored('102')], audit: { fail: true }, ids: { 'project:102': PIN_CHANGE } });

    await assert.rejects(recopyEagleFields(LIVE, deps), /audit read failed/);
    assert.deepStrictEqual(calls.writes, []);
  });

  await t.test('an unset ANALYTICS_WORKSPACE_CUSTOMER_ID exits non-zero before any read', async (t) => {
    const { deps, calls } = harness(t, { projectRows: [mirrored('102')], workspace: '' });

    await assert.rejects(recopyEagleFields(SINCE, deps), /ANALYTICS_WORKSPACE_CUSTOMER_ID/);
    assert.deepStrictEqual(calls.queries, []);
    assert.strictEqual(calls.reads, 0);
  });

  await t.test('a window with no DEMI audit rows exits non-zero and copies nothing', async (t) => {
    const { deps, calls } = harness(t, { projectRows: [mirrored('102')], audit: { total: 0 }, ids: { 'project:102': PIN_CHANGE } });

    await assert.rejects(recopyEagleFields(LIVE, deps), /no DEMI audit rows/);
    assert.deepStrictEqual(calls.writes, []);
  });
});
