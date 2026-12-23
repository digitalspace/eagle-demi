'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { cosmosContainer } = require('../helpers/cosmos-bicep');
const { withoutLineComments } = require('../helpers/bicep-resource');
const { settingValue, stringParam, boolParam } = require('../helpers/bicep-module');

const read = (...parts) => withoutLineComments(fs.readFileSync(path.join(__dirname, '..', '..', 'azure', ...parts), 'utf8'));
const MAIN = read('main.bicep');
const API_MODULE = read('modules', 'api-function-flex.bicep');
const TEST_PARAMS = read('main.test.bicepparam');
const PROD_PARAMS = read('main.prod.bicepparam');
const KEY_VAULT = read('modules', 'key-vault.bicep');

const CENTRE_BOOLS = ['deployCentreData', 'centreEnabled', 'centreMail'];
const CENTRE_STRINGS = [
  'centreClients', 'centreAudiences', 'centreLocalUsers', 'centreKcReadClientId', 'centreKcManageClientId',
  'centreDstEmail', 'centreWebUrl', 'centreSubmitApiUrl', 'centreSslCheckSchedule', 'centreSslRecipients',
];

// An unwired param only warns `no-unused-params`, and the module default is off.
for (const name of [...CENTRE_BOOLS, ...CENTRE_STRINGS]) {
  test(`main.bicep declares and wires ${name}`, () => {
    assert.match(MAIN, new RegExp(`^param ${name} `, 'm'));
    assert.match(MAIN, new RegExp(`^\\s+${name}: ${name}$`, 'm'), `${name} is declared but never passed on`);
  });
}

for (const [name, partition] of [['appLogins', '/userId'], ['accessRequests', '/appName'], ['serviceInventory', '/kind']]) {
  test(`deployCentreData gates the ${name} container, partitioned on ${partition}`, () => {
    const block = cosmosContainer(name);
    assert.ok(block, `no ${name} container declared in cosmos-nosql.bicep`);
    assert.match(block.split('\n')[0], /= if \(deployCentreData\) \{$/,
      `${name} must be gated on deployCentreData — prod runs no centre`);
    assert.match(block, new RegExp(`partitionKey: \\{\\n\\s+paths: \\[\\n\\s+'${partition}'\\n\\s+\\]`),
      `${name} must be partitioned on ${partition}`);
  });
}

for (const [settingName, value] of [
  ['DEMI_CENTRE_ENABLED', "centreEnabled ? 'true' : ''"],
  ['DEMI_CENTRE_CLIENTS', 'centreClients'],
  ['DEMI_CENTRE_AUDIENCES', 'centreAudiences'],
  ['DEMI_CENTRE_LOCAL_USERS', 'centreLocalUsers'],
  ['DEMI_CENTRE_KC_READ_CLIENT_ID', 'centreKcReadClientId'],
  ['DEMI_CENTRE_KC_MANAGE_CLIENT_ID', 'centreKcManageClientId'],
  ['DEMI_CENTRE_MAIL', "centreMail ? 'true' : ''"],
  ['DEMI_CENTRE_DST_EMAIL', 'centreDstEmail'],
  ['DEMI_CENTRE_WEB_URL', 'centreWebUrl'],
  ['DEMI_CENTRE_SUBMIT_API_URL', 'centreSubmitApiUrl'],
  ['CENTRE_SSL_CHECK_SCHEDULE', 'centreSslCheckSchedule'],
  ['CENTRE_SSL_RECIPIENTS', 'centreSslRecipients'],
]) {
  test(`the API app declares ${settingName} from its param`, () => {
    assert.strictEqual(settingValue(API_MODULE, settingName), value,
      `${settingName} must be declared, or the whole-collection PUT deletes it`);
  });
}

// A reference to a secret not yet in the vault leaves the app setting unresolved, so the
// client id is the one switch: empty id, empty URI, empty setting.
for (const [setting, clientId, uri, secretName] of [
  ['DEMI_CENTRE_KC_READ_CLIENT_SECRET', 'centreKcReadClientId', 'centreKcReadSecretUri', 'centre-kc-read-secret'],
  ['DEMI_CENTRE_KC_MANAGE_CLIENT_SECRET', 'centreKcManageClientId', 'centreKcManageSecretUri', 'centre-kc-manage-secret'],
]) {
  test(`${setting} carries no Key Vault reference while ${clientId} is empty`, () => {
    // The client id stays the outer switch, whatever the vault holds.
    assert.match(MAIN, new RegExp(`^var ${uri} = empty\\(${clientId}\\)\\n\\s+\\? ''\\n`, 'm'),
      `${uri} must be empty while ${clientId} is empty`);
    assert.match(MAIN, new RegExp(`^\\s+${uri}: ${uri}$`, 'm'), `${uri} is never passed to the API module`);
    assert.strictEqual(settingValue(API_MODULE, setting),
      `empty(${uri}) ? '' : '@Microsoft.KeyVault(SecretUri=\${${uri}})'`,
      `${setting} must be empty, not a reference, while ${uri} is empty`);
  });

  test(`${secretName} is in the checked secret list and has a key-vault output`, () => {
    // scripts/infra-preflight.sh reads optionalSecretNames out of the param file and checks the live
    // vault against it. A name absent from the list is a secret nothing verifies exists, and a
    // reference to a missing secret leaves the app setting unresolved - which reads as an empty
    // secret, not as an error, so every write mints a token that 401s.
    assert.match(TEST_PARAMS, new RegExp(`^\\s+'${secretName}'$`, 'm'),
      `${secretName} must be named in test's optionalSecretNames`);
    assert.match(KEY_VAULT, new RegExp(`^output ${uri} string = contains\\(optionalSecretNames, '${secretName}'\\)`, 'm'),
      `key-vault.bicep must output ${uri}, composed in the one place that composes secret URIs`);
    assert.match(MAIN, new RegExp(`keyVault!\\.outputs\\.${uri}`),
      `main.bicep must take ${uri} from the key-vault module rather than composing a second copy`);
  });
}

// A param file that omits these takes main.bicep's default, so prod stays off through both.
for (const name of CENTRE_BOOLS) {
  test(`prod leaves ${name} off`, () => {
    assert.match(MAIN, new RegExp(`^param ${name} bool = false$`, 'm'));
    assert.strictEqual(boolParam(PROD_PARAMS, name, false), false);
  });
}

for (const name of CENTRE_STRINGS) {
  test(`prod leaves ${name} empty`, () => {
    assert.match(MAIN, new RegExp(`^param ${name} string = ''$`, 'm'));
    assert.strictEqual(stringParam(PROD_PARAMS, name, ''), '');
  });
}

test('test runs the centre: container, routes and an ingest client list', () => {
  assert.strictEqual(boolParam(TEST_PARAMS, 'deployCentreData', false), true);
  assert.strictEqual(boolParam(TEST_PARAMS, 'centreEnabled', false), true);
  assert.notStrictEqual(stringParam(TEST_PARAMS, 'centreClients', ''), '', 'test must set DEMI_CENTRE_CLIENTS');
});
