'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { dueNotices, digest } = require('../../src/centre/ssl-notices');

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

test('the digest puts the most urgent notice first and counts days left', () => {
  const notice = (host, fields, kind) => ({ certificate: cert({ id: `cert:${host}:443`, host, ...fields }), notice: kind });
  const notices = [
    notice('d.example', { expiresAt: '2026-12-20T08:00:00.000Z' }, 'expires_within_14'),
    notice('c.example', { expiresAt: '2026-12-08T13:00:00.000Z' }, 'expires_within_1'),
    notice('b.example', { expiresAt: '2027-06-01T00:00:00.000Z', checkError: 'ECONNREFUSED' }, 'check_failing'),
    notice('a.example', { expiresAt: '2026-12-01T00:00:00.000Z' }, 'expired')
  ];

  const { items } = digest(notices, [], NOW);

  assert.deepStrictEqual(items.map(({ host, headline }) => `${host} ${headline}`), [
    'a.example has expired',
    'b.example can\'t be checked',
    'c.example expires in 1 day',
    'd.example expires in 12 days'
  ]);
});
