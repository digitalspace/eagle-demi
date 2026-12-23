'use strict';

/**
 * A bundle with another environment's Keycloak realm looks healthy, so these cases must be loud: a
 * key missing from the file, and a file already holding the wrong environment's values.
 */

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'point-env-js.sh');
const SOURCE = path.resolve(__dirname, '..', '..', 'frontend', 'public', 'env.js');

/** Run the script against a throwaway copy of the committed env.js and return it. */
function pointAt(env, { mutate = (s) => s, vars = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demi-envjs-'));
  const file = path.join(dir, 'env.js');
  fs.writeFileSync(file, mutate(fs.readFileSync(SOURCE, 'utf8')));
  const run = spawnSync('bash', [SCRIPT, env, file],
    { encoding: 'utf8', env: { ...process.env, ...vars } });
  const content = fs.readFileSync(file, 'utf8');
  fs.rmSync(dir, { recursive: true, force: true });
  return { ...run, content };
}

test('points a committed env.js at prod, whatever environment it held before', () => {
  const { status, content } = pointAt('prod',
    { vars: { NOTIFY_API_LOCATION: 'https://notify-api-prod.example.gov.bc.ca' } });
  assert.strictEqual(status, 0);
  assert.match(content, /window\.__env\.ENVIRONMENT = 'prod';/);
  assert.match(content, /window\.__env\.KEYCLOAK_URL = 'https:\/\/loginproxy\.gov\.bc\.ca\/auth';/);
  assert.match(content, /window\.__env\.configEndpoint = true;/);
});

test('test gets the test realm, not prod', () => {
  const { status, content } = pointAt('test');
  assert.strictEqual(status, 0);
  assert.match(content, /window\.__env\.KEYCLOAK_URL = 'https:\/\/test\.loginproxy\.gov\.bc\.ca\/auth';/);
  assert.match(content, /window\.__env\.ENVIRONMENT = 'test';/);
});

test('dev and test get the test notify host when NOTIFY_API_LOCATION is unset', () => {
  for (const env of ['dev', 'test']) {
    const { status, content } = pointAt(env, { vars: { NOTIFY_API_LOCATION: '' } });
    assert.strictEqual(status, 0, env);
    assert.ok(content.includes(
      "window.__env.NOTIFY_API_LOCATION = 'https://notify-api-fc-test.azurewebsites.net';"), env);
  }
});

test('each environment gets its own eagle-admin base, empty where it has no link', () => {
  const expected = { dev: '', test: 'https://test.projects.eao.gov.bc.ca/admin', prod: '' };
  for (const [env, url] of Object.entries(expected)) {
    const { status, content } = pointAt(env,
      { vars: { NOTIFY_API_LOCATION: 'https://notify-api.example.gov.bc.ca' } });
    assert.strictEqual(status, 0, env);
    assert.ok(content.includes(`window.__env.EAGLE_ADMIN_URL = '${url}';`), env);
  }
});

for (const key of ['KEYCLOAK_URL', 'EAGLE_ADMIN_URL']) {
  test(`a renamed or missing ${key} fails the deploy instead of passing silently`, () => {
    const { status, stderr } = pointAt('test',
      { mutate: (s) => s.replace(`window.__env.${key}`, 'window.__env.RENAMED') });
    assert.strictEqual(status, 1);
    assert.match(stderr, new RegExp(key));
  });
}

test('prod refuses to guess a notify host it has no value for', () => {
  const { status, stderr } = pointAt('prod', { vars: { NOTIFY_API_LOCATION: '' } });
  assert.strictEqual(status, 1);
  assert.match(stderr, /NOTIFY_API_LOCATION/);
});

test('an unknown environment is refused', () => {
  const { status } = pointAt('staging');
  assert.strictEqual(status, 1);
});
