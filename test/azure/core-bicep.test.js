'use strict';

// The PR what-if hides app settings, so nothing else shows these before merge.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { resourceBlock, withoutLineComments } = require('../helpers/bicep-resource');

const read = (...parts) => withoutLineComments(fs.readFileSync(path.join(__dirname, '..', '..', 'azure', ...parts), 'utf8'));
const MAIN = read('main.bicep');
const API_MODULE = read('modules', 'api-function-flex.bicep');
const OBSERVABILITY = read('modules', 'observability.bicep');
const TEST_PARAMS = read('main.test.bicepparam');
const PROD_PARAMS = read('main.prod.bicepparam');

const moduleCall = (symbol) => {
  const start = MAIN.indexOf(`\nmodule ${symbol} `);
  assert.ok(start >= 0, `module ${symbol} is called`);
  return MAIN.slice(start, MAIN.indexOf('\n}', start));
};

const settingValue = (name) => new RegExp(`name: '${name}'\\n\\s+value: (.+)$`, 'm').exec(API_MODULE)?.[1];

test('the API app gets the CORE schedule, secret reference and source list', () => {
  const api = moduleCall('apiFunctionFlex');
  for (const param of ['coreSyncSchedule', 'coreClientSecretUri', 'enrichmentSources']) {
    assert.match(api, new RegExp(`^\\s+${param}: ${param}$`, 'm'), `bicep only warns when ${param} is not passed`);
  }
  assert.strictEqual(settingValue('CORE_SYNC_SCHEDULE'), 'coreSyncSchedule');
  assert.strictEqual(settingValue('ENRICHMENT_SOURCES'), 'enrichmentSources');
  assert.strictEqual(settingValue('CORE_CLIENT_SECRET'),
    "empty(coreClientSecretUri) ? '' : '@Microsoft.KeyVault(SecretUri=${coreClientSecretUri})'",
    'a Key Vault reference, and blank where the vault holds no such secret');
  assert.match(MAIN,
    /^var coreClientSecretUri = contains\(optionalSecretNames, 'core-client-secret'\)\n\s+\? '\$\{secretUriBase\}core-client-secret'\n\s+: ''$/m);
});

test('nothing is named for MDS, the organisation that runs both CORE and NRPTI', () => {
  for (const [file, source] of Object.entries({ MAIN, API_MODULE, OBSERVABILITY, TEST_PARAMS, PROD_PARAMS })) {
    assert.doesNotMatch(source, /MDS_|\bmds/, `${file}: the code reads CORE_* settings and the source key core`);
  }
});

test('test lists the CORE source, names its secret and runs it daily', () => {
  const sources = /^param enrichmentSources = '([^']*)'$/m.exec(TEST_PARAMS)?.[1].split(',') ?? [];
  assert.ok(sources.includes('core'), 'a live run of an unlisted source stops with skipped:disabled');
  const secrets = /^param optionalSecretNames = \[\n([\s\S]*?)^\]/m.exec(TEST_PARAMS)?.[1] ?? '';
  assert.match(secrets, /^\s+'core-client-secret'$/m, 'an unnamed secret deploys CORE_CLIENT_SECRET blank');
  assert.match(TEST_PARAMS, /^param coreSyncSchedule = '0 45 10 \* \* \*'$/m);
});

test('no CORE value reaches prod', () => {
  assert.doesNotMatch(PROD_PARAMS, /\bcore/i, 'CORE is test only');
  for (const [file, source] of Object.entries({ MAIN, API_MODULE, OBSERVABILITY })) {
    assert.match(source, /^param coreSyncSchedule string = ''$/m, `prod takes the ${file} default`);
  }
  assert.match(API_MODULE, /^param coreClientSecretUri string = ''$/m);
  assert.match(MAIN, /^param enrichmentSources string = ''$/m);
  assert.match(MAIN, /^param optionalSecretNames array = \[\]$/m);
});

const line = (result, failures) =>
  `[sync-in] source=core mode=live result=${result} rows=28 failures=${failures} requested=24 returned=24 missing=0 unknownEagleId=0 duplicate=0 durationMs=812`;

test('demi-sync-core alerts on a day without a written run or on a failed one, only where the timer runs', () => {
  assert.match(moduleCall('observability'), /^\s+coreSyncSchedule: coreSyncSchedule$/m, 'unpassed, the alert is never created');
  const block = resourceBlock(OBSERVABILITY, 'coreSyncAlert');
  assert.match(block.split('\n')[0], /= if \(!empty\(coreSyncSchedule\)\) \{$/, 'with no timer the absence half never clears');
  assert.match(block, /^\s+name: 'demi-sync-core-\$\{environmentName\}'$/m);
  assert.match(block, /^\s+enabled: true$/m);
  assert.match(block, /^\s+actionGroups: \[ alertGroup\.id \]$/m);
  assert.match(block, /evaluationFrequency: 'PT1H'\n\s+windowSize: 'P2D'/,
    'Azure takes no 26-hour window: P2D is the next size up, and the query narrows it');
  assert.match(block, /^\s+scopes: \[ workspace\.id \]$/m);
  assert.match(block, /^\s+timeAggregation: 'Count'\n\s+operator: 'GreaterThan'\n\s+threshold: 0$/m,
    'the query returns one row per problem, two at most, so any row must fire');
  assert.match(block, /^\s+numberOfEvaluationPeriods: 1\n\s+minFailingPeriodsToAlert: 1$/m, 'the first bad check must fire');

  const query = /query: '''\n([\s\S]+?)\n'''/.exec(block)?.[1];
  assert.ok(query, 'the rule declares no query');
  assert.match(query, /^let span = 26h;$/m, 'one daily run plus slack for a late one');
  assert.match(query, /^let core = AppTraces \| where TimeGenerated > ago\(span\) and /m);
  assert.match(query, /^union absent, failing$/m, 'a half left out of the union never alerts');

  const [scope, written] = [...query.matchAll(/Message startswith "([^"]+)"/g)].map(m => m[1]);
  assert.ok(line('failed', 1).startsWith(scope), 'the failure half must see a failed run');
  assert.ok(line('written', 0).startsWith(written), 'the absence half must see a good run');
  for (const result of ['skipped:disabled', 'failed']) {
    assert.ok(!line(result, 0).startsWith(written), `${result} must not count as a good run`);
  }
  assert.match(query, /^let absent = core \| .*\| summarize n = count\(\) \| where n == 0 \|/m);
  const failures = /extract\("([^"]+)", 1, Message\)/.exec(query)?.[1];
  assert.strictEqual(new RegExp(failures).exec(line('failed', 1))?.[1], '1', 'the count read must be failures');
  assert.match(query, /^let failing = core \| .*\| where failures > 0 \| summarize n = count\(\) \| where n > 0 \|/m);
});
