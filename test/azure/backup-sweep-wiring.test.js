'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { withoutLineComments } = require('../helpers/bicep-resource');
const { moduleBlock, settingValue, stringParam } = require('../helpers/bicep-module');
const { summaryLine } = require('../../src/jobs/backup-sweep');

const ROOT = path.join(__dirname, '..', '..');
const readCode = (file) => withoutLineComments(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const MAIN = readCode('azure/main.bicep');
const API_MODULE = readCode('azure/modules/api-function-flex.bicep');
const OBSERVABILITY = readCode('azure/modules/observability.bicep');
const TEST_PARAMS = readCode('azure/main.test.bicepparam');
const PROD_PARAMS = readCode('azure/main.prod.bicepparam');
const API_CALL = moduleBlock(MAIN, './modules/api-function-flex.bicep');
const OBSERVABILITY_CALL = moduleBlock(MAIN, './modules/observability.bicep');

// A second identity writes missing originals into the archive. With the schedule empty the lookup
// must not run, because it fails a deploy where the identity does not exist.
test('an empty backup sweep schedule looks up no identity, attaches none and sets no sweep setting', () => {
  assert.match(MAIN, /^param backupSweepSchedule string = ''$/m, 'the sweep must be off unless a param file turns it on');
  assert.match(MAIN,
    /^resource backupSweepIdentityExisting '[^']+' existing = if \(!empty\(backupSweepSchedule\)\) \{\n\s+name: 'eagle-backup-sweep-\$\{environmentName\}'$/m,
    'an ungated lookup fails every deploy in an environment without the sweep identity');
  assert.match(MAIN, /^var backupSweepIdentityId = empty\(backupSweepSchedule\) \? '' : backupSweepIdentityExisting!\.id$/m);
  assert.match(MAIN, /^var backupSweepIdentityClientId = empty\(backupSweepSchedule\) \? '' : backupSweepIdentityExisting!\.properties\.clientId$/m);
  assert.match(API_CALL, /^\s+backupSweepIdentityId: backupSweepIdentityId$/m);
  assert.match(API_CALL, /^\s+backupSweepSchedule: backupSweepSchedule$/m);
  assert.match(API_CALL, /^\s+backupSweepFullSchedule: empty\(backupSweepSchedule\) \? '' : backupSweepFullSchedule$/m,
    'the full pass alone would run with no sweep identity attached');
  assert.match(API_MODULE, /^\s+empty\(backupSweepIdentityId\) \? \{\} : \{ '\$\{backupSweepIdentityId\}': \{\} \}$/m,
    'the sweep identity is attached through the identity union only when its id is set');
  assert.strictEqual(settingValue(API_MODULE, 'BACKUP_SWEEP_SCHEDULE'), 'backupSweepSchedule');
  assert.strictEqual(settingValue(API_MODULE, 'BACKUP_SWEEP_FULL_SCHEDULE'), 'backupSweepFullSchedule');
});

// backup-originals.js swaps BACKUP_CLIENT_ID in for blob calls only. The app's own credential, and
// with it Cosmos and every other read, must stay on demi-identity.
test('BACKUP_CLIENT_ID is the sweep identity and AZURE_CLIENT_ID stays the API identity', () => {
  assert.match(API_CALL, /^\s+backupSweepIdentityClientId: backupSweepIdentityClientId$/m);
  assert.strictEqual(settingValue(API_MODULE, 'BACKUP_CLIENT_ID'), 'backupSweepIdentityClientId');
  assert.strictEqual(settingValue(API_MODULE, 'AZURE_CLIENT_ID'), 'identityClientId');
  assert.match(API_CALL, /^\s+identityClientId: identityClientId$/m);
});

for (const [envName, params] of [['test', TEST_PARAMS], ['prod', PROD_PARAMS]]) {
  test(`${envName} runs the backup sweep every 5 minutes and the full pass nightly`, () => {
    assert.strictEqual(stringParam(params, 'backupSweepSchedule'), '0 */5 * * * *');
    assert.strictEqual(stringParam(params, 'backupSweepFullSchedule'), '0 30 3 * * *');
  });
}

const BACKUP_SWEEP_ALERT = OBSERVABILITY.split(/^resource /m)
  .find(b => b.includes("name: 'demi-backup-sweep-${environmentName}'"));
const BACKUP_SWEEP_QUERY = /query: '''\n([\s\S]+?)'''/.exec(BACKUP_SWEEP_ALERT ?? '')?.[1] ?? '';

test('the backup sweep alert deploys only where the sweep timer runs', () => {
  assert.ok(BACKUP_SWEEP_ALERT, 'no demi-backup-sweep rule in observability.bicep');
  assert.match(BACKUP_SWEEP_ALERT, /= if \(!empty\(backupSweepSchedule\)\) \{/,
    'an env with no sweep would get an absence alert that never clears');
  assert.match(OBSERVABILITY_CALL, /^\s+backupSweepSchedule: backupSweepSchedule$/m,
    'unwired, the module default is empty and no environment gets the alert');
  assert.match(BACKUP_SWEEP_ALERT, /actionGroups: \[ alertGroup\.id \]/);
});

// A summaryLine wording change would leave the rule finding nothing: the absence half then fires forever.
test('the backup sweep alert fires on failed copies and on 3 hours with no summary line', () => {
  const lineWith = failed => summaryLine({
    pass: 'recent', rows: 7, keys: 6, deferred: 3, copied: 1, present: 4, held: 0, missingInSource: 0, mismatch: 0, failed
  });
  const extract = new RegExp(/extract\("([^"]+)", 1, Message\)/.exec(BACKUP_SWEEP_QUERY)?.[1]);
  assert.strictEqual(/^let span = (\S+);$/m.exec(BACKUP_SWEEP_QUERY)?.[1], '3h');
  assert.ok(lineWith(2).startsWith(/startswith "([^"]+)"/.exec(BACKUP_SWEEP_QUERY)?.[1]),
    'the rule must read the lines the sweep writes');
  assert.strictEqual(extract.exec(lineWith(2))?.[1], '2', 'the extracted group must be the failed count');
  assert.strictEqual(extract.exec(lineWith(0))?.[1], '0', 'a clean run must read 0, not drop out as no summary');
  assert.match(BACKUP_SWEEP_QUERY, /\| where failures > 0 \|/);
  assert.match(BACKUP_SWEEP_QUERY, /^let absent = sweep \| summarize n = count\(\) \| where n == 0 /m);
  assert.match(BACKUP_SWEEP_QUERY, /^union absent, failing$/m,
    'drop absent and silence never alerts, drop failing and failures never do');
});
