'use strict';

/**
 * A deploy can report success while it emptied a credential or left a Key Vault reference
 * unresolved; the post-deploy check fails the run on either and never prints a value.
 */

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'infra-postdeploy.sh');

// `STUB_SETTINGS` is the app settings as JSON; `STUB_UNRESOLVED` the configreferences rows that are
// not Resolved; `STUB_BOOT_LOG` the App Insights hit. Stop and start are recorded in `STUB_CALLS`.
const FAKE_AZ = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const env = process.env;
const cmd = args.slice(0, 2).join(' ');
if (cmd === 'functionapp config') {
  for (const [name, value] of Object.entries(JSON.parse(env.STUB_SETTINGS))) console.log(name + '\\t' + value);
} else if (cmd === 'rest --method') {
  console.log(args[2] === 'get' ? env.STUB_UNRESOLVED : env.STUB_BOOT_LOG);
} else if (cmd === 'functionapp stop' || cmd === 'functionapp start') {
  fs.appendFileSync(env.STUB_CALLS, args[1] + '\\n');
  if (args[1] === 'start' && env.STUB_START_FAIL) process.exit(1);
}
`;

const REF = '@Microsoft.KeyVault(SecretUri=https://demi-kv-test.vault.azure.net/secrets/x/)';
const SETTINGS = {
  EAGLE_API_BASE: 'https://eagle-test.example.invalid/api',
  ADMIN_API_KEY: REF,
  DOCLING_API_KEY: REF,
  MINIO_ACCESS_KEY: REF,
  MINIO_SECRET_KEY: REF,
  TRACK_CLIENT_SECRET: REF,
  KEYCLOAK_ADMIN_CLIENT_SECRET: REF
};

/** Run the script for `test` with stubbed `az` and `sleep`; returns the result plus recycle calls. */
function run(env = {}) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-postdeploy-'));
  fs.writeFileSync(path.join(bin, 'az'), FAKE_AZ, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  const calls = path.join(bin, 'calls');
  fs.writeFileSync(calls, '');

  const childEnv = { ...process.env };
  delete childEnv.DEPLOY_STARTED_AT;
  Object.assign(childEnv, {
    PATH: `${bin}:${process.env.PATH}`,
    STUB_SETTINGS: JSON.stringify(SETTINGS),
    STUB_UNRESOLVED: '',
    STUB_BOOT_LOG: '',
    STUB_CALLS: calls
  }, env);

  try {
    const r = spawnSync('bash', [SCRIPT, 'test'], { encoding: 'utf8', timeout: 15000, env: childEnv });
    return { ...r, recycled: fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

test('passes when every reference is in place and resolved', () => {
  const r = run();

  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(r.recycled, [], 'a healthy app is never restarted');
});

test('fails, without printing the value, when ADMIN_API_KEY is not a Key Vault reference', () => {
  const r = run({ STUB_SETTINGS: JSON.stringify({ ...SETTINGS, ADMIN_API_KEY: 'plain-value-123' }) });

  assert.strictEqual(r.status, 4);
  assert.match(r.stderr, /ADMIN_API_KEY is not a Key Vault reference/);
  assert.doesNotMatch(r.stdout + r.stderr, /plain-value-123/, 'the value must never reach the log');
  assert.deepStrictEqual(r.recycled, [], 'a restart cannot bring a lost setting back');
});

test('fails when EAGLE_API_BASE is absent', () => {
  const settings = { ...SETTINGS };
  delete settings.EAGLE_API_BASE;
  const r = run({ STUB_SETTINGS: JSON.stringify(settings) });

  assert.strictEqual(r.status, 4);
  assert.match(r.stderr, /EAGLE_API_BASE is empty or absent/);
});

test('restarts the app once and fails when the platform has not resolved a reference', () => {
  const r = run({ STUB_UNRESOLVED: 'ADMIN_API_KEY\tAccessToKeyVaultDenied' });

  assert.strictEqual(r.status, 4);
  assert.match(r.stderr, /ADMIN_API_KEY: AccessToKeyVaultDenied/);
  assert.deepStrictEqual(r.recycled, ['stop', 'start']);
});

test('restarts the app once and fails when a worker booted with unresolved references', () => {
  // ARM can say Resolved while a worker that started mid-deploy still holds the literal.
  const r = run({ STUB_BOOT_LOG: '[config] Key Vault reference did not resolve, treated as unset: ADMIN_API_KEY.' });

  assert.strictEqual(r.status, 4);
  assert.match(r.stderr, /treated as unset: ADMIN_API_KEY/);
  assert.deepStrictEqual(r.recycled, ['stop', 'start']);
});

test('says the app is stopped when the start after a stop fails', () => {
  const r = run({ STUB_UNRESOLVED: 'ADMIN_API_KEY\tAccessToKeyVaultDenied', STUB_START_FAIL: '1' });

  assert.strictEqual(r.status, 4);
  assert.match(r.stderr, /demi-api-fc-test is STOPPED/);
});

test('refuses a DEPLOY_STARTED_AT that is not a plain UTC time, since it lands in a query', () => {
  const r = run({ DEPLOY_STARTED_AT: "2026-01-01T00:00:00Z) | union traces | where ('" });

  assert.strictEqual(r.status, 2);
});
