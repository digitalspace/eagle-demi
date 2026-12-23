'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { CERT_STATUS, certificateStatus, isPlatformManaged, recordCheck } = require('../../src/centre/cert-status');

const NOW = new Date('2027-01-01T00:00:00.000Z');
const daysFromNow = days => new Date(NOW.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
const CHECKED = '2026-12-31T00:00:00.000Z';

for (const [name, row, expected] of [
  ['never checked', { lastChecked: null, expiresAt: daysFromNow(90) }, CERT_STATUS.UNKNOWN],
  // An expired certificate also fails validation; the date wins over the trust error.
  ['expired and untrusted', { lastChecked: CHECKED, expiresAt: daysFromNow(-1), checkError: 'Not trusted: certificate has expired' }, CERT_STATUS.EXPIRED],
  ['untrusted, not expired', { lastChecked: CHECKED, expiresAt: daysFromNow(90), checkError: 'Not trusted: self-signed certificate' }, CERT_STATUS.ERROR],
  ['checked but never read', { lastChecked: CHECKED, expiresAt: null, checkError: 'Connection refused' }, CERT_STATUS.ERROR],
  ['30 days left', { lastChecked: CHECKED, expiresAt: daysFromNow(30), checkError: null }, CERT_STATUS.EXPIRING_SOON],
  ['31 days left', { lastChecked: CHECKED, expiresAt: daysFromNow(31), checkError: null }, CERT_STATUS.VALID]
]) {
  test(`status: ${name} is ${expected}`, () => {
    assert.strictEqual(certificateStatus(row, NOW), expected);
  });
}

test('platform-managed: the domain and hosts under it, not look-alikes', () => {
  assert.strictEqual(isPlatformManaged('app.apps.silver.devops.gov.bc.ca'), true);
  assert.strictEqual(isPlatformManaged('devops.gov.bc.ca'), true);
  assert.strictEqual(isPlatformManaged('notdevops.gov.bc.ca'), false);
});

const READ = {
  expiresAt: '2027-06-01T00:00:00.000Z', issuer: 'R3', subject: 'app.gov.bc.ca',
  serialNumber: 'ABC', fingerprintSha256: 'ff', error: null
};
const FAILED = {
  expiresAt: null, issuer: null, subject: null, serialNumber: null, fingerprintSha256: null,
  error: 'Connection refused'
};
const STORED = { id: 'cert:app.gov.bc.ca:443', host: 'app.gov.bc.ca', renewalStatus: 'NONE', ...recordCheck({}, READ, new Date(CHECKED)) };

test('a failed connection keeps the last certificate details', () => {
  const row = recordCheck(STORED, FAILED, NOW);
  assert.strictEqual(row.expiresAt, READ.expiresAt);
  assert.strictEqual(row.issuer, 'R3');
  assert.strictEqual(row.checkError, 'Connection refused');
  assert.strictEqual(row.lastChecked, NOW.toISOString());
  assert.strictEqual(row.renewalStatus, 'NONE');
});

test('failingSince is the first failure and stays while the check keeps failing', () => {
  const first = recordCheck(STORED, FAILED, new Date('2027-01-01T00:00:00.000Z'));
  const second = recordCheck(first, FAILED, new Date('2027-01-02T00:00:00.000Z'));
  assert.strictEqual(first.failingSince, '2027-01-01T00:00:00.000Z');
  assert.strictEqual(second.failingSince, '2027-01-01T00:00:00.000Z');
});

test('a good check clears the error and failingSince', () => {
  const failing = recordCheck(STORED, FAILED, NOW);
  const row = recordCheck(failing, READ, new Date('2027-01-02T00:00:00.000Z'));
  assert.strictEqual(row.checkError, null);
  assert.strictEqual(row.failingSince, null);
});
