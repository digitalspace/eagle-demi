'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const config = require('../../src/config');
const { useConfig } = require('./use-config');

test('useConfig sets the overrides inside one test and restores them after it', async (t) => {
  const before = { realm: config.keycloakRealm, url: config.keycloakUrl };

  await t.test('inside the test the overrides hold', (t) => {
    useConfig(t, { keycloakRealm: 'suite-realm', keycloakUrl: 'suite-url' });
    assert.strictEqual(config.keycloakRealm, 'suite-realm');
    assert.strictEqual(config.keycloakUrl, 'suite-url');
  });

  assert.strictEqual(config.keycloakRealm, before.realm);
  assert.strictEqual(config.keycloakUrl, before.url);
});
