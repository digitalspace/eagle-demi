'use strict';

// The agreed service-account grants, pinned. The realm is not reachable from here; what is checked is
// that the declaration, the doc and the runtime error agree, and that manage is not widened quietly.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { SERVICE_ACCOUNT_ROLES, REALM_MANAGEMENT_CLIENT, missingGrant } = require('../../src/centre/keycloak-grants');

const DOC = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'centre-keycloak-clients.md'), 'utf8');

test('each client declares exactly the roles it is agreed to hold', () => {
  assert.deepStrictEqual(SERVICE_ACCOUNT_ROLES.read, ['view-users']);
  // Realm-wide by decision: a change here is a decision to retake, not a refactor.
  assert.deepStrictEqual(SERVICE_ACCOUNT_ROLES.manage, ['manage-users']);
  // The submit token is for EPIC.submit's API; adminCall refuses to use it at all.
  assert.deepStrictEqual(SERVICE_ACCOUNT_ROLES.submit, []);
  assert.strictEqual(REALM_MANAGEMENT_CLIENT, 'realm-management');
});

test('the declaration cannot be widened by mutating it', () => {
  // A frozen set, so a caller cannot push a role on and have the error message report it as agreed.
  assert.throws(() => SERVICE_ACCOUNT_ROLES.manage.push('manage-realm'), TypeError);
  assert.throws(() => { SERVICE_ACCOUNT_ROLES.manage = ['manage-realm']; }, TypeError);
  assert.deepStrictEqual(SERVICE_ACCOUNT_ROLES.manage, ['manage-users']);
});

test('the documented grant is the declared grant', () => {
  // An operator reads the doc and the code reads the constant; this keeps them one fact.
  for (const [kind, roles] of Object.entries(SERVICE_ACCOUNT_ROLES)) {
    for (const role of roles) {
      assert.ok(
        DOC.includes(`${REALM_MANAGEMENT_CLIENT}:${role}`),
        `docs/centre-keycloak-clients.md must name ${REALM_MANAGEMENT_CLIENT}:${role} for the ${kind} client`
      );
    }
  }
  // And the doc must not claim a role the code does not declare.
  const documented = [...DOC.matchAll(/realm-management:([a-z-]+)/g)].map(([, role]) => role);
  const declared = Object.values(SERVICE_ACCOUNT_ROLES).flat();
  for (const role of new Set(documented)) {
    assert.ok(declared.includes(role), `the doc names ${role} but no client declares it`);
  }
});

test('a refused Admin API call names the grant and points at the doc', () => {
  const err = missingGrant('manage');
  assert.match(err.message, /realm-management:manage-users/);
  assert.match(err.message, /docs\/centre-keycloak-clients\.md/);
  // Nothing about the credential itself, ever: this message reaches the app log.
  assert.ok(!/secret/i.test(err.message), 'the message must not mention the client secret');
});
