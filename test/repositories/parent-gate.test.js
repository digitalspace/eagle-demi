'use strict';

/**
 * The notification half of the parent gate: which notifications a caller cannot read, and the SQL and
 * OData terms that hide documents under them while a credential grant still opens its own rows.
 */

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const gate = require('../../src/repositories/parent-gate');
const { resolveAccess, systemAccess } = require('../../src/helpers/access-sql');

const PUBLIC = ['staff', 'idir', 'public'];
const STAFF_ONLY = ['staff', 'sysadmin'];
const NOTIFICATIONS = [{ id: 'n-public', read: PUBLIC }, { id: 'n-private', read: STAFF_ONLY }];

/** Serve the parent scans from NOTIFICATIONS and count every query. */
function scans(t) {
  const seen = { queries: 0 };
  t.mock.method(cosmos, 'query', async (container) => {
    seen.queries++;
    return { items: container === 'notifications' ? NOTIFICATIONS.slice() : [], requestCharge: 1 };
  });
  return seen;
}

const docGrant = () => {
  const access = resolveAccess({ user: { realm_access: { roles: [] } } });
  access.credentials = [{ scope: { type: 'document', ids: ['d9'] }, levels: [2] }];
  return access;
};

test('hiddenNotificationIds', async (t) => {
  t.beforeEach(() => gate.forgetParents());
  t.afterEach(() => t.mock.restoreAll());

  await t.test('an anonymous caller loses the staff notification, not the public one', async () => {
    scans(t);
    assert.deepStrictEqual(await gate.hiddenNotificationIds(resolveAccess({})), ['n-private']);
  });

  await t.test('a staff caller loses nothing', async () => {
    scans(t);
    const staff = resolveAccess({ user: { realm_access: { roles: ['staff'] } } });
    assert.deepStrictEqual(await gate.hiddenNotificationIds(staff), []);
  });

  await t.test('system access loses nothing and reads no parent row', async () => {
    const seen = scans(t);
    assert.deepStrictEqual(await gate.hiddenNotificationIds(systemAccess()), []);
    assert.strictEqual(seen.queries, 0);
  });
});

test('the notification gate terms let a credential grant through', async (t) => {
  t.beforeEach(() => gate.forgetParents());
  t.afterEach(() => t.mock.restoreAll());

  await t.test('notificationCriteria holds the guard arms and the @gateCred arm', async () => {
    scans(t);
    const [criterion] = await gate.notificationCriteria(docGrant());

    assert.match(criterion.clause,
      /^\(NOT IS_DEFINED\(c\.projectId\) OR IS_NULL\(c\.projectId\) OR NOT ARRAY_CONTAINS\(@hiddenNotifications, c\.projectId\) OR \(\(c\.id IN \(@gateCredC0_0\)/);
    assert.deepStrictEqual(criterion.params.find(p => p.name === '@hiddenNotifications').value, ['n-private']);
    assert.strictEqual(criterion.params.find(p => p.name === '@gateCredC0_0').value, 'd9');
  });

  await t.test('notificationFilter ORs the grant on the document field', async () => {
    scans(t);
    assert.strictEqual(await gate.notificationFilter(docGrant(), 'documentId'),
      "(not search.in(projectId, 'n-private', ',') or (search.in(documentId, 'd9', ',') and " +
      "read/any(r: search.in(r, 'staff', ',')) and not read/any(r: search.in(r, 'idir,public', ','))))");
  });
});
