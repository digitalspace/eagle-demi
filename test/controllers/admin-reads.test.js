'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const config = require('../../src/config');
const monitor = require('../../src/azure/monitor');
const cache = require('../../src/repositories/cache');
const cosmos = require('../../src/db/cosmos-nosql');
const controller = require('../../src/controllers/admin-reads');
const { mockRes } = require('../helpers/mock-res');

/**
 * The settings that decide whether a route answers at all. Restored after each test so an
 * unconfigured case cannot leak into a configured one — nothing else in the suite sets them.
 */
function configure(t, values) {
  const keys = ['auditWorkspaceCustomerId', 'analyticsWorkspaceCustomerId', 'appLogsWorkspaceCustomerId',
    'costScope', 'budgetName'];
  const saved = Object.fromEntries(keys.map((k) => [k, config[k]]));
  Object.assign(config, {
    auditWorkspaceCustomerId: '', analyticsWorkspaceCustomerId: '', appLogsWorkspaceCustomerId: '',
    costScope: '', budgetName: '',
    ...values
  });
  t.after(() => Object.assign(config, saved));
}

/** Serves `stored` as the cached document and records what the controller writes back. */
function spyCache(t, stored) {
  const puts = [];
  t.mock.method(cache, 'get', async () => stored);
  t.mock.method(cache, 'put', async (id, doc) => { puts.push({ id, doc }); return doc; });
  return puts;
}

/** Records every KQL string the controller sends, so a test can assert nothing was sent at all. */
function spyLogs(t, answer) {
  const sent = [];
  t.mock.method(monitor, 'queryLogs', async (customerId, query, timespan, options) => {
    sent.push({ customerId, query, timespan, options });
    return answer(query);
  });
  return sent;
}

test('GET /admin/audit', async (t) => {
  await t.test('rejects an action that is not a bare action name, and queries nothing', async (t) => {
    // The whole reason the pattern exists: `action` is interpolated into KQL. A rejected value
    // must not reach Log Analytics even in a query that would return nothing.
    configure(t, { auditWorkspaceCustomerId: 'ws-audit' });
    const sent = spyLogs(t, () => []);

    const res = mockRes();
    await controller.getAudit({ query: { action: "x' | union DemiEvents_CL //" } }, res);

    assert.strictEqual(res.statusCode, 400);
    assert.deepStrictEqual(sent, [], 'no query may be sent for a rejected input');
  });

  await t.test('rejects an actor outside the pattern, an unlisted window and an over-large limit', async (t) => {
    configure(t, { auditWorkspaceCustomerId: 'ws-audit' });
    const sent = spyLogs(t, () => []);

    for (const query of [{ actor: "a' or '1'=='1" }, { hours: '25' }, { hours: '0' }, { limit: '501' }, { limit: '0' }]) {
      const res = mockRes();
      await controller.getAudit({ query }, res);
      assert.strictEqual(res.statusCode, 400, `${JSON.stringify(query)} must be a 400`);
    }
    assert.deepStrictEqual(sent, []);
  });

  await t.test('accepts camelCase action names the writers use, but not a leading capital', async (t) => {
    configure(t, { auditWorkspaceCustomerId: 'ws-audit' });
    const sent = spyLogs(t, () => []);

    for (const action of ['projectSummary.save', 'pdfTitle.sweep', 'cac.member.remove']) {
      const res = mockRes();
      await controller.getAudit({ query: { action } }, res);
      assert.strictEqual(res.statusCode, 200, `${action} must be accepted`);
      assert.ok(sent.at(-1).query.includes(`where Action == '${action}'`));
    }

    const sentBefore = sent.length;
    const res = mockRes();
    await controller.getAudit({ query: { action: 'ProjectSummary.save' } }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(sent.length, sentBefore);
  });

  await t.test('maps rows to objects and totals the window, not the page', async (t) => {
    // `limit` caps the rows; the total has to come off the summary or a filtered page understates
    // the window. Distinct numbers, so a total read from rows.length fails here.
    configure(t, { auditWorkspaceCustomerId: 'ws-audit' });
    const sent = spyLogs(t, (query) => (query.includes('summarize')
      ? [{ Action: 'key.mint', c: 7 }, { Action: 'project.update', c: 2 }]
      : [{ TimeGenerated: '2026-09-02T00:00:00Z', Action: 'key.mint', ActorName: 'daniel' }]));

    const res = mockRes();
    await controller.getAudit({ query: { hours: '168', limit: '1', action: 'key.mint', actor: 'daniel' } }, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.hours, 168);
    assert.strictEqual(res.body.total, 9);
    assert.deepStrictEqual(res.body.byAction, [
      { action: 'key.mint', count: 7 },
      { action: 'project.update', count: 2 }
    ]);
    assert.deepStrictEqual(res.body.rows, [
      { TimeGenerated: '2026-09-02T00:00:00Z', Action: 'key.mint', ActorName: 'daniel' }
    ]);

    // The window is a service-side parameter, and the validated filters are the only interpolation.
    assert.ok(sent.every((call) => call.timespan === 'P7D'), '168 hours is P7D, sent as timespan');
    assert.ok(sent.every((call) => call.customerId === 'ws-audit'));
    assert.ok(sent[0].query.includes("where Action == 'key.mint'"));
    assert.ok(sent[0].query.includes("ActorId == 'daniel' or ActorName == 'daniel'"));
    assert.ok(sent[0].query.includes('top 1 by TimeGenerated desc'), 'limit caps the rows');
  });

  await t.test('both audit reads skip the query cache, so a row just written shows up', async (t) => {
    configure(t, { auditWorkspaceCustomerId: 'ws-audit' });
    const sent = spyLogs(t, () => []);

    await controller.getAudit({ query: {} }, mockRes());

    assert.deepStrictEqual(sent.map((call) => call.options), [{ fresh: true }, { fresh: true }]);
  });

  await t.test('spans the repoint: this app\'s analytics rows unioned with the old table', async (t) => {
    // The SourceApp filter must sit inside the EagleAudit_CL leg: DemiAudit_CL has no such column,
    // so filtering the union would drop every DemiAudit_CL row.
    configure(t, { auditWorkspaceCustomerId: 'ws-audit', analyticsWorkspaceCustomerId: 'ws-analytics' });
    const sent = spyLogs(t, (query) => (query.includes('summarize') ? [{ Action: 'key.mint', c: 1 }] : []));

    const res = mockRes();
    await controller.getAudit({ query: { action: 'key.mint' } }, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(sent.length, 2, 'both the row page and the per-action count read the union');
    for (const call of sent) {
      assert.strictEqual(call.customerId, 'ws-audit',
        'the query still runs against the DEMI workspace and reaches the other one cross-workspace');
      assert.ok(call.query.startsWith("union DemiAudit_CL, (workspace('ws-analytics').EagleAudit_CL"),
        `unexpected source: ${call.query}`);
      assert.match(call.query, /EagleAudit_CL \| where SourceApp == 'eagle-demi'\)/);
      assert.ok(call.query.indexOf("Action == 'key.mint'") > call.query.indexOf('SourceApp'),
        'the operator filter applies to the union, not to one leg of it');
    }
  });

  await t.test('reads the old table alone until the analytics workspace is configured', async (t) => {
    configure(t, { auditWorkspaceCustomerId: 'ws-audit' });
    const sent = spyLogs(t, () => []);

    const res = mockRes();
    await controller.getAudit({ query: {} }, res);

    assert.strictEqual(res.statusCode, 200);
    for (const call of sent) {
      assert.ok(call.query.startsWith('DemiAudit_CL'), `unexpected source: ${call.query}`);
      assert.ok(!call.query.includes('union'), 'an unconfigured workspace must not reach the query text');
    }
  });

  await t.test('reads the live table alone once the old workspace is gone', async (t) => {
    // The archive is retired when its last row ages out, and the panel must keep working: query the
    // analytics workspace directly, no union, SourceApp filter still applied.
    configure(t, { analyticsWorkspaceCustomerId: 'ws-analytics' });
    const sent = spyLogs(t, () => []);

    const res = mockRes();
    await controller.getAudit({ query: {} }, res);

    assert.strictEqual(res.statusCode, 200);
    for (const call of sent) {
      assert.strictEqual(call.customerId, 'ws-analytics', 'the only configured workspace is queried');
      assert.ok(call.query.startsWith("EagleAudit_CL | where SourceApp == 'eagle-demi'"),
        `unexpected source: ${call.query}`);
      assert.ok(!call.query.includes('DemiAudit_CL'), 'a workspace that is gone must not be named');
    }
  });

  await t.test('answers 503 when no audit workspace is configured', async (t) => {
    configure(t, {});
    const sent = spyLogs(t, () => []);

    const res = mockRes();
    await controller.getAudit({ query: {} }, res);

    assert.strictEqual(res.statusCode, 503);
    assert.deepStrictEqual(res.body, { success: false, error: 'not configured' });
    assert.deepStrictEqual(sent, []);
  });
});

test('GET /admin/analytics', async (t) => {
  await t.test('rejects a window that is not 7 or 30 days, and queries nothing', async (t) => {
    configure(t, { auditWorkspaceCustomerId: 'ws-audit', appLogsWorkspaceCustomerId: 'ws-logs' });
    const sent = spyLogs(t, () => []);

    const res = mockRes();
    await controller.getAnalytics({ query: { days: '365' } }, res);

    assert.strictEqual(res.statusCode, 400);
    assert.deepStrictEqual(sent, []);
  });

  await t.test('reads usage from the audit workspace and requests from the app one', async (t) => {
    // Two workspaces, and swapping them is silent — each answers the other's query with nothing.
    configure(t, { auditWorkspaceCustomerId: 'ws-audit', appLogsWorkspaceCustomerId: 'ws-logs' });
    const sent = spyLogs(t, (query) => {
      if (query.startsWith('AppRequests')) return [{ requests: 40, failed: 1, p95DurationMs: 250 }];
      if (query.includes('bin(hour, 1d)')) {
        return [{ day: '2026-09-01T00:00:00Z', events: 5, peakHourUsers: 3 }];
      }
      if (query.includes('EventName')) return [{ EventName: 'search', c: 12 }];
      return [{ events: 9, peakHourUsers: 4 }];
    });

    const res = mockRes();
    await controller.getAnalytics({ query: { days: '30' } }, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.days, 30);
    assert.deepStrictEqual(res.body.totals, { events: 9, peakHourUsers: 4 });
    assert.deepStrictEqual(res.body.perDay, [
      { day: '2026-09-01T00:00:00Z', events: 5, peakHourUsers: 3 }
    ]);
    assert.deepStrictEqual(res.body.topEvents, [{ name: 'search', count: 12 }]);
    assert.strictEqual(res.body.topSearches, undefined);
    assert.deepStrictEqual(res.body.requests.window, { requests: 40, failed: 1, p95DurationMs: 250 });

    const events = sent.filter((call) => call.query.includes('DemiEventsHourly_CL'));
    const requests = sent.filter((call) => call.query.startsWith('AppRequests'));
    assert.ok(events.length && events.every((call) => call.customerId === 'ws-audit'));
    assert.ok(requests.length && requests.every((call) => call.customerId === 'ws-logs'));
    // The last 24 hours is reported beside the window, so one of the two must not be P30D.
    assert.deepStrictEqual(requests.map((call) => call.timespan).sort(), ['P30D', 'PT24H']);
  });

  await t.test('keeps the query cache, which a dashboard read can live with', async (t) => {
    configure(t, { auditWorkspaceCustomerId: 'ws-audit', appLogsWorkspaceCustomerId: 'ws-logs' });
    const sent = spyLogs(t, () => []);

    await controller.getAnalytics({ query: {} }, mockRes());

    assert.strictEqual(sent.length, 5);
    assert.ok(sent.every((call) => !(call.options && call.options.fresh)));
  });

  await t.test('reads the hourly rollup and never the raw Auxiliary table', async (t) => {
    // DemiEvents_CL is Auxiliary-plan: an interactive query against it returns no rows at all,
    // so naming it is the bug this route had rather than a style preference.
    configure(t, { auditWorkspaceCustomerId: 'ws-audit', appLogsWorkspaceCustomerId: 'ws-logs' });
    const sent = spyLogs(t, () => []);

    await controller.getAnalytics({ query: {} }, mockRes());

    const usage = sent.filter((call) => !call.query.startsWith('AppRequests'));
    assert.strictEqual(usage.length, 3);
    for (const call of usage) {
      assert.ok(call.query.includes('DemiEventsHourly_CL'), call.query);
      assert.ok(!call.query.includes('DemiEvents_CL'), call.query);
      // count()/dcount() belong to the raw table; the rollup carries pre-aggregated columns.
      assert.ok(!call.query.includes('count('), call.query);
    }
  });

  await t.test('rebuilds the hour before taking the peak, and sums events', async (t) => {
    // The rollup is one row per (hour, EventName, ActorType, ProjectId, Env), so a max over raw
    // rows reads the biggest bucket rather than the busiest hour.
    configure(t, { auditWorkspaceCustomerId: 'ws-audit', appLogsWorkspaceCustomerId: 'ws-logs' });
    const sent = spyLogs(t, () => []);

    await controller.getAnalytics({ query: {} }, mockRes());

    const users = sent.filter((call) => call.query.includes('Users'));
    assert.strictEqual(users.length, 2);
    for (const call of users) {
      const perHour = call.query.indexOf('hourUsers = sum(Users) by hour = bin(TimeGenerated, 1h)');
      assert.ok(perHour > 0, call.query);
      assert.ok(call.query.indexOf('max(') > perHour, 'the peak comes after the hours are rebuilt');
      assert.ok(call.query.includes('peakHourUsers = max(hourUsers)'), call.query);
      assert.ok(call.query.includes('events = sum(hourEvents)'), call.query);
    }

    const top = sent.find((call) => call.query.includes('by EventName'));
    assert.ok(top.query.includes('c = sum(Events) by EventName'), top.query);
  });

  await t.test('answers 503 when only one of the two workspaces is configured', async (t) => {
    configure(t, { auditWorkspaceCustomerId: 'ws-audit' });
    const sent = spyLogs(t, () => []);

    const res = mockRes();
    await controller.getAnalytics({ query: {} }, res);

    assert.strictEqual(res.statusCode, 503);
    assert.deepStrictEqual(res.body, { success: false, error: 'not configured' });
    assert.deepStrictEqual(sent, []);
  });
});

test('GET /admin/cost', async (t) => {
  await t.test('sums the month to date by resource and by service', async (t) => {
    configure(t, { costScope: '/subscriptions/s/resourceGroups/rg', budgetName: 'demi-budget-test' });
    spyCache(t, null);
    t.mock.method(monitor, 'queryCost', async () => [
      { Cost: 100, ResourceId: '/rg/search', ServiceName: 'Azure AI Search', Currency: 'CAD' },
      { Cost: 25, ResourceId: '/rg/cosmos', ServiceName: 'Azure Cosmos DB', Currency: 'CAD' },
      // Same resource, second service: both breakdowns must fold rather than overwrite.
      { Cost: 5, ResourceId: '/rg/search', ServiceName: 'Bandwidth', Currency: 'CAD' }
    ]);
    t.mock.method(monitor, 'getBudget', async () => ({ name: 'demi-budget-test', amount: 400, spend: 0, currency: 'CAD' }));

    const res = mockRes();
    await controller.getCost({}, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.total, 130);
    assert.strictEqual(res.body.currency, 'CAD');
    assert.deepStrictEqual(res.body.byResource, [
      { resourceId: '/rg/search', cost: 105 },
      { resourceId: '/rg/cosmos', cost: 25 }
    ]);
    assert.deepStrictEqual(res.body.byService[0], { service: 'Azure AI Search', cost: 100 });
    assert.strictEqual(res.body.budget.amount, 400);
  });

  await t.test('stores the fresh figures so the other instances need not fetch them', async (t) => {
    // The whole point of moving the cache off the instance: up to 20 Flex instances, each of
    // which otherwise spends its own call against the same tenant quota.
    configure(t, { costScope: '/subscriptions/s/resourceGroups/rg' });
    const puts = spyCache(t, null);
    t.mock.method(monitor, 'queryCost', async () => [
      { Cost: 9, ResourceId: '/rg/a', ServiceName: 'A', Currency: 'CAD' }
    ]);

    const res = mockRes();
    await controller.getCost({}, res);

    assert.strictEqual(puts.length, 1, 'the answer must be written back to the shared cache');
    assert.strictEqual(puts[0].id, 'cost-mtd');
    assert.deepStrictEqual(puts[0].doc.body, res.body);
  });

  await t.test('a cached document under an hour old answers without a cost query', async (t) => {
    configure(t, { costScope: '/subscriptions/s/resourceGroups/rg' });
    const body = { success: true, asOf: '2026-09-02T00:00:00.000Z', total: 42 };
    spyCache(t, { id: 'cost-mtd', storedAt: new Date(Date.now() - 60_000).toISOString(), body });
    t.mock.method(monitor, 'queryCost', async () => { throw new Error('must not be called'); });

    const res = mockRes();
    await controller.getCost({}, res);

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body, body);
  });

  await t.test('answers a stale cached figure when Cost Management returns 429', async (t) => {
    // Cost Management rate-limits per tenant. A figure from yesterday is worth more than a 500,
    // as long as the response says which it is.
    configure(t, { costScope: '/subscriptions/s/resourceGroups/rg' });
    const body = { success: true, asOf: '2026-09-01T00:00:00.000Z', total: 42 };
    spyCache(t, { id: 'cost-mtd', storedAt: '2026-09-01T00:00:00.000Z', body });
    t.mock.method(monitor, 'queryCost', async () => { throw new Error('429 Too many requests'); });

    const res = mockRes();
    await controller.getCost({}, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.stale, true);
    assert.strictEqual(res.body.total, 42);
    assert.strictEqual(res.body.asOf, '2026-09-01T00:00:00.000Z', 'asOf stays the cache\'s own');
  });

  await t.test('answers 503, never 500, when a 429 finds nothing cached', async (t) => {
    configure(t, { costScope: '/subscriptions/s/resourceGroups/rg' });
    spyCache(t, null);
    t.mock.method(monitor, 'queryCost', async () => { throw new Error('429 Too many requests'); });

    const res = mockRes();
    await controller.getCost({}, res);

    assert.strictEqual(res.statusCode, 503);
    assert.deepStrictEqual(res.body, {
      success: false,
      error: 'cost data rate-limited by Azure, retry in a few minutes'
    });
  });

  await t.test('omits the budget rather than the spend when no budget is named', async (t) => {
    configure(t, { costScope: '/subscriptions/s/resourceGroups/rg' });
    spyCache(t, null);
    t.mock.method(monitor, 'queryCost', async () => [{ Cost: 3, ResourceId: '/rg/a', ServiceName: 'A', Currency: 'CAD' }]);
    t.mock.method(monitor, 'getBudget', async () => { throw new Error('must not be called'); });

    const res = mockRes();
    await controller.getCost({}, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.budget, null);
    assert.strictEqual(res.body.total, 3);
  });

  await t.test('reports the spend when the budget read is refused', async (t) => {
    // The budget is a role grant away from the cost query, so a 403 on it must not take the spend
    // figures down with it.
    configure(t, { costScope: '/subscriptions/s/resourceGroups/rg', budgetName: 'demi-budget-test' });
    spyCache(t, null);
    t.mock.method(monitor, 'queryCost', async () => [
      { Cost: 12, ResourceId: '/rg/a', ServiceName: 'A', Currency: 'CAD' }
    ]);
    t.mock.method(monitor, 'getBudget', async () => { throw new Error('403 forbidden'); });

    const res = mockRes();
    await controller.getCost({}, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.budget, null);
    assert.strictEqual(res.body.total, 12);
    assert.strictEqual(res.body.currency, 'CAD');
  });

  await t.test('answers 503 when no cost scope is configured', async (t) => {
    configure(t, {});
    t.mock.method(monitor, 'queryCost', async () => { throw new Error('must not be called'); });

    const res = mockRes();
    await controller.getCost({}, res);

    assert.strictEqual(res.statusCode, 503);
    assert.deepStrictEqual(res.body, { success: false, error: 'not configured' });
  });
});

test('GET /admin/reconcile', async (t) => {
  // Stubbed at the Cosmos layer so the id and container the controller asks for are part of what
  // is tested: a reader keyed on any other row answers 404 here.
  function storeReport(t, rows) {
    t.mock.method(cosmos, 'readItem', async (container, id, partitionKey) =>
      (container === 'config' && partitionKey === id ? rows[id] || null : null));
  }

  await t.test('answers the stored report as the job wrote it', async (t) => {
    const report = {
      ranAt: '2026-10-07T09:00:00.000Z',
      documents: { counts: { 'push-missed': 2 }, ids: { 'push-missed': ['d1', 'd2'] }, truncated: false }
    };
    storeReport(t, {
      [cache.RECONCILE_REPORT_ID]: { id: cache.RECONCILE_REPORT_ID, type: 'cache', storedAt: '2026-10-07T09:05:00.000Z', body: report }
    });

    const res = mockRes();
    await controller.getReconcileReport({}, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.storedAt, '2026-10-07T09:05:00.000Z');
    assert.deepStrictEqual(res.body.report, report);
  });

  await t.test('answers 404 when no report is stored', async (t) => {
    // The cost row shares the container; it must not be mistaken for a report.
    storeReport(t, { 'cost-mtd': { id: 'cost-mtd', storedAt: '2026-10-07T00:00:00.000Z', body: { total: 1 } } });

    const res = mockRes();
    await controller.getReconcileReport({}, res);

    assert.strictEqual(res.statusCode, 404);
    assert.deepStrictEqual(res.body, { success: false, error: 'no reconcile report stored' });
  });

  await t.test('answers 503 without the driver message when Cosmos throws', async (t) => {
    t.mock.method(cosmos, 'readItem', async () => {
      throw new Error('Request to https://example.documents.azure.com failed');
    });

    const res = mockRes();
    await controller.getReconcileReport({}, res);

    assert.strictEqual(res.statusCode, 503);
    assert.deepStrictEqual(res.body, {
      success: false,
      error: 'reconcile report unavailable, retry in a few minutes'
    });
  });

  await t.test('GET /admin/reconcile-engage answers the ENGAGE report, each route its own row', async (t) => {
    const eagleReport = { ranAt: '2026-10-07T09:00:00.000Z', drift: 3 };
    const engageReport = { ranAt: '2026-10-07T10:30:00.000Z', neverSent: [{ id: 'engage-42' }] };
    storeReport(t, {
      [cache.RECONCILE_REPORT_ID]: { storedAt: '2026-10-07T09:05:00.000Z', body: eagleReport },
      'reconcile-engage-report': { storedAt: '2026-10-07T10:35:00.000Z', body: engageReport }
    });

    const engage = mockRes();
    await controller.getReconcileEngageReport({}, engage);
    const eagle = mockRes();
    await controller.getReconcileReport({}, eagle);

    assert.strictEqual(engage.statusCode, 200);
    assert.deepStrictEqual(engage.body, { success: true, storedAt: '2026-10-07T10:35:00.000Z', report: engageReport });
    assert.deepStrictEqual(eagle.body.report, eagleReport);
  });

  await t.test('GET /admin/reconcile-engage answers 404 before the first ENGAGE run', async (t) => {
    storeReport(t, { [cache.RECONCILE_REPORT_ID]: { storedAt: '2026-10-07T09:05:00.000Z', body: { drift: 0 } } });

    const res = mockRes();
    await controller.getReconcileEngageReport({}, res);

    assert.strictEqual(res.statusCode, 404);
  });
});
