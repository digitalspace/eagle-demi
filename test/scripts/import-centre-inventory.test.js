'use strict';

process.env.NODE_ENV = 'test';
// Naive source timestamps must still read as UTC away from UTC.
process.env.TZ = 'America/Vancouver';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cosmos = require('../../src/db/cosmos-nosql');
const inventory = require('../../src/repositories/service-inventory');
const { run, noticeId } = require('../../src/scripts/import-centre-inventory');

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'centre-inventory');

/** In-memory serviceInventory under the real repository: rows by partition and id, 409 on a second create. */
function fakeCosmos(t) {
  const rows = new Map();
  const creates = [];
  const key = (id, kind) => `${kind}|${id}`;
  t.mock.method(cosmos, 'create', async (container, item) => {
    creates.push(item.id);
    if (rows.has(key(item.id, item.kind))) throw Object.assign(new Error('cosmos 409'), { code: 409 });
    rows.set(key(item.id, item.kind), { ...item });
    return { ...item };
  });
  t.mock.method(cosmos, 'readItem', async (container, id, kind) => rows.get(key(id, kind)) || null);
  t.mock.method(cosmos, 'remove', async (container, id, kind) => rows.delete(key(id, kind)));
  t.mock.method(cosmos, 'query', async (container, spec, { partitionKey }) =>
    ({ items: [...rows.values()].filter(row => row.kind === partitionKey) }));
  return { rows, creates, get: (kind, id) => rows.get(key(id, kind)) };
}

async function importRun(argv) {
  const out = [];
  const code = await run(argv, { write: line => out.push(line) });
  return { code, out };
}

const EXPECTED = [
  'application_urls source=9 written=4 skipped=5',
  'application_urls skipped reason=bad-url count=1',
  'application_urls skipped reason=column-count count=1',
  'application_urls skipped reason=no-app-or-environment count=2',
  'application_urls skipped reason=duplicate-active count=1',
  'ssl_certificates source=7 written=3 skipped=4',
  'ssl_certificates skipped reason=bad-origin count=1',
  'ssl_certificates skipped reason=bad-timestamp count=1',
  'ssl_certificates skipped reason=no-url count=2',
  'ssl_notifications source=9 written=3 skipped=6',
  'ssl_notifications skipped reason=no-certificate count=2',
  'ssl_notifications skipped reason=unknown-notice count=1',
  'ssl_notifications skipped reason=bad-occurrence count=1',
  'ssl_notifications skipped reason=no-recipient count=1',
  'ssl_notifications skipped reason=duplicate count=1'
];

const dataRows = table => fs.readFileSync(path.join(FIXTURES, `${table}.csv`), 'utf8')
  .split('\n').filter(line => /^\d+,/.test(line)).length;

test('apply accounts for every source row as written or skipped with a reason', async (t) => {
  const store = fakeCosmos(t);
  const { code, out } = await importRun(['--dir', FIXTURES, '--apply']);
  assert.equal(code, 0);
  assert.deepEqual(out, ['mode=apply', ...EXPECTED]);
  for (const table of ['application_urls', 'ssl_certificates', 'ssl_notifications']) {
    const [, source, written, skipped] = out.find(line => line.startsWith(`${table} source=`)).match(/source=(\d+) written=(\d+) skipped=(\d+)/).map(Number);
    const reasons = out.filter(line => line.startsWith(`${table} skipped reason=`)).reduce((sum, line) => sum + Number(line.split('count=')[1]), 0);
    assert.equal(source, dataRows(table), table);
    assert.equal(written + skipped, source, table);
    assert.equal(reasons, skipped, table);
  }
  const kinds = [...store.rows.values()].map(row => row.kind);
  assert.deepEqual(['url', 'cert', 'notice', 'slot'].map(kind => kinds.filter(k => k === kind).length), [4, 3, 3, 3]);
});

test('an app and environment slot claimed after the plan was made counts the URL as a duplicate', async (t) => {
  const store = fakeCosmos(t);
  // A create still in flight: its slot is claimed, its URL row not yet written.
  await inventory.createUrl({ id: 'url:in-flight', appName: 'track', environment: 'TEST', url: 'https://other.example.gov.bc.ca/' });
  store.rows.delete('url|url:in-flight');

  const { out } = await importRun(['--dir', FIXTURES, '--apply']);

  assert.equal(store.get('url', 'url:1'), undefined);
  assert.ok(out.includes('application_urls source=9 written=3 skipped=6'));
  assert.ok(out.includes('application_urls skipped reason=duplicate-active count=2'));
});

test('apply writes the imported rows in the inventory shape', async (t) => {
  const store = fakeCosmos(t);
  await importRun(['--dir', FIXTURES, '--apply']);

  const cert = store.get('cert', 'cert:track.example.gov.bc.ca:443');
  assert.equal(cert.expiresAt, '2026-03-01T00:00:00.000Z');
  assert.equal(cert.lastChecked, '2026-01-30T13:00:00.500Z');
  assert.equal(cert.issuer, 'CN=Example CA, O=Example');
  assert.equal(cert.renewalComments, 'Asked the "desk" team,\nsecond line');
  assert.equal(cert.renewalStatus, 'ORDERED');
  assert.equal(store.get('cert', 'cert:track.example.gov.bc.ca:8443').failingSince, '2026-01-10T08:00:00.000Z');

  assert.deepEqual(
    ['url:1', 'url:3', 'url:4', 'url:5'].map(id => {
      const { appName, environment, url, isActive, certificateId, createdAt, createdBy } = store.get('url', id);
      return { id, appName, environment, url, isActive, certificateId, createdAt, createdBy };
    }),
    [
      { id: 'url:1', appName: 'track', environment: 'TEST', url: 'https://track.example.gov.bc.ca/', isActive: true,
        certificateId: 'cert:track.example.gov.bc.ca:443', createdAt: '2025-01-02T03:04:05.123Z', createdBy: 'abc@idir' },
      { id: 'url:3', appName: 'track', environment: 'PROD', url: 'https://track.example.gov.bc.ca:8443/a,b', isActive: true,
        certificateId: 'cert:track.example.gov.bc.ca:8443', createdAt: '2025-01-03T00:00:00.000Z', createdBy: null },
      { id: 'url:4', appName: 'submit', environment: 'DEV', url: 'http://submit.example.gov.bc.ca/', isActive: true,
        certificateId: null, createdAt: '2025-01-04T00:00:00.000Z', createdBy: null },
      { id: 'url:5', appName: 'submit', environment: 'TEST', url: 'https://old-submit.example.gov.bc.ca/', isActive: false,
        certificateId: 'cert:old-submit.example.gov.bc.ca:443', createdAt: '2024-06-01T00:00:00.000Z', createdBy: null }
    ]);

  const id = noticeId('cert:track.example.gov.bc.ca:443', 'expires_within_30', '2026-03-01', ' Ops@Example.gov.bc.ca ');
  const { recipientHash, ...notice } = store.get('notice', id);
  assert.deepEqual(notice, {
    id, kind: 'notice', certificateId: 'cert:track.example.gov.bc.ca:443', notice: 'expires_within_30', occurrence: '2026-03-01',
    messageId: 'msg-1', sentAt: '2026-01-30T13:00:01.000Z'
  });
  assert.match(recipientHash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify([...store.rows.values()]).includes('ops@'), 'no recipient address is stored');
});

test('a second apply writes nothing and reports every written row as existing', async (t) => {
  const store = fakeCosmos(t);
  await importRun(['--dir', FIXTURES, '--apply']);
  const before = new Map(store.rows);
  store.creates.length = 0;

  const { out } = await importRun(['--dir', FIXTURES, '--apply']);

  assert.deepEqual(store.creates, []);
  assert.deepEqual(store.rows, before);
  assert.ok(out.includes('application_urls source=9 written=0 skipped=9'));
  assert.ok(out.includes('application_urls skipped reason=exists count=4'));
  assert.ok(out.includes('ssl_certificates skipped reason=exists count=3'));
  assert.ok(out.includes('ssl_notifications skipped reason=exists count=3'));
});

test('a dry run writes nothing and counts what an apply would write', async (t) => {
  const store = fakeCosmos(t);
  const { out } = await importRun(['--dir', FIXTURES]);
  assert.deepEqual(out, ['mode=dry-run', ...EXPECTED]);
  assert.deepEqual(store.creates, []);
});

test('a table without a needed column stops the run before any write', async (t) => {
  const store = fakeCosmos(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'centre-inventory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of fs.readdirSync(FIXTURES)) fs.copyFileSync(path.join(FIXTURES, file), path.join(dir, file));
  const notices = path.join(dir, 'ssl_notifications.csv');
  fs.writeFileSync(notices, fs.readFileSync(notices, 'utf8').replace('occurrence,', 'occurrence_at,'));

  await assert.rejects(importRun(['--dir', dir, '--apply']), /ssl_notifications\.csv has no occurrence column/);
  assert.deepEqual(store.creates, []);
});
