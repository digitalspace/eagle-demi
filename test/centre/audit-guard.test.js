'use strict';

// The centre slice does not boot without somewhere to put its audit rows. With the slice on and the
// DCR unset, the API serves grants, revokes and account disables normally and discards every row,
// and /centre/access-log answers an empty list — "no changes were made" rather than "there is no
// trail". Nothing alerts, because no row is ever attempted.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { assertAuditDelivery } = require('../../src/centre/audit-guard');

const ENDPOINT = 'https://dcr-test.canadacentral-1.ingest.monitor.azure.com';

const settings = fields => ({ centreEnabled: true, auditDcrEndpoint: ENDPOINT, auditDcrImmutableId: 'dcr-id', ...fields });

test('the slice refuses to start without an audit destination', () => {
  assert.throws(() => assertAuditDelivery(settings({ auditDcrEndpoint: '' })), /AUDIT_DCR_ENDPOINT/);
  assert.throws(() => assertAuditDelivery(settings({ auditDcrImmutableId: '' })), /AUDIT_DCR_IMMUTABLE_ID/);
  // The deploy this is written for: the app setting is present and comes through blank.
  assert.throws(
    () => assertAuditDelivery(settings({ auditDcrEndpoint: '', auditDcrImmutableId: '' })),
    /AUDIT_DCR_ENDPOINT and AUDIT_DCR_IMMUTABLE_ID/
  );
});

test('a configured destination starts', () => {
  assert.doesNotThrow(() => assertAuditDelivery(settings()));
});

test('the guard only speaks for the centre slice', () => {
  // Every other environment keeps the documented behaviour: empty is off, never an error.
  assert.doesNotThrow(() => assertAuditDelivery(settings({ centreEnabled: false, auditDcrEndpoint: '', auditDcrImmutableId: '' })));
});

test('the route table runs the guard before it mounts a centre route', () => {
  // In a module nobody calls, the guard is decoration. It has to run where the slice is switched on,
  // and before the routes go in, so a bad deploy refuses rather than serving writes it cannot record.
  const routes = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'http', 'routes.js'), 'utf8');
  const guard = routes.indexOf('assertAuditDelivery()');
  const mount = routes.indexOf("require('./routes-centre')");
  assert.ok(guard > -1, 'src/http/routes.js must call assertAuditDelivery()');
  assert.ok(mount > -1 && guard < mount, 'the guard must run before the centre routes are pushed');
});
