'use strict';

// An account-scoped grant, a GPU job on by default or a reachable job all compile, so they are
// checked here.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { resourceBlock, withoutLineComments } = require('../helpers/bicep-resource');

const MODULE = withoutLineComments(fs.readFileSync(
  path.join(__dirname, '..', '..', 'azure', 'modules', 'extraction-job.bicep'), 'utf8'));

/** The ARM type of the resource declared as `symbol`, without its API version. */
function typeOf(symbol) {
  const m = new RegExp(`^resource ${symbol} '([^@']+)@`, 'm').exec(MODULE);
  assert.ok(m, `resource ${symbol} is declared`);
  return m[1];
}

/** Seconds held by `var name`: an integer, or another such var plus or minus an integer. */
function seconds(name) {
  const m = new RegExp(`^var ${name} = (?:(\\d+)|(\\w+) ([+-]) (\\d+))$`, 'm').exec(MODULE);
  assert.ok(m, `var ${name} is an integer or a var plus or minus one`);
  if (m[1]) return Number(m[1]);
  return seconds(m[2]) + (m[3] === '+' ? 1 : -1) * Number(m[4]);
}

/** The var an env entry of the job takes its value from through `string(...)`. */
function envVar(env) {
  const m = new RegExp(`name: '${env}'\\s+value: string\\((\\w+)\\)`).exec(resourceBlock(MODULE, 'extractJob'));
  assert.ok(m, `the job sets ${env} from a var`);
  return m[1];
}

test('the job stops a document before its replica is killed, and its message stays hidden past that', () => {
  const timeout = seconds('replicaTimeoutSeconds');
  assert.match(resourceBlock(MODULE, 'extractJob'), /^\s+replicaTimeout: replicaTimeoutSeconds$/m);
  assert.ok(seconds(envVar('EXTRACTION_BUDGET_SECONDS')) < timeout, 'budget below the replica timeout');
  assert.ok(seconds(envVar('EXTRACTION_VISIBILITY_SECONDS')) > timeout, 'visibility above the replica timeout');
});

test('every role the job identity holds is scoped to one queue or one secret', () => {
  const grants = [...MODULE.matchAll(/^resource (\w+) 'Microsoft\.Authorization\/roleAssignments@/gm)]
    .map(([, symbol]) => resourceBlock(MODULE, symbol));
  const scopes = grants.map(block => typeOf(/^\s+scope: (\w+)/m.exec(block)[1]));
  assert.deepStrictEqual(scopes.sort(), [
    'Microsoft.KeyVault/vaults/secrets',
    'Microsoft.Storage/storageAccounts/queueServices/queues',
  ]);
});

test('the GPU job is off unless a param file turns it on', () => {
  assert.match(MODULE, /^param deployExtractionGpu bool = false$/m);
});

test('nothing outside the VNet can reach the job', () => {
  assert.doesNotMatch(resourceBlock(MODULE, 'extractJob'), /\bingress\b/);
  const env = resourceBlock(MODULE, 'extractEnvironment');
  assert.match(env, /^\s+internal: true$/m);
  assert.match(env, /^\s+publicNetworkAccess: 'Disabled'$/m);
});
