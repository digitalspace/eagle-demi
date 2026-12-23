'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/config');
const monitor = require('../../src/azure/monitor');
const keycloakAdmin = require('../../src/centre/keycloak-admin');
const { logger } = require('../../src/utils/logger');
const { mockRes } = require('../helpers/mock-res');
const { useEnv } = require('../helpers/sync-out-eagle');
const { getAccessLog } = require('../../src/controllers/centre-access-log');

const SUB = '00000000-0000-4000-8000-000000000001';
const PAT_LEE = '00000000-0000-4000-8000-0000000000a1';
const PAT_SINGH = '00000000-0000-4000-8000-0000000000a2';
const TARGET = '00000000-0000-4000-8000-0000000000b1';
const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const ID_C = '33333333-3333-4333-8333-333333333333';

const group = path => ({ name: path.split('/').pop(), path: `/${path}` });
const DST_ADMIN = [group('CENTRE/SUPER_USER')];
const TRACK_ADMIN = [group('TRACK/INSTANCE_ADMIN')];

/** A grant row as the Log Analytics query API returns it: `Detail` is JSON text. */
const row = (id, at, detail = {}, fields = {}) => ({
  TimeGenerated: at,
  EventId: id,
  Action: 'centre.access.grant',
  Outcome: 'success',
  ActorId: PAT_LEE,
  TargetId: TARGET,
  Detail: JSON.stringify({ appName: 'epic_track', groupName: 'EAO_VIEWER', removed: [], ...detail }),
  ...fields
});

/** Workspace and read client set, the caller's groups stubbed; `answers` are the queryLogs results in order. */
function setup(t, { groups = TRACK_ADMIN, answers = [[]], workspace = 'ws-live' } = {}) {
  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read' });
  const saved = { audit: config.auditWorkspaceCustomerId, live: config.analyticsWorkspaceCustomerId };
  config.auditWorkspaceCustomerId = '';
  config.analyticsWorkspaceCustomerId = workspace;
  t.after(() => { config.auditWorkspaceCustomerId = saved.audit; config.analyticsWorkspaceCustomerId = saved.live; });
  t.mock.method(keycloakAdmin, 'userGroups', async () => groups);
  const queries = [];
  t.mock.method(monitor, 'queryLogs', async (workspaceId, query, timespan, options) => {
    queries.push({ query, timespan, options });
    return answers[queries.length - 1] || [];
  });
  const warnings = [];
  t.mock.method(logger, 'warn', (message) => { warnings.push(message); });
  return { queries, warnings };
}

const lines = query => query.split('\n');

const get = async (query = {}) => {
  const res = mockRes();
  await getAccessLog({ user: { sub: SUB }, query }, res);
  return res;
};

test('two admins with the same token username are two admins, named from the stored detail', async (t) => {
  setup(t, {
    answers: [[
      row(ID_A, '2026-12-20T10:00:02.000Z', { actorName: 'Pat Lee', actorEmail: 'pat.lee@example.ca' }, { ActorName: 'Pat' }),
      row(ID_B, '2026-12-20T10:00:01.000Z', { actorName: 'Pat Singh' }, { ActorName: 'Pat', ActorId: PAT_SINGH })
    ]]
  });

  const res = await get();

  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body.rows.map(r => r.admin), [
    { id: PAT_LEE, name: 'Pat Lee', email: 'pat.lee@example.ca' },
    { id: PAT_SINGH, name: 'Pat Singh', email: null }
  ]);
});

test('q is matched on the stored detail fields only and enters the query as base64', async (t) => {
  const { queries } = setup(t);

  const res = await get({ q: ' Singh ' });

  assert.strictEqual(res.statusCode, 200);
  const { query } = queries[0];
  assert.ok(query.includes(`base64_decode_tostring('${Buffer.from('Singh').toString('base64')}')`));
  assert.ok(query.includes('| where tostring(Detail.actorName) contains needle or tostring(Detail.actorEmail) contains needle' +
    ' or tostring(Detail.targetName) contains needle or tostring(Detail.targetEmail) contains needle' +
    ' or tostring(Detail.username) contains needle\n'));
  assert.ok(!query.includes('Singh'));
  assert.ok(!query.includes('ActorName'));
});

test('a q with an apostrophe answers 200 and puts no quote of its own into the query', async (t) => {
  const { queries } = setup(t);

  const res = await get({ q: "O'Brien" });

  assert.strictEqual(res.statusCode, 200);
  assert.ok(!queries[0].query.includes("O'"));
  assert.ok(queries[0].query.includes(Buffer.from("O'Brien").toString('base64')));
});

test('a DST admin reads every app and the account rows over 30 days by default', async (t) => {
  const { queries } = setup(t, { groups: DST_ADMIN });

  const res = await get();

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.scope.accounts, true);
  assert.ok(res.body.scope.apps.includes('epic_engage'));
  assert.ok(!queries[0].query.includes('Detail.appName'));
  assert.ok(queries[0].query.includes("'centre.user.enable'"));
  assert.strictEqual(queries[0].timespan, 'P30D');
});

test('the log is read past the query cache, so a change just made shows up', async (t) => {
  const { queries } = setup(t);

  await get();

  assert.deepStrictEqual(queries[0].options, { fresh: true });
});

test('the answer names admins, so no cache may store it', async (t) => {
  setup(t, { answers: [[row(ID_A, '2026-12-20T10:00:02.000Z', { actorEmail: 'pat.lee@example.ca' })]] });

  const res = await get();

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.headers['cache-control'], 'private, no-store');
});

test('days is sent as the service-side window', async (t) => {
  const { queries } = setup(t);
  await get({ days: '365' });
  assert.strictEqual(queries[0].timespan, 'P365D');
});

test('a DST admin naming an app reads only that app', async (t) => {
  const { queries } = setup(t, { groups: DST_ADMIN });

  const res = await get({ app: 'epic_engage' });

  assert.strictEqual(res.statusCode, 200);
  assert.ok(lines(queries[0].query).includes("| where tostring(Detail.appName) in ('epic_engage')"));
});

test('an app admin reads only their apps and no account rows', async (t) => {
  const { queries } = setup(t);

  const res = await get();

  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body.scope, { apps: ['epic_track'], accounts: false });
  assert.ok(lines(queries[0].query).includes("| where tostring(Detail.appName) in ('epic_track')"));
  assert.ok(!queries[0].query.includes('centre.user.'));
});

test('the app scope stays its own stage beside the q and cursor filters', async (t) => {
  const { queries } = setup(t, { groups: [...TRACK_ADMIN, group('ENGAGE/EAO_IT_ADMIN')] });

  const res = await get({ q: 'Lee', cursor: `2026-12-20T10:00:00Z|${ID_A}` });

  assert.strictEqual(res.statusCode, 200);
  assert.ok(lines(queries[0].query).includes("| where tostring(Detail.appName) in ('epic_track', 'epic_engage')"));
});

test('the action filter tells approve and grant apart by the request id', async (t) => {
  const { queries } = setup(t);

  await get({ action: 'approve' });
  await get({ action: 'grant' });

  assert.ok(lines(queries[0].query).includes("| where Action == 'centre.access.grant' and isnotempty(tostring(Detail.accessRequestId))"));
  assert.ok(lines(queries[1].query).includes("| where Action == 'centre.access.grant' and isempty(tostring(Detail.accessRequestId))"));
});

test('an app admin asking for account rows gets none and nothing is queried', async (t) => {
  const { queries } = setup(t);

  const res = await get({ action: 'account' });

  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(res.body.rows, []);
  assert.strictEqual(res.body.nextCursor, null);
  assert.deepStrictEqual(queries, []);
});

test('a caller who administers no app is refused as not-admin', async (t) => {
  const { queries, warnings } = setup(t, { groups: [] });

  const res = await get();

  assert.strictEqual(res.statusCode, 403);
  assert.ok(warnings.some(line => line.includes('reason=not-admin')));
  assert.deepStrictEqual(queries, []);
});

test('an app admin asking for another app is refused as other-app', async (t) => {
  const { queries, warnings } = setup(t);

  const res = await get({ app: 'epic_engage' });

  assert.strictEqual(res.statusCode, 403);
  assert.ok(warnings.some(line => line.includes('reason=other-app')));
  assert.deepStrictEqual(queries, []);
});

test('a cursor time with seven fraction digits is accepted', async (t) => {
  const { queries } = setup(t);

  const res = await get({ cursor: `2026-12-20T10:00:00.1234567Z|${ID_A}` });

  assert.strictEqual(res.statusCode, 200);
  assert.ok(queries[0].query.includes('datetime(2026-12-20T10:00:00.1234567Z)'));
});

const BAD_INPUT = [
  { cursor: '2026-12-20T10:00:00Z|not-a-uuid' },
  // Stored ids are lower case and `!in` is case-sensitive, so this one would exclude nothing.
  { cursor: '2026-12-20T10:00:00Z|AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' },
  { q: 'Lee\u202Eevil' },
  { q: 'Lee\u2028Singh' },
  { cursor: `2026-12-20T10:00:00Z') or true //|${ID_A}` },
  { unknown: '1' },
  { days: '7' },
  { limit: '201' },
  { app: "epic_track') or true //" },
  { q: 'a' },
  { q: 'line\nbreak' },
  { app: ['epic_track', 'epic_engage'] }
];

for (const query of BAD_INPUT) {
  test(`${JSON.stringify(query)} is refused with 400 before anything is queried`, async (t) => {
    const { queries } = setup(t);
    assert.strictEqual((await get(query)).statusCode, 400);
    assert.deepStrictEqual(queries, []);
  });
}

test('with no audit workspace the route answers 503', async (t) => {
  setup(t, { workspace: '' });
  assert.strictEqual((await get()).statusCode, 503);
});

test('rows that share a time are paged by id, with no string ordering', async (t) => {
  const shared = '2026-12-20T10:00:00.123Z';
  const A = row(ID_A, shared);
  const B = row(ID_B, shared);
  const C = row(ID_C, '2026-12-20T09:00:00.000Z');
  const { queries } = setup(t, { answers: [[A, B], [B, C]] });

  const first = await get({ limit: '1' });
  assert.ok(lines(queries[0].query).includes('| top 2 by TimeGenerated desc'));
  assert.deepStrictEqual(first.body.rows.map(r => r.id), [ID_A]);
  assert.strictEqual(first.body.nextCursor, `${shared}|${ID_A}`);

  const second = await get({ limit: '1', cursor: first.body.nextCursor });
  assert.ok(queries[1].query.includes(`TimeGenerated == datetime(${shared}) and EventId !in ('${ID_A}')`));
  assert.ok(!queries[1].query.includes('EventId <'));
  assert.deepStrictEqual(second.body.rows.map(r => r.id), [ID_B]);
  assert.strictEqual(second.body.nextCursor, `${shared}|${ID_A},${ID_B}`);
});

test('a grant that approves a request reads as approve, one without as grant', async (t) => {
  setup(t, {
    answers: [[
      row(ID_A, '2026-12-20T10:00:02.000Z', { accessRequestId: 'pending:epic_track:x', removed: ['EAO_VIEWER'], groupName: 'EAO_ADMIN' }),
      row(ID_B, '2026-12-20T10:00:01.000Z')
    ]]
  });

  const { rows } = (await get()).body;

  assert.deepStrictEqual(rows.map(r => r.action), ['approve', 'grant']);
  assert.strictEqual(rows[0].accessRequestId, 'pending:epic_track:x');
  assert.deepStrictEqual(rows[0].change, { removed: ['EAO_VIEWER'], granted: 'EAO_ADMIN' });
});

test('Detail is read from JSON text or an object; bad JSON gives nulls and one warning', async (t) => {
  const detail = { actorName: 'Pat Lee', appName: 'epic_track', groupName: 'EAO_VIEWER', removed: ['EAO_ADMIN'] };
  const { warnings } = setup(t, {
    answers: [[
      row(ID_A, '2026-12-20T10:00:03.000Z', detail),
      { ...row(ID_B, '2026-12-20T10:00:02.000Z'), Detail: detail },
      { ...row(ID_C, '2026-12-20T10:00:01.000Z'), Detail: '{"appName":' }
    ]]
  });

  const { rows } = (await get()).body;

  assert.strictEqual(rows[0].admin.name, 'Pat Lee');
  assert.strictEqual(rows[0].appName, 'epic_track');
  assert.deepStrictEqual(rows[0].change, { removed: ['EAO_ADMIN'], granted: 'EAO_VIEWER' });
  assert.deepStrictEqual({ ...rows[1], id: ID_A, at: rows[0].at }, rows[0]);
  assert.strictEqual(rows[2].admin.name, null);
  assert.strictEqual(rows[2].appName, null);
  assert.deepStrictEqual(warnings.filter(line => line.includes('Detail')), [
    `[demi-api] centre access log row has unreadable Detail eventId=${ID_C}`
  ]);
});

test('a reject row names the requester from the detail and never returns the hidden columns', async (t) => {
  setup(t, {
    groups: DST_ADMIN,
    answers: [[{
      ...row(ID_A, '2026-12-20T10:00:00.000Z', { userId: TARGET, username: 'plee@idir', reason: 'conflict', status: 409 }),
      Action: 'centre.access-request.reject',
      Outcome: 'failure',
      TargetId: 'pending:epic_track:x',
      SourceIp: '10.0.x.x',
      ActorRoles: 'staff',
      CorrelationId: 'c-1'
    }]]
  });

  const [entry] = (await get()).body.rows;

  assert.strictEqual(entry.action, 'reject');
  assert.deepStrictEqual(entry.user, { id: TARGET, name: null, email: null, username: 'plee@idir' });
  assert.strictEqual(entry.accessRequestId, 'pending:epic_track:x');
  assert.deepStrictEqual([entry.result, entry.reason, entry.status], ['failed', 'conflict', 409]);
  assert.ok(!JSON.stringify(entry).includes('10.0.x.x'));
  assert.ok(!JSON.stringify(entry).includes('c-1'));
});

test('a refused row reads as refused, not as a change that was made', async (t) => {
  setup(t, {
    groups: TRACK_ADMIN,
    answers: [[row(ID_A, '2026-12-20T10:00:00.000Z', { reason: 'target-dst-admin' }, { Outcome: 'refused' })]]
  });

  const [entry] = (await get()).body.rows;

  // The whole point of recording a refusal: 'succeeded' here would read as "this access was granted".
  assert.deepStrictEqual([entry.result, entry.reason], ['refused', 'target-dst-admin']);
});
