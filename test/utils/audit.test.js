'use strict';

process.env.NODE_ENV = 'test';
// Both must be present or the writer is inert by design. The values are never dialled — the
// transport is stubbed below — they only have to be non-empty.
process.env.AUDIT_DCR_ENDPOINT = 'https://dcr-test.canadacentral-1.ingest.monitor.azure.com';
process.env.AUDIT_DCR_IMMUTABLE_ID = 'dcr-testimmutableid';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/config');
const { logger } = require('../../src/utils/logger');
const audit = require('../../src/utils/audit');

function fakeReq(overrides = {}) {
  return {
    id: 'req-abc123',
    headers: { 'user-agent': 'Mozilla/5.0', 'x-forwarded-for': '142.34.7.9' },
    socket: { remoteAddress: '142.34.7.9' },
    user: {
      sub: 'kc-sub-1',
      preferred_username: 'someone@idir',
      realm_access: { roles: ['sysadmin', 'project:abc'] }
    },
    ...overrides
  };
}

test('audit writer', async (t) => {
  let sent = [];

  t.beforeEach(() => {
    sent = [];
    audit._setTransport(async (stream, rows) => { sent.push({ stream, rows }); });
  });

  t.afterEach(async () => {
    await audit.flush();
    audit._resetTransport();
  });

  await t.test('buffers rather than sending on every call', async () => {
    audit.auditEvent(fakeReq(), { action: 'project.delete', targetType: 'project', targetId: 'p1' });
    assert.strictEqual(sent.length, 0, 'nothing should leave the process before a flush');

    await audit.flush();
    assert.strictEqual(sent.length, 1);
    // The literal, not audit.AUDIT_STREAM: that reads the same config value the code under test
    // does, so the pair would agree on any name at all, including a wrong one.
    assert.strictEqual(sent[0].stream, 'Custom-DemiAudit_CL');
    assert.strictEqual(sent[0].rows.length, 1);
  });

  await t.test('an environment with no events DCR sends both streams to the audit one', async () => {
    // config.js falls EVENTS_DCR_ENDPOINT back to AUDIT_DCR_ENDPOINT. Only the URL proves it: a
    // stream sent to a rule that does not declare it gets a 400 nothing downstream reports.
    const demiDcr = {
      endpoint: 'https://dcr-test.canadacentral-1.ingest.monitor.azure.com',
      immutableId: 'dcr-testimmutableid'
    };
    assert.deepStrictEqual(audit._destinationFor(audit.EVENTS_STREAM), demiDcr);
    assert.deepStrictEqual(audit._destinationFor('Custom-DemiAudit_CL'), demiDcr);
  });

  await t.test('records actor, correlation id and unmasked IP for the DCR to mask', async () => {
    audit.auditEvent(fakeReq(), {
      action: 'document.delete',
      outcome: 'denied',
      targetType: 'document',
      targetId: 'd9',
      projectId: 'p1',
      detail: { reason: 'not permitted' }
    });
    await audit.flush();

    const row = sent[0].rows[0];
    // EagleAudit_CL holds every EPIC app's rows, so a row that does not name its writer is a row
    // GET /admin/audit cannot tell from eagle-api's or ENGAGE's.
    assert.strictEqual(row.SourceApp, 'eagle-demi');
    assert.strictEqual(row.Action, 'document.delete');
    assert.strictEqual(row.Outcome, 'denied');
    assert.strictEqual(row.ActorId, 'kc-sub-1');
    assert.strictEqual(row.ActorType, 'user');
    assert.strictEqual(row.CorrelationId, 'req-abc123');
    assert.strictEqual(row.TargetId, 'd9');
    assert.strictEqual(row.ProjectId, 'p1');
    assert.deepStrictEqual(row.Detail, { reason: 'not permitted' });
    // Masking is the DCR's job, not this module's — the row leaves here whole.
    assert.strictEqual(row.SourceIp, '142.34.7.9');
    // `project:*` roles belong to the other dimension and must not land in ActorRoles.
    assert.ok(row.ActorRoles.includes('sysadmin'));
    assert.ok(!row.ActorRoles.includes('project:abc'));
  });

  await t.test('anonymous analytics rows carry no durable identity', async () => {
    audit.analyticsEvent(fakeReq(), { eventName: 'search', searchTerm: 'pipeline', resultCount: 12 });
    await audit.flush();

    const row = sent[0].rows[0];
    assert.strictEqual(sent[0].stream, audit.EVENTS_STREAM);
    assert.strictEqual(row.EventName, 'search');
    assert.strictEqual(row.ResultCount, 12);
    assert.ok(row.AnonId && row.AnonId.length === 32);
    // Never, for anyone: an IP here would survive the salt rotation that makes this table safe.
    assert.strictEqual(row.SourceIp, undefined);
    // Same caller, same day, same hash — otherwise distinct-user counts are meaningless.
    const first = row.AnonId;
    sent = [];
    audit.analyticsEvent(fakeReq(), { eventName: 'search' });
    await audit.flush();
    assert.strictEqual(sent[0].rows[0].AnonId, first);
    // A different caller must not collide.
    sent = [];
    audit.analyticsEvent(fakeReq({ headers: { 'user-agent': 'curl/8', 'x-forwarded-for': '8.8.8.8' } }),
      { eventName: 'search' });
    await audit.flush();
    assert.notStrictEqual(sent[0].rows[0].AnonId, first);
  });

  await t.test('the availability probe is not counted as usage', async () => {
    // The web test in azure/modules/availability.bicep searches every 5 minutes from 5 locations.
    // Counted, that is 1,440 synthetic searches a day sitting in the usage table as real traffic.
    audit.analyticsEvent(
      fakeReq({ headers: { 'user-agent': 'curl/8', 'x-synthetic-probe': 'availability' } }),
      { eventName: 'search', searchTerm: 'assessment', resultCount: 1 });
    await audit.flush();
    assert.strictEqual(sent.length, 0, 'a probe must enqueue nothing at all');

    // The audit trail is deliberately NOT suppressed — a spoofable header must never be able to
    // erase an access record.
    audit.auditEvent(
      fakeReq({ headers: { 'x-synthetic-probe': 'availability' } }),
      { action: 'document.read', targetType: 'document', targetId: 'd1' });
    await audit.flush();
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].stream, 'Custom-DemiAudit_CL');
  });

  await t.test('anonymous callers stay anonymous, signed-in callers are traceable', async () => {
    // Public traffic must not be re-identifiable after the salt rotates; staff activity must be
    // attributable.
    audit.analyticsEvent({ headers: { 'user-agent': 'Mozilla/5.0' }, socket: {} }, { eventName: 'search' });
    await audit.flush();
    const anon = sent[0].rows[0];
    assert.strictEqual(anon.ActorId, '', 'a public caller carries no identity');
    assert.strictEqual(anon.ActorType, 'anonymous');
    assert.ok(anon.AnonId, 'but is still countable');

    sent = [];
    audit.analyticsEvent(fakeReq(), { eventName: 'search' });
    await audit.flush();
    const known = sent[0].rows[0];
    assert.strictEqual(known.ActorId, 'kc-sub-1', 'a signed-in caller is traceable to Keycloak');
    assert.strictEqual(known.ActorName, 'someone@idir');
    assert.strictEqual(known.ActorType, 'user');
  });

  await t.test('a shared credential is never recorded as a person', async () => {
    // ADMIN_API_KEY carries no sub and no keyId; a Keycloak human carries `azp`. Neither may be
    // filed under the other's type.
    audit.auditEvent({ headers: {}, socket: {}, user: { preferred_username: 'internal-service', realm_access: { roles: ['sysadmin'] } } },
      { action: 'project.delete', targetId: 'p1' });
    await audit.flush();
    assert.strictEqual(sent[0].rows[0].ActorType, 'break-glass');

    sent = [];
    audit.auditEvent({ headers: {}, socket: {}, user: { keyId: 'demi_test_abc', preferred_username: 'track-sync', realm_access: { roles: ['staff'] } } },
      { action: 'project.create', targetId: 'p2' });
    await audit.flush();
    assert.strictEqual(sent[0].rows[0].ActorType, 'api-key');
    assert.strictEqual(sent[0].rows[0].ActorId, 'demi_test_abc');

    // A Keycloak service account carries a `sub` too, so checking `sub` first would record a
    // shared client secret as a person. Track and ENGAGE-style callers use this path.
    sent = [];
    audit.auditEvent({ headers: {}, socket: {}, user: { sub: 'kc-sa-9', preferred_username: 'service-account-track-sync', azp: 'track-sync', client_id: 'track-sync', realm_access: { roles: ['staff'] } } },
      { action: 'project.update', targetId: 'p3' });
    await audit.flush();
    assert.strictEqual(sent[0].rows[0].ActorType, 'service', 'a service account is not a person');

    // ...and the same via the older clientId claim, for tokens without the username mapper.
    sent = [];
    audit.auditEvent({ headers: {}, socket: {}, user: { sub: 'kc-sa-10', clientId: 'engage-api', realm_access: { roles: ['staff'] } } },
      { action: 'project.update', targetId: 'p4' });
    await audit.flush();
    assert.strictEqual(sent[0].rows[0].ActorType, 'service');

    // A person can pick their own username; one shaped like a service account is still a person.
    sent = [];
    audit.auditEvent({ headers: {}, socket: {}, user: { sub: 'kc-human-2', preferred_username: 'service-account-track-sync', azp: 'eagle-admin-console', realm_access: { roles: ['staff'] } } },
      { action: 'project.update', targetId: 'p6' });
    await audit.flush();
    assert.strictEqual(sent[0].rows[0].ActorType, 'user');
    assert.strictEqual(sent[0].rows[0].ActorId, 'kc-human-2');

    // A real person named 'internal-service' keeps their identity rather than being laundered
    // into the shared-credential bucket.
    sent = [];
    audit.auditEvent({ headers: {}, socket: {}, user: { sub: 'kc-human-1', preferred_username: 'internal-service', realm_access: { roles: ['staff'] } } },
      { action: 'project.update', targetId: 'p5' });
    await audit.flush();
    assert.strictEqual(sent[0].rows[0].ActorType, 'user');
    assert.strictEqual(sent[0].rows[0].ActorId, 'kc-human-1');
  });

  await t.test('flushes early once the count ceiling is reached', async () => {
    for (let i = 0; i < config.auditMaxBatch; i++) {
      audit.auditEvent(fakeReq(), { action: 'project.update', targetId: `p${i}` });
    }
    // enqueue() fires the flush itself at the ceiling; give the microtask a turn.
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].rows.length, config.auditMaxBatch);
  });

  await t.test('splits on the byte ceiling, so no batch can exceed the ingestion limit', () => {
    const big = { Detail: 'x'.repeat(300000) };
    const parts = audit._batches([big, big, big, big], 100, 800000);
    assert.ok(parts.length > 1, 'four 300 KB rows cannot be one 800 KB batch');
    for (const part of parts) {
      assert.ok(Buffer.byteLength(JSON.stringify(part)) <= 800000);
    }
  });

  await t.test('the drop path does not leak past the DCR mask', async () => {
    // The one path around the audit-logs.bicep mask. It lands in the app workspace, which grants
    // read more widely, so what it says is a security property.
    const logged = [];
    t.mock.method(logger, 'error', (message) => { logged.push(message); });
    audit._setTransport(async () => { throw new Error('503 upstream'); });

    audit.auditEvent(fakeReq(), { action: 'document.delete', targetType: 'document', targetId: 'd1' });
    audit.analyticsEvent(fakeReq(), { eventName: 'search', searchTerm: 'something private' });
    await audit.flush();

    const dropped = logged.filter(m => m.includes('[Audit] dropped')).join('\n');
    assert.ok(dropped, 'a drop is still reported');
    assert.ok(!dropped.includes('142.34.7.9'), 'the raw IP the DCR would have masked never appears');
    assert.ok(!dropped.includes('something private'), 'caller-typed search text is not recoverable here');
    // What must survive: the audit record itself, or the fallback is pointless.
    assert.ok(dropped.includes('document.delete'), 'the audit action is still recoverable');
    assert.ok(dropped.includes('kc-sub-1'), 'the actor is still recoverable');
  });

  await t.test('a dropped centre access row logs its ids and username but no names or emails', async () => {
    const logged = [];
    t.mock.method(logger, 'error', (message) => { logged.push(message); });
    audit._setTransport(async () => { throw new Error('503 upstream'); });

    audit.auditEvent(fakeReq(), {
      action: 'centre.access-request.reject',
      targetType: 'accessRequest',
      targetId: 'pending:epic_track:b1',
      detail: {
        actorName: 'Pat Lee', actorEmail: 'pat.lee@example.test',
        targetName: 'Sam Staff', targetEmail: 'staff@example.test',
        userId: 'b1', username: 'b1guid@idir'
      }
    });
    await audit.flush();

    const line = logged.find(m => m.includes('[Audit] dropped'));
    const [row] = JSON.parse(line.slice(line.indexOf(':: ') + 3));
    assert.deepStrictEqual(row.Detail, { userId: 'b1', username: 'b1guid@idir' });
    assert.deepStrictEqual([row.ActorId, row.TargetId], ['kc-sub-1', 'pending:epic_track:b1']);
  });

  await t.test('a failing transport loses the rows to the error log, never to the caller', async () => {
    audit._setTransport(async () => { throw new Error('503 upstream'); });

    assert.doesNotThrow(() => {
      audit.auditEvent(fakeReq(), { action: 'project.delete', targetId: 'p1' });
    });
    // Three attempts, then give up — and still resolve.
    await audit.flush();
  });
});
