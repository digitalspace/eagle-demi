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

// An unwired param only warns `no-unused-params`, and the module default is off.
for (const name of ['deployCentreData', 'centreEnabled', 'centreClients', 'centreAudiences', 'centreLocalUsers']) {
  test(`main.bicep declares and wires ${name}`, () => {
    assert.match(MAIN, new RegExp(`^param ${name} `, 'm'));
    assert.match(MAIN, new RegExp(`^\\s+${name}: ${name}$`, 'm'), `${name} is declared but never passed on`);
  });
}

test('deployCentreData gates the appLogins container, partitioned on /userId', () => {
  const block = cosmosContainer('appLogins');
  assert.ok(block, 'no appLogins container declared in cosmos-nosql.bicep');
  assert.match(block.split('\n')[0], /= if \(deployCentreData\) \{$/,
    'appLogins must be gated on deployCentreData — prod runs no centre');
  assert.match(block, /partitionKey: \{\n\s+paths: \[\n\s+'\/userId'\n\s+\]/,
    'the centre repository reads and upserts one user partition at a time');
});

for (const [settingName, value] of [
  ['DEMI_CENTRE_ENABLED', "centreEnabled ? 'true' : ''"],
  ['DEMI_CENTRE_CLIENTS', 'centreClients'],
  ['DEMI_CENTRE_AUDIENCES', 'centreAudiences'],
  ['DEMI_CENTRE_LOCAL_USERS', 'centreLocalUsers'],
]) {
  test(`the API app declares ${settingName} from its param`, () => {
    assert.strictEqual(settingValue(API_MODULE, settingName), value,
      `${settingName} must be declared, or the whole-collection PUT deletes it`);
  });
}

// A param file that omits these takes main.bicep's default, so prod stays off through both.
for (const name of ['deployCentreData', 'centreEnabled']) {
  test(`prod leaves ${name} off`, () => {
    assert.match(MAIN, new RegExp(`^param ${name} bool = false$`, 'm'));
    assert.strictEqual(boolParam(PROD_PARAMS, name, false), false);
  });
}

for (const name of ['centreClients', 'centreAudiences', 'centreLocalUsers']) {
  test(`prod leaves ${name} empty`, () => {
    assert.strictEqual(stringParam(PROD_PARAMS, name, ''), '');
  });
}

test('test runs the centre: container, routes and an ingest client list', () => {
  assert.strictEqual(boolParam(TEST_PARAMS, 'deployCentreData', false), true);
  assert.strictEqual(boolParam(TEST_PARAMS, 'centreEnabled', false), true);
  assert.notStrictEqual(stringParam(TEST_PARAMS, 'centreClients', ''), '', 'an empty list answers 503 on ingest');
});
