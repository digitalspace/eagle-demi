'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { dueNotices } = require('../../src/centre/ssl-notices');

const NOW = new Date('2026-12-07T13:00:00.000Z');
const OPTIONS = { noticeDays: [60, 30, 14, 7, 1], failingHours: 24, platformDomains: ['devops.gov.bc.ca'] };
const cert = fields => ({ id: 'cert:a.example:443', host: 'a.example', port: 443, ...fields });
const due = fields => dueNotices(cert(fields), NOW, OPTIONS).map(({ notice, occurrence }) => `${notice} ${occurrence}`);

// Occurrences are EPIC.centre's strings, so the notices it sent and the import loaded are not sent again.
test('due notices follow EPIC.centre', () => {
  assert.deepStrictEqual(due({ expiresAt: '2026-12-20T08:00:00.000Z' }), ['expires_within_14 2026-12-20']);
  assert.deepStrictEqual(due({ expiresAt: '2027-06-01T00:00:00.000Z' }), []);
  assert.deepStrictEqual(due({ expiresAt: '2026-12-07T12:59:59.000Z', failingSince: '2026-12-01T00:00:00.000Z' }),
    ['expired 2026-12-07'], 'an expired certificate gets no check_failing notice');
  assert.deepStrictEqual(due({ expiresAt: null, failingSince: '2026-12-06T13:00:00.250Z' }), []);
  assert.deepStrictEqual(due({ expiresAt: '2027-06-01T00:00:00.000Z', failingSince: '2026-12-06T12:59:59.250Z' }),
    ['check_failing 2026-12-06T12:59:59']);
});
