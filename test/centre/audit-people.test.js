'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const { personDetail, failureDetail } = require('../../src/centre/audit-people');

test('an account with neither first nor last name has no name, not its username', () => {
  const detail = personDetail({ username: 'b2guid@idir', email: 'other@example.test' });

  assert.deepStrictEqual(detail, { email: 'other@example.test' });
});

test('a Keycloak 404 on a write is recorded as not-found', () => {
  assert.deepStrictEqual(failureDetail({ status: 404 }), { status: 404, reason: 'not-found' });
});
