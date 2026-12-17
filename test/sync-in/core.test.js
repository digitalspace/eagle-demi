'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { inspect } = require('node:util');
const { spawnSync } = require('node:child_process');

const table = require('../../src/data/core-mine-projects.json');
const mines = require('../../src/repositories/mines');
const projectLinks = require('../../src/repositories/project-links');
const core = require('../../src/sync-in/core');
const { logger } = require('../../src/utils/logger');
const { useEnv } = require('../helpers/sync-out-eagle');

const FAKE_SECRET = 'fake-core-secret-for-tests';
const SYNCED_AT = '2026-12-17T10:45:00.000Z';
const BRUCEJACK = { mineNo: '0100270', eagleId: '588511caaaecd9001b825bcb' };

const record = (mineNo) => ({ mine_no: mineNo, mine_name: `Mine ${mineNo}`, latitude: null, longitude: null, permits: [] });
const everyMine = () => table.map(({ mineNo }) => record(mineNo));
const answer = (records, fields) => Response.json({ records, total: records.length, ...fields });
const status = (code) => new Response('a body no message may repeat', { status: code });

/** CORE gives `answers` in order and Keycloak a new token per call. Returns the calls and the log lines. */
function wire(t, { answers = [], token = null, secret = FAKE_SECRET } = {}) {
  useEnv(t, { CORE_CLIENT_SECRET: secret });
  const seen = { tokens: 0, requests: [], logs: [] };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).includes('/openid-connect/token')) {
      seen.tokens++;
      return token || Response.json({ access_token: `token-${seen.tokens}`, expires_in: 300 });
    }
    seen.requests.push({ params: new URL(url).searchParams, headers: init.headers });
    return answers[seen.requests.length - 1];
  });
  t.mock.method(projectLinks, 'eagleIdMap', async () => new Map([[BRUCEJACK.eagleId, 'p1']]));
  for (const level of ['info', 'warn', 'error']) {
    t.mock.method(logger, level, (...args) => { seen.logs.push(inspect(args)); });
  }
  return seen;
}

const collect = () => core.collect({ syncedAt: SYNCED_AT });
const bearers = (seen) => seen.requests.map(({ headers }) => headers.Authorization);

test('one request asks for every mine in the table and filters on nothing else', async (t) => {
  const seen = wire(t, { answers: [answer(everyMine())] });

  await collect();

  assert.strictEqual(seen.requests.length, 1);
  const [{ params, headers }] = seen.requests;
  assert.deepStrictEqual(params.getAll('mine_no'), table.map(({ mineNo }) => mineNo));
  assert.strictEqual(params.get('per_page'), '100');
  assert.deepStrictEqual([...new Set(params.keys())], ['mine_no', 'per_page']);
  assert.strictEqual(headers['User-Agent'], 'eagle-demi-sync/1.0');
});

test('rows link through the table, and a mine CORE no longer returns is logged by number', async (t) => {
  const [gone, ...rest] = everyMine();
  const seen = wire(t, { answers: [answer(rest)] });

  const { rows, counts } = await collect();

  assert.deepStrictEqual(rows.map(row => [row.id, row.syncedAt]), [[`core-${BRUCEJACK.mineNo}:p1`, SYNCED_AT]]);
  assert.strictEqual(counts.missing, 1);
  assert.ok(seen.logs.some(line => line.includes(gone.mine_no)), 'the missing mine number is in a log line');
});

test('a 401 gets one more try with a new token', async (t) => {
  const seen = wire(t, { answers: [status(401), answer(everyMine())] });

  const { rows } = await collect();

  assert.deepStrictEqual(bearers(seen), ['Bearer token-1', 'Bearer token-2']);
  assert.strictEqual(rows.length, 1);
});

test('a second 401 fails the run', async (t) => {
  const seen = wire(t, { answers: [status(401), status(401)] });

  await assert.rejects(collect(), /HTTP 401/);

  assert.strictEqual(seen.requests.length, 2);
});

test('a 403 fails at once, with no second try', async (t) => {
  const seen = wire(t, { answers: [status(403)] });

  await assert.rejects(collect(), /HTTP 403/);

  assert.deepStrictEqual([seen.requests.length, seen.tokens], [1, 1]);
});

for (const [name, response, message] of [
  ['no records list', () => Response.json({ total: 0 }), /no records list/],
  ['fewer records than its total', () => answer(everyMine(), { total: table.length + 1 }), /not the total/],
  ['a record without mine_no', () => answer([...everyMine(), { permits: [] }]), /1 records have no mine_no/],
  ['a record without permits', () => answer([{ ...record(BRUCEJACK.mineNo), permits: null }]), /1 records have no mine_no or no permits/],
  ['a mine that was not asked for', () => answer([...everyMine(), record('9999999')]), /1 records are for mines that were not asked for/]
]) {
  test(`an answer with ${name} fails the run`, async (t) => {
    wire(t, { answers: [response()] });
    await assert.rejects(collect(), message);
  });
}

test('without a secret nothing is called', async (t) => {
  const seen = wire(t, { secret: '' });

  await assert.rejects(collect(), /CORE_CLIENT_SECRET is not set/);

  assert.deepStrictEqual([seen.tokens, seen.requests.length], [0, 0]);
});

for (const [name, setup] of [
  ['a refused token', () => ({ token: status(401) })],
  ['a token the Mineshare API refuses twice', () => ({ answers: [status(401), status(401)] })]
]) {
  test(`${name} leaves the secret, the token and the response body out of the error and the logs`, async (t) => {
    const seen = wire(t, setup());

    const err = await collect().then(() => assert.fail('the run must fail'), e => e);

    const output = [inspect(err), ...seen.logs].join('\n');
    assert.match(output, /HTTP 401/);
    assert.doesNotMatch(output, /fake-core-secret|token-\d|no message may repeat/);
  });
}

test('write answers how many rows were stored, not how many it was given', async (t) => {
  t.mock.method(mines, 'upsert', async (row) => (row.id === 'b' ? null : row));

  assert.strictEqual(await core.write([{ id: 'a' }, { id: 'b' }, { id: 'c' }]), 2);
});

// A child, because the report is written once when config and the logger first load.
test('the boot report names an unresolved CORE secret', () => {
  const env = { ...process.env, CORE_CLIENT_SECRET: '@Microsoft.KeyVault(SecretUri=https://x.vault.azure.net/secrets/y)' };
  delete env.ENVIRONMENT;
  const res = spawnSync(process.execPath, ['-e', "require('./src/config'); require('./src/utils/logger');"],
    { cwd: path.resolve(__dirname, '..', '..'), encoding: 'utf8', timeout: 60000, env });

  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(`${res.stdout}${res.stderr}`, /CORE_CLIENT_SECRET/);
});
