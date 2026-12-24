'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawnSync } = require('node:child_process');

const config = require('../../src/config');
const { centre } = require('../../src/centre/settings');
const { ready } = require('../../src/utils/rotating-secret');
const { useEnv } = require('../helpers/sync-out-eagle');
const { freshUri, fakeVault } = require('../helpers/fake-vault');

const UNRESOLVED = '@Microsoft.KeyVault(SecretUri=https://x.vault.azure.net/secrets/y)';
const TTL_MS = 5 * 60_000;

for (const [name, key] of [
  ['DEMI_CENTRE_KC_READ_CLIENT_SECRET', 'kcReadClientSecret'],
  ['DEMI_CENTRE_KC_MANAGE_CLIENT_SECRET', 'kcManageClientSecret'],
  ['DEMI_CENTRE_KC_SUBMIT_CLIENT_SECRET', 'kcSubmitClientSecret'],
]) {
  test(`${name} unresolved reads as unset and is named, never as the reference text`, (t) => {
    useEnv(t, { [name]: UNRESOLVED });
    assert.strictEqual(centre[key], '');
    assert.ok(config.unresolvedSecrets.includes(name), `${name} must be reported as unresolved`);
  });

  test(`${name} resolved passes through`, (t) => {
    useEnv(t, { [name]: 'a-real-secret' });
    assert.strictEqual(centre[key], 'a-real-secret');
  });
}

// A child, because the report is written once when config and the logger first load.
test('the boot report names each unresolved centre secret and never prints the reference', () => {
  const env = {
    ...process.env,
    DEMI_CENTRE_KC_READ_CLIENT_SECRET: UNRESOLVED,
    DEMI_CENTRE_KC_MANAGE_CLIENT_SECRET: UNRESOLVED,
    DEMI_CENTRE_KC_SUBMIT_CLIENT_SECRET: UNRESOLVED
  };
  delete env.ENVIRONMENT;
  const res = spawnSync(process.execPath, ['-e', "require('./src/config'); require('./src/utils/logger');"],
    { cwd: path.resolve(__dirname, '..', '..'), encoding: 'utf8', timeout: 60000, env });
  const output = `${res.stdout}${res.stderr}`;
  assert.strictEqual(res.status, 0, output);
  assert.match(output, /DEMI_CENTRE_KC_READ_CLIENT_SECRET/);
  assert.match(output, /DEMI_CENTRE_KC_MANAGE_CLIENT_SECRET/);
  assert.match(output, /DEMI_CENTRE_KC_SUBMIT_CLIENT_SECRET/);
  assert.doesNotMatch(output, /vault\.azure\.net/, 'the value must never be logged');
});

// Azure sets DEMI_CENTRE_MAIL as '' while it is off.
test('centre mail is on only when DEMI_CENTRE_MAIL is the exact string true', (t) => {
  useEnv(t, { DEMI_CENTRE_MAIL: '' });
  const read = (value) => { process.env.DEMI_CENTRE_MAIL = value; return centre.mail; };
  assert.deepStrictEqual(['', 'false', 'TRUE', '1', 'true'].map(read), [false, false, false, false, true]);
});

// Callers append paths, so a slash-ended setting would build `//` links and API URLs.
test('the centre site and Submit API URLs drop trailing slashes', (t) => {
  useEnv(t, { DEMI_CENTRE_WEB_URL: 'https://centre.example/ ', DEMI_CENTRE_SUBMIT_API_URL: 'https://submit.example/api//' });
  assert.deepStrictEqual([centre.webUrl, centre.submitApiUrl], ['https://centre.example', 'https://submit.example/api']);
});

// EPIC.centre's values; none of these is set in bicep.
test('the TLS check code defaults match EPIC.centre', () => {
  for (const name of ['CENTRE_SSL_NOTICE_DAYS', 'CENTRE_SSL_FAILING_NOTICE_HOURS', 'CENTRE_SSL_PLATFORM_DOMAINS', 'CENTRE_SSL_CHECK_TIMEOUT_MS']) {
    assert.strictEqual(process.env[name], undefined, `${name} leaked into the test environment`);
  }
  const { sslNoticeDays, sslFailingNoticeHours, sslPlatformDomains, sslCheckTimeoutMs } = centre;
  assert.deepStrictEqual(
    { sslNoticeDays, sslFailingNoticeHours, sslPlatformDomains, sslCheckTimeoutMs },
    { sslNoticeDays: [60, 30, 14, 7, 1], sslFailingNoticeHours: 24, sslPlatformDomains: ['devops.gov.bc.ca'], sslCheckTimeoutMs: 10000 });
});

test('a notice day that is not a whole number throws instead of dropping that notice', (t) => {
  useEnv(t, { CENTRE_SSL_NOTICE_DAYS: '60,thirty' });
  assert.throws(() => centre.sslNoticeDays, /CENTRE_SSL_NOTICE_DAYS.*'thirty'/);
});

// The manage and read secrets are read from the vault at use time, so replacing one lands without
// the restart a Key Vault reference needs. With no URI set they fall back to the app setting, which
// the `resolved passes through` cases above cover.
test('a secret regenerated at Keycloak reaches the manage client with no restart', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const uri = freshUri();
  useEnv(t, { DEMI_CENTRE_KC_MANAGE_CLIENT_SECRET: 'the-app-setting', DEMI_CENTRE_KC_MANAGE_SECRET_URI: uri });
  const vault = { [uri]: 'the-value-in-the-vault' };
  fakeVault(t, vault);

  await ready();
  assert.strictEqual(centre.kcManageClientSecret, 'the-value-in-the-vault', 'the vault value wins over the app setting');

  // What the operator does by hand: regenerate at Keycloak, then set the new value in the vault.
  vault[uri] = 'regenerated-at-keycloak';
  t.mock.timers.tick(TTL_MS);
  // Lets the background vault read against the answered stub finish.
  for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(centre.kcManageClientSecret, 'regenerated-at-keycloak', 'the next read picks the replacement up');
});
