'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const config = require('../../src/config');
const monitor = require('../../src/azure/monitor');
const { recopyEagleFields, exitCodeFor } = require('../../src/scripts/recopy-eagle-fields');

const SINCE = ['--since', '2026-11-05T00:00:00Z'];
const PIN = '5f0000000000000000000001';

/** A mirrored project whose Eagle copy gained a pin DEMI never took; no stamp, no sync-out version. */
const mirrored = (id) => ({
  id, eagleId: `e${id}`, sourceSystem: 'track', _etag: `etag-${id}`,
  sources: { track: { id }, eagle: { _id: `e${id}`, pins: [{ _id: PIN }] } },
  pins: []
});

/**
 * Fakes for every read and write the script makes. `audit` answers the KQL: `total` DEMI rows in the window and
 * the staff-touched `targets`, or `fail` to make the query throw.
 */
function harness(t, { projectRows = [], orgRows = [], audit = {}, workspace = 'ws-analytics' } = {}) {
  const saved = { a: config.analyticsWorkspaceCustomerId, b: config.auditWorkspaceCustomerId };
  config.analyticsWorkspaceCustomerId = workspace;
  config.auditWorkspaceCustomerId = '';
  t.after(() => { config.analyticsWorkspaceCustomerId = saved.a; config.auditWorkspaceCustomerId = saved.b; });

  const calls = { queries: [], reads: 0, writes: [] };
  const deps = {
    now: new Date('2026-12-07T00:00:00Z'),
    readFile: () => 'project:101\nproject:102\n',
    monitor: {
      auditSource: monitor.auditSource,
      async queryLogs(workspaceId, query) {
        calls.queries.push({ workspaceId, query });
        if (audit.fail) throw new Error('403 Forbidden');
        if (query.includes('count()')) return [{ n: audit.total ?? 5 }];
        return audit.targets || [];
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

const LIVE = [...SINCE, '--live', '--ids-file', 'ids.txt'];

test('recopyEagleFields', async (t) => {
  await t.test('keeps a pin edit known only from an EagleAudit_CL row, even with its id in the ids file', async (t) => {
    const { deps, calls } = harness(t, {
      projectRows: [mirrored('101')],
      audit: { targets: [{ TargetType: 'project', TargetId: '101' }] }
    });

    const summary = await recopyEagleFields(LIVE, deps);

    assert.strictEqual(summary.kept, 1);
    assert.strictEqual(summary.copy, 0);
    assert.deepStrictEqual(calls.writes, [], 'a staff-touched row is never overwritten');
    assert.ok(calls.queries.every(q => q.query.startsWith("EagleAudit_CL | where SourceApp == 'eagle-demi'")),
      'the audit read must be this app\'s rows in the analytics workspace');
  });

  await t.test('copies an unedited row that differs, through the etag-guarded write', async (t) => {
    const org = {
      id: 'o1', kind: 'Organization', sourceSystem: 'eagle', read: ['staff'], isPublished: false,
      sources: { eagle: { _id: 'o1', read: ['public', 'staff'] } }
    };
    const { deps, calls } = harness(t, { projectRows: [mirrored('102')], orgRows: [org] });
    deps.readFile = () => 'project:102\norganization:o1\n';

    const summary = await recopyEagleFields(LIVE, deps);

    assert.strictEqual(summary.written, 2);
    assert.strictEqual(exitCodeFor(summary), 0);
    const [project, organization] = calls.writes;
    assert.deepStrictEqual(project.row.pins, [PIN], 'Eagle pins land as ids');
    assert.strictEqual(project.opts.etag, 'etag-102');
    assert.deepStrictEqual(organization.row.read, ['public', 'staff']);
    assert.strictEqual(organization.row.isPublished, true);
    assert.strictEqual(organization.existing, org, 'the stored row supplies the etag');
  });

  await t.test('lists a mirrored row without sources.eagle and never writes it', async (t) => {
    const row = { id: '103', eagleId: 'e103', sourceSystem: 'track', sources: { track: { id: '103' }, eagle: null } };
    const { deps, calls } = harness(t, { projectRows: [row] });
    deps.readFile = () => 'project:103\n';

    const summary = await recopyEagleFields(LIVE, deps);

    assert.strictEqual(summary.listed, 1);
    assert.strictEqual(summary.unmatched, 1);
    assert.strictEqual(exitCodeFor(summary), 1);
    assert.deepStrictEqual(calls.writes, []);
  });

  await t.test('a failed audit read copies nothing and exits non-zero', async (t) => {
    const { deps, calls } = harness(t, { projectRows: [mirrored('102')], audit: { fail: true } });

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
    const { deps, calls } = harness(t, { projectRows: [mirrored('102')], audit: { total: 0 } });

    await assert.rejects(recopyEagleFields(LIVE, deps), /no DEMI audit rows/);
    assert.deepStrictEqual(calls.writes, []);
  });
});
