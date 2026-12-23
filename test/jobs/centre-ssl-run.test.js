'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const inventory = require('../../src/repositories/service-inventory');
const { logger } = require('../../src/utils/logger');
const { useEnv } = require('../helpers/sync-out-eagle');
const { fakeStore } = require('../helpers/service-inventory-store');
const { run } = require('../../src/jobs/centre-ssl-run');

const NOW = new Date('2026-12-07T13:00:00.000Z');
const EXPIRED = { expiresAt: '2026-12-01T00:00:00.000Z', issuer: 'R3', subject: 'x', serialNumber: '1A', fingerprintSha256: 'ab', error: 'Not trusted: certificate has expired' };

async function setup(t, urls = ['https://track.example.ca/']) {
  useEnv(t, { CENTRE_SSL_RECIPIENTS: 'Ops@Example.ca', DEMI_CENTRE_WEB_URL: 'https://centre.example.ca' });
  const lines = [];
  t.mock.method(logger, 'info', line => lines.push(line));
  t.mock.method(logger, 'warn', () => {});
  t.mock.method(logger, 'error', () => {});
  const { rows, failNextCreate } = fakeStore(t);
  for (const [i, url] of urls.entries()) await inventory.createUrl({ appName: `app${i}`, environment: 'TEST', url });
  const reads = [];
  const mails = [];
  const deps = (outcome = 'sent', readCert = async (host) => { reads.push(host); return EXPIRED; }) => ({
    readCert,
    now: () => NOW,
    send: async (templateId, to, data) => { mails.push({ templateId, to, data }); return outcome; }
  });
  const notices = () => [...rows.values()].filter(row => row.kind === 'notice');
  return { rows, lines, reads, mails, deps, notices, failNextCreate };
}

test('a run holding no lease checks nothing and logs lease=skipped', async (t) => {
  const { rows, lines, reads, deps } = await setup(t);
  rows.set('lease|ssl-run', { id: 'ssl-run', kind: 'lease', holder: 'other', expiresAt: '2026-12-07T13:10:00.000Z', _etag: 'x' });

  const summary = await run({}, deps());

  assert.deepStrictEqual(reads, []);
  assert.strictEqual(summary.lease, 'skipped');
  assert.deepStrictEqual(lines, ['[demi-api] centre ssl run checked=0 failed=0 due=0 sent=0 mailFailed=0 lease=skipped']);
});

test('a lease left past its expiry by a crashed run is taken over', async (t) => {
  const { rows, reads, deps } = await setup(t);
  rows.set('lease|ssl-run', { id: 'ssl-run', kind: 'lease', holder: 'crashed', expiresAt: '2026-12-07T12:59:59.000Z', _etag: 'x' });

  const summary = await run({}, deps());

  assert.deepStrictEqual(reads, ['track.example.ca']);
  assert.strictEqual(summary.lease, 'taken');
});

test('a mail notify did not accept logs no notice, so the next run sends it', async (t) => {
  const { lines, mails, deps, notices } = await setup(t);

  await run({}, deps('failed'));
  assert.deepStrictEqual(notices(), []);
  assert.strictEqual(lines.at(-1), '[demi-api] centre ssl run checked=1 failed=1 due=1 sent=0 mailFailed=1 lease=taken');

  await run({}, deps('sent'));
  assert.strictEqual(mails.length, 2);
  assert.deepStrictEqual(notices().map(({ notice, occurrence, certificateId }) => ({ notice, occurrence, certificateId })),
    [{ notice: 'expired', occurrence: '2026-12-01', certificateId: 'cert:track.example.ca:443' }]);
});

test('a sent notice is not sent again for the same occurrence', async (t) => {
  const { lines, mails, deps } = await setup(t);

  await run({}, deps());
  await run({}, deps());

  assert.strictEqual(mails.length, 1);
  assert.deepStrictEqual(mails[0].data.items.map(({ host, headline, apps }) => ({ host, headline, apps })),
    [{ host: 'track.example.ca', headline: 'has expired', apps: ['app0 TEST'] }]);
  assert.strictEqual(lines.at(-1), '[demi-api] centre ssl run checked=1 failed=1 due=1 sent=0 mailFailed=0 lease=taken');
});

test('a platform-managed host gets no notice', async (t) => {
  const { mails, deps } = await setup(t, ['https://app.apps.gold.devops.gov.bc.ca/']);

  const summary = await run({}, deps());

  assert.strictEqual(summary.checked, 1);
  assert.strictEqual(summary.due, 0);
  assert.deepStrictEqual(mails, []);
});

test('a host whose check throws does not stop the others', async (t) => {
  const { rows, deps } = await setup(t, ['https://down.example.ca/', 'https://track.example.ca/']);
  const readCert = async (host) => {
    if (host === 'down.example.ca') throw new Error('socket hang up');
    return EXPIRED;
  };

  const summary = await run({}, deps('sent', readCert));

  assert.strictEqual(summary.failed, 2);
  assert.strictEqual(rows.get('cert|cert:track.example.ca:443').lastChecked, NOW.toISOString());
  assert.strictEqual(rows.has('lease|ssl-run'), false);
});

test('a notice that fails to log is the only one sent again', async (t) => {
  const { mails, deps, failNextCreate } = await setup(t, ['https://a.example.ca/', 'https://b.example.ca/', 'https://c.example.ca/']);
  failNextCreate('notice');

  await run({}, deps());
  await run({}, deps());

  assert.strictEqual(mails.length, 2);
  assert.strictEqual(mails[1].data.items.length, 1);
});

test('a failed lease release does not hide the error that ended the run', async (t) => {
  const { deps } = await setup(t);
  t.mock.method(inventory, 'listCertificatesInUse', async () => { throw new Error('query failed'); });
  t.mock.method(inventory, 'releaseLease', async () => { throw new Error('release failed'); });

  await assert.rejects(run({}, deps()), /query failed/);
});
