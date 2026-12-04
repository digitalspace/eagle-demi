'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawnSync } = require('node:child_process');

const CONFIG = path.join(__dirname, '..', 'src', 'config');

// src/config.js reads the environment once at require time, so each case has to clear the module
// cache before it loads.
function loadConfig(environment, allowedClients) {
  const previousEnv = process.env.ENVIRONMENT;
  const previousList = process.env.DEMI_ALLOWED_CLIENTS;

  if (environment === undefined) delete process.env.ENVIRONMENT;
  else process.env.ENVIRONMENT = environment;

  if (allowedClients === undefined) delete process.env.DEMI_ALLOWED_CLIENTS;
  else process.env.DEMI_ALLOWED_CLIENTS = allowedClients;

  delete require.cache[require.resolve(CONFIG)];

  try {
    return require(CONFIG);
  } finally {
    if (previousEnv === undefined) delete process.env.ENVIRONMENT;
    else process.env.ENVIRONMENT = previousEnv;

    if (previousList === undefined) delete process.env.DEMI_ALLOWED_CLIENTS;
    else process.env.DEMI_ALLOWED_CLIENTS = previousList;

    delete require.cache[require.resolve(CONFIG)];
  }
}

test('DEMI_ALLOWED_CLIENTS is required in the deployed environments', async (t) => {
  await t.test('ENVIRONMENT=test with no DEMI_ALLOWED_CLIENTS refuses to boot', () => {
    assert.throws(() => loadConfig('test', undefined), /DEMI_ALLOWED_CLIENTS/);
  });

  await t.test('ENVIRONMENT=prod with no DEMI_ALLOWED_CLIENTS refuses to boot', () => {
    assert.throws(() => loadConfig('prod', undefined), /DEMI_ALLOWED_CLIENTS/);
  });

  await t.test('an empty string is the same as unset', () => {
    // The bicep app setting is always present; the failure mode is a blank value, not a missing key.
    assert.throws(() => loadConfig('test', ''), /DEMI_ALLOWED_CLIENTS/);
  });

  await t.test('ENVIRONMENT=test boots with a client named', () => {
    const config = loadConfig('test', 'eagle-admin-console');
    assert.deepStrictEqual(config.allowedClients, ['eagle-admin-console']);
  });

  await t.test('an unrecognised ENVIRONMENT with no DEMI_ALLOWED_CLIENTS refuses to boot', () => {
    // The guard is deny-unless-dev: a new environment name must not admit the whole realm.
    assert.throws(() => loadConfig('staging', undefined), /DEMI_ALLOWED_CLIENTS/);
  });

  await t.test('ENVIRONMENT=dev boots with none', () => {
    const config = loadConfig('dev', undefined);
    assert.deepStrictEqual(config.allowedClients, []);
    assert.strictEqual(config.environmentName, 'dev');
  });
});

test('TRUSTED_PROXY_IPS refuses anything that is not an IPv4 address or CIDR block', () => {
  const configPath = path.resolve(__dirname, '..', 'src', 'config.js');
  const previous = process.env.TRUSTED_PROXY_IPS;
  try {
    // A malformed entry can never match a proxy, so a typo would silently put every visitor back
    // on one shared quota key. Load must fail instead.
    process.env.TRUSTED_PROXY_IPS = '142.34.194.121,not-an-ip';
    delete require.cache[configPath];
    assert.throws(() => require(configPath), /TRUSTED_PROXY_IPS must be a comma list/);

    process.env.TRUSTED_PROXY_IPS = '142.34.194.121, 10.0.0.0/8';
    delete require.cache[configPath];
    assert.deepStrictEqual(require(configPath).trustedProxyIps, ['142.34.194.121', '10.0.0.0/8']);
  } finally {
    if (previous === undefined) delete process.env.TRUSTED_PROXY_IPS; else process.env.TRUSTED_PROXY_IPS = previous;
    delete require.cache[configPath];
  }
});

// Pins the name only: a rename on either side makes utils/caller-ip.js read '', the off switch,
// and every Front Door visitor falls back to one shared anonymous quota key.
test('EDGE_SECRET reaches config.edgeSecret under that exact name', () => {
  const configPath = path.resolve(__dirname, '..', 'src', 'config.js');
  const previous = process.env.EDGE_SECRET;
  try {
    process.env.EDGE_SECRET = 'a-shared-secret';
    delete require.cache[configPath];
    assert.strictEqual(require(configPath).edgeSecret, 'a-shared-secret');

    delete process.env.EDGE_SECRET;
    delete require.cache[configPath];
    assert.strictEqual(require(configPath).edgeSecret, '', 'unset must be the off switch, not undefined');
  } finally {
    if (previous === undefined) delete process.env.EDGE_SECRET; else process.env.EDGE_SECRET = previous;
    delete require.cache[configPath];
  }
});

// Pins the name api-function-flex.bicep sets; a mismatch would leave the gate off with no error.
test('EDGE_GATE reaches config.edgeGate under that exact name', () => {
  assert.strictEqual(readConfig({ EDGE_GATE: ' Enforce ' }, c => c.edgeGate), 'enforce');
  assert.strictEqual(readConfig({}, c => c.edgeGate), '', 'unset must be off');
});

test('an unknown EDGE_GATE value refuses to boot instead of turning the gate off', () => {
  assert.throws(() => readConfig({ EDGE_GATE: 'enforced' }, c => c.edgeGate), /EDGE_GATE.*'enforced'/);
  assert.strictEqual(readConfig({ EDGE_GATE: 'LOG' }, c => c.edgeGate), 'log');
});

// Pins the names the DEMI API bicep sets; a mismatch leaves the vault read off with no error.
test('EDGE_SECRET_URI and APIM_GATEWAY_SECRET_URI reach config under those exact names', () => {
  const uri = 'https://demi-kv-unit.vault.azure.net/secrets/edge-secret';
  assert.strictEqual(readConfig({ EDGE_SECRET_URI: uri }, c => c.edgeSecretUri), uri);
  assert.strictEqual(readConfig({ APIM_GATEWAY_SECRET_URI: uri }, c => c.apimGatewaySecretUri), uri);
});

test('a versioned, non-vault or slash-ended secret URI refuses to boot', () => {
  // A version pins one value, so no rotation would ever be accepted.
  const versioned = 'https://demi-kv-unit.vault.azure.net/secrets/edge-secret/0123456789abcdef';
  assert.throws(() => readConfig({ EDGE_SECRET_URI: versioned }, c => c.edgeSecretUri), /EDGE_SECRET_URI/);
  assert.throws(() => readConfig({ APIM_GATEWAY_SECRET_URI: 'https://example.com/secrets/x' },
    c => c.apimGatewaySecretUri), /APIM_GATEWAY_SECRET_URI/);
  assert.throws(() => readConfig({ EDGE_SECRET_URI: 'https://demi-kv-unit.vault.azure.net/secrets/edge-secret/' },
    c => c.edgeSecretUri), /trailing slash/);
  assert.strictEqual(readConfig({ EDGE_SECRET_URI: 'https://DEMI-KV-Unit.vault.azure.net/secrets/edge-secret' },
    c => c.edgeSecretUri), 'https://demi-kv-unit.vault.azure.net/secrets/edge-secret', 'host case is not an error');
});

test('KEYCLOAK_ENABLED=false refuses to boot in test and prod only', async (t) => {
  const load = (environment) => readConfig(
    { ENVIRONMENT: environment, DEMI_ALLOWED_CLIENTS: 'eagle-admin-console', KEYCLOAK_ENABLED: 'false' },
    c => c.keycloakEnabled);

  for (const environment of ['test', 'prod']) {
    await t.test(`ENVIRONMENT=${environment} throws`, () => {
      assert.throws(() => load(environment), new RegExp(`KEYCLOAK_ENABLED.*${environment}`));
    });
  }

  for (const environment of ['dev', 'local']) {
    await t.test(`ENVIRONMENT=${environment} boots with it off`, () => {
      assert.strictEqual(load(environment), false);
    });
  }

  await t.test('ENVIRONMENT=prod boots with it on', () => {
    assert.strictEqual(readConfig(
      { ENVIRONMENT: 'prod', DEMI_ALLOWED_CLIENTS: 'eagle-admin-console', KEYCLOAK_ENABLED: 'true' },
      c => c.keycloakEnabled), true);
  });
});

// A Key Vault reference App Service failed to resolve reaches the app as this text, and every
// credential in azure/modules/api-function-flex.bicep is deployed as one.
const UNRESOLVED = '@Microsoft.KeyVault(SecretUri=https://x.vault.azure.net/secrets/y)';

/**
 * Fresh config with `vars` set, returning `read(config)`. Read inside: `adminApiKey` is a getter,
 * so a value taken after the environment is restored would be the restored one.
 */
function readConfig(vars, read) {
  const configPath = path.resolve(__dirname, '..', 'src', 'config.js');
  const previous = {};
  for (const [name, value] of Object.entries(vars)) {
    previous[name] = process.env[name];
    process.env[name] = value;
  }
  delete require.cache[configPath];
  try {
    return read(require(configPath));
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    delete require.cache[configPath];
  }
}

test('an unresolved Key Vault reference reads as unset, never as the credential', async (t) => {
  // App setting in api-function-flex.bicep -> the field it reaches on config.
  const settings = {
    MINIO_ACCESS_KEY: 'minioAccess',
    MINIO_SECRET_KEY: 'minioSecret',
    DOCLING_API_KEY: 'doclingKey',
    ACCESS_GATE_PASSWORD: 'accessGatePassword',
    NOTIFY_API_KEY: 'notifyApiKey',
    TRACK_CLIENT_SECRET: 'trackClientSecret',
    KEYCLOAK_ADMIN_CLIENT_SECRET: 'keycloakAdminClientSecret',
    EDGE_SECRET: 'edgeSecret',
    ADMIN_API_KEY: 'adminApiKey'
  };

  for (const [name, field] of Object.entries(settings)) {
    await t.test(`${name} unresolved is unset and named`, () => {
      const seen = readConfig({ [name]: UNRESOLVED },
        c => ({ value: c[field], unresolved: [...c.unresolvedSecrets] }));
      assert.strictEqual(seen.value, '', `${name} must not reach config.${field} as reference text`);
      // The name, so an operator is told which setting to fix. Never the value.
      assert.ok(seen.unresolved.includes(name), `${name} must be reported as unresolved`);
    });

    await t.test(`${name} resolved passes through`, () => {
      // Only the reference prefix is refused — a real secret must not be swallowed with it.
      assert.strictEqual(readConfig({ [name]: 'a-real-secret' }, c => c[field]), 'a-real-secret');
    });
  }

  await t.test('leading whitespace does not smuggle a reference past the guard', () => {
    assert.strictEqual(readConfig({ EDGE_SECRET: `  ${UNRESOLVED}` }, c => c.edgeSecret), '');
  });

  await t.test('a secret that merely contains the prefix is still a secret', () => {
    const value = `shared-secret-${UNRESOLVED}`;
    assert.strictEqual(readConfig({ EDGE_SECRET: value }, c => c.edgeSecret), value);
  });
});

/**
 * Load `expr` in a child with `vars` set, returning {status, output}. A child, because load order
 * is under test and this process already holds the logger, so config cannot load first here.
 */
function loadInChild(vars, expr) {
  const env = { ...process.env, ...vars };
  // The allowlist guard would otherwise refuse to boot before the case under test ran.
  delete env.ENVIRONMENT;
  const res = spawnSync(process.execPath, ['-e', expr], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    timeout: 60000,
    env
  });
  return { status: res.status, output: `${res.stdout}${res.stderr}` };
}

test('an unresolved reference is reported without crashing the app at load', async (t) => {
  await t.test('the HTTP entry point loads, logger first', () => {
    // What api/index.js does on the first request: src/http/router.js requires the logger, which
    // requires config. A report written from config would run against a half-built logger module.
    const { status, output } = loadInChild(
      { EDGE_SECRET: UNRESOLVED },
      "require('./src/http/router'); console.log('ROUTER OK');");
    assert.strictEqual(status, 0, `the router must load; got:\n${output}`);
    assert.match(output, /ROUTER OK/);
  });

  await t.test('the setting is named and the reference text is not printed', () => {
    const { output } = loadInChild(
      { EDGE_SECRET: UNRESOLVED },
      "require('./src/http/router');");
    assert.match(output, /EDGE_SECRET/, 'the operator has to be told which setting to fix');
    // The same position holds a real credential whenever the reference did resolve.
    assert.ok(!output.includes('vault.azure.net'), 'the value must never be logged');
  });

  await t.test('config first is reported too', () => {
    // An operator script's order: config, then whatever logs.
    const { status, output } = loadInChild(
      { EDGE_SECRET: UNRESOLVED },
      "require('./src/config'); require('./src/utils/logger');");
    assert.strictEqual(status, 0, `config first must load; got:\n${output}`);
    assert.match(output, /EDGE_SECRET/);
  });
});

test('the Updates publishDate sort fallback stays on unless set to the exact string false', () => {
  const read = (value) => readConfig({ UPDATES_PUBLISH_DATE_FALLBACK: value }, c => c.updatesPublishDateFallback);
  assert.deepStrictEqual(['true', '', 'FALSE', 'off', 'false'].map(read), [true, true, true, true, false]);
});

// Azure sets TRACK_WORKS_SYNC as the string 'false' while it is off.
test('each works flag is on only when its variable is the exact string true', () => {
  const flags = { TRACK_WORKS_SYNC: 'trackWorksSync', WORKS_WRITE: 'worksWrite', WORKS_READ: 'worksRead' };
  const read = ([name, key]) => ['false', '', 'TRUE', 'true'].map(value => readConfig({ [name]: value }, c => c[key]));
  assert.deepStrictEqual(Object.entries(flags).map(read), Object.values(flags).map(() => [false, false, false, true]));
});

test('unknown source token fails start', () => {
  const read = (value) => readConfig({ WORKS_READ_SOURCES: value }, c => c.worksReadSources);
  assert.throws(() => read('track,sheets'), /WORKS_READ_SOURCES.*'sheets'/);
  assert.throws(() => read('track,'), /WORKS_READ_SOURCES/);
  assert.deepStrictEqual([read(''), read(' Track , SHEET,track ')], [['track'], ['track', 'sheet']]);
});

// Azure always sets ASSESSMENT_PASS too, as the string 'false' in prod.
test('the nightly assessment pass runs only when ASSESSMENT_PASS is the exact string true', () => {
  const read = (value) => readConfig({ ASSESSMENT_PASS: value }, c => c.assessmentPass);
  assert.deepStrictEqual(['false', '', 'TRUE', 'true'].map(read), [false, false, false, true]);
});

test('DEMI_CENTRE_LOCAL_USERS refuses to boot in prod and loads lower-cased in test', () => {
  const read = (environment) => readConfig({
    ENVIRONMENT: environment, DEMI_ALLOWED_CLIENTS: 'eagle-admin-console', DEMI_CENTRE_LOCAL_USERS: ' Eagle-Agent-Test-Plain '
  }, c => c.centreLocalUsers);
  assert.throws(() => read('prod'), /DEMI_CENTRE_LOCAL_USERS must be empty in prod/);
  assert.deepStrictEqual(read('test'), ['eagle-agent-test-plain']);
});
