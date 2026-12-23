'use strict';

// The archive's grants all compile whatever their scope or condition, so who can write and delete is
// checked here.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { resourceBlock, withoutLineComments } = require('../helpers/bicep-resource');

const read = (...parts) => withoutLineComments(fs.readFileSync(path.join(__dirname, '..', '..', 'azure', ...parts), 'utf8'));
const MODULE = read('modules', 'document-backup.bicep');
const BLOBS = 'Microsoft.Storage/storageAccounts/blobServices/containers/blobs';
const CONTRIBUTOR = /roleDefinitionId: subscriptionResourceId\('Microsoft\.Authorization\/roleDefinitions', blobDataContributorRoleId\)/;

const sweepGrant = () => resourceBlock(MODULE, 'sweepGrant');

/** The lines of `var sweepCondition = join([...], '\n')` as Azure receives them, `${originalsContainer.name}` resolved. */
function sweepCondition() {
  const body = /^var sweepCondition = join\(\[\n([\s\S]*?)\n\], '\\n'\)$/m.exec(MODULE);
  assert.ok(body, 'sweepCondition is a join() of string lines');
  const originals = /^ {2}name: '([^']*)'$/m.exec(resourceBlock(MODULE, 'originalsContainer'))[1];
  return body[1].split('\n').map((line) => line.trim().replace(/^'|'$/g, '').replace(/\\'/g, "'").trim()
    .replace('${originalsContainer.name}', originals));
}

test('the sweep identity has the name main.bicep reads it by', () => {
  assert.match(resourceBlock(MODULE, 'sweepIdentity'), /^ {2}name: 'eagle-backup-sweep-\$\{environmentName\}'$/m);
});

test('the sweep grant is Data Contributor on originals only, behind grantSweepWriter', () => {
  assert.match(sweepGrant(), /= if \(grantSweepWriter\) \{/);
  assert.match(sweepGrant(), /^ {2}scope: originalsContainer$/m);
  assert.match(sweepGrant(), CONTRIBUTOR);
  assert.match(sweepGrant(), /principalId: sweepIdentity\.properties\.principalId/);
  assert.strictEqual(MODULE.match(/principalId: sweepIdentity\./g).length, 1,
    'no second grant: the sweep has no role on manifests or restore');
});

// Retention stops delete only for retentionDays; after that this condition is all that refuses it.
test('the sweep grant carries a condition that refuses blob delete in originals', () => {
  assert.match(sweepGrant(), /^ {4}condition: sweepCondition$/m);
  assert.match(sweepGrant(), /^ {4}conditionVersion: '2\.0'$/m);
  assert.deepStrictEqual(sweepCondition(), [
    '(',
    '(',
    `!(ActionMatches{'${BLOBS}/delete'})`,
    ')',
    'OR',
    '(',
    "@Resource[Microsoft.Storage/storageAccounts/blobServices/containers:name] StringNotEquals 'originals'",
    ')',
    ')',
  ]);
});

for (const env of ['test', 'prod']) {
  test(`${env} turns the sweep grant on`, () => {
    assert.match(read(`document-backup.${env}.bicepparam`), /^param grantSweepWriter = true$/m);
  });
}

test('the copy-run writer keeps its three container grants behind grantWriter', () => {
  const start = MODULE.indexOf('resource writerGrants ');
  const grants = MODULE.slice(start, MODULE.indexOf('\n]', start));
  assert.match(MODULE, /^var writerContainers = \['originals', 'manifests', 'restore'\]$/m);
  assert.match(grants, /for \(name, i\) in writerContainers: if \(grantWriter\) \{/);
  assert.match(grants, /scope: writerScopes\[i\]/);
  assert.match(grants, CONTRIBUTOR);
  assert.match(grants, /principalId: writerIdentity\.properties\.principalId/);
  assert.doesNotMatch(grants, /condition:/);
});
