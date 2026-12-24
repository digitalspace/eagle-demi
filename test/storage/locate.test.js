'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

// Module first: once the logger loads, its exception handler turns a failed require into a pass.
const { locate, LOCATE_TIMEOUT_MS } = require('../../src/storage/locate');
const azureBlob = require('../../src/storage/azureBlob');
const config = require('../../src/config');
const { logger } = require('../../src/utils/logger');
const minio = require('../../src/storage/minio');

const KEY = 'p1/a.pdf';
const NRS_STAT = { size: 10, etag: 'nrs-etag' };
const AZURE_STAT = { size: 10, etag: 'azure-etag' };
const BOTH_STORES = {
  storageBackend: 'minio', azureStorageAccount: 'docsacct', azureStorageContainer: 'documents',
  storeSyncStateContainer: 'sync-state', minioKeyPrefix: '', minioAccess: 'id', minioSecret: 'value'
};

const has = stat => async () => stat;
const missing = has(null);
const fails = err => async () => { throw err; };
// The shapes the two SDKs give a stat: MinIO names a 403 and sets no status, Azure sets the status.
const nrsRefuses = () => Object.assign(new Error('Valid and authorized credentials required'),
  { name: 'S3Error', code: 'AccessDenied' });
const azureRefuses = () => Object.assign(new Error(''), { name: 'RestError', statusCode: 403 });
const unreachable = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

/** Both stores set up, NRS as the main one, each answering a stat with the given function. */
function stores(t, { nrs, azure, settings = {} }) {
  const wanted = { ...BOTH_STORES, ...settings };
  const before = Object.fromEntries(Object.keys(wanted).map(name => [name, config[name]]));
  Object.assign(config, wanted);
  t.after(() => Object.assign(config, before));
  const warnings = [];
  t.mock.method(logger, 'warn', message => { warnings.push(message); });
  return {
    nrs: t.mock.method(minio, 'statObject', nrs),
    azure: t.mock.method(azureBlob, 'statObject', azure),
    warnings
  };
}

const servedLine = reason => `[storage] served from the other store key=${KEY} reason=${reason}`;

test('a file on the main store is read there and the other store is not asked', async (t) => {
  const { azure, warnings } = stores(t, { nrs: has(NRS_STAT), azure: has(AZURE_STAT) });
  t.mock.method(minio, 'getDownloadUrl', async () => 'https://nrs/link');

  const { store, stat } = await locate(KEY);

  assert.strictEqual(stat, NRS_STAT);
  assert.strictEqual(await store.getDownloadUrl(KEY), 'https://nrs/link');
  assert.strictEqual(azure.mock.callCount(), 0);
  assert.deepStrictEqual(warnings, []);
});

test('a file missing on the main store is linked and read from the other', async (t) => {
  const { warnings } = stores(t, { nrs: missing, azure: has(AZURE_STAT) });
  t.mock.method(azureBlob, 'getDownloadUrl', async (key, { fileName }) => `https://azure/${key}?name=${fileName}`);
  t.mock.method(azureBlob, 'getObjectStream', async () => 'whole file');
  t.mock.method(azureBlob, 'getRangeStream', async (key, offset, length, { ifMatch }) =>
    `${offset}+${length} at ${ifMatch}`);

  const { store, stat } = await locate(KEY);

  assert.strictEqual(stat, AZURE_STAT);
  assert.strictEqual(await store.getDownloadUrl(KEY, { fileName: 'a.pdf' }), `https://azure/${KEY}?name=a.pdf`);
  assert.strictEqual(await store.getObjectStream(KEY), 'whole file');
  assert.strictEqual(await store.getObjectStream(KEY, { offset: 0, length: 5, ifMatch: stat.etag }), '0+5 at azure-etag');
  assert.deepStrictEqual(warnings, [servedLine('missing')]);
});

test('a main store that refuses the secret is passed over', async (t) => {
  const { warnings } = stores(t, { nrs: fails(nrsRefuses()), azure: has(AZURE_STAT) });

  assert.strictEqual((await locate(KEY)).stat, AZURE_STAT);
  assert.deepStrictEqual(warnings, [servedLine('refused')]);
});

test('a main store that never answers is passed over at the time limit', async (t) => {
  const { warnings } = stores(t, { nrs: () => new Promise(() => {}), azure: has(AZURE_STAT) });
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const found = locate(KEY);
  t.mock.timers.tick(LOCATE_TIMEOUT_MS);

  assert.strictEqual((await found).stat, AZURE_STAT);
  assert.deepStrictEqual(warnings, [servedLine('outage')]);
});

test('with Azure as the main store, NRS is the other one', async (t) => {
  // The facade picks its backend at load, so both modules load again under the setting.
  const paths = ['../../src/storage', '../../src/storage/locate'].map(path => require.resolve(path));
  const cached = paths.map(path => require.cache[path]);
  t.after(() => paths.forEach((path, i) => { require.cache[path] = cached[i]; }));
  const { warnings } = stores(t, {
    nrs: has(NRS_STAT), azure: fails(azureRefuses()), settings: { storageBackend: 'azure' }
  });
  paths.forEach((path) => { delete require.cache[path]; });

  const { stat } = await require('../../src/storage/locate').locate(KEY);

  assert.strictEqual(stat, NRS_STAT);
  assert.deepStrictEqual(warnings, [servedLine('refused')]);
});

test('a file on neither store is missing', async (t) => {
  const { warnings } = stores(t, { nrs: missing, azure: missing });

  assert.strictEqual((await locate(KEY)).stat, null);
  assert.deepStrictEqual(warnings, []);
});

test('when both stores fail, the main error comes back', async (t) => {
  const refused = nrsRefuses();
  stores(t, { nrs: fails(refused), azure: fails(unreachable()) });

  await assert.rejects(locate(KEY), err => err === refused);
});

test('a file the main store lacks is not called missing while the other store is down', async (t) => {
  const down = unreachable();
  stores(t, { nrs: missing, azure: fails(down) });

  await assert.rejects(locate(KEY), err => err === down);
});

test('with one store set up, only the main store is asked', async (t) => {
  for (const [name, settings] of [
    ['no documents account', { azureStorageAccount: '' }],
    ['no NRS secret', { minioSecret: undefined }]
  ]) {
    await t.test(name, async (st) => {
      const { azure } = stores(st, { nrs: missing, azure: has(AZURE_STAT), settings });

      assert.strictEqual((await locate(KEY)).stat, null);
      assert.strictEqual(azure.mock.callCount(), 0);
    });
  }
});
