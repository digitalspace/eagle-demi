'use strict';

// Defender off, a private-only endpoint or a missing grant all still compile, so the documents
// account's settings are checked here.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { resourceBlock, withoutLineComments } = require('../helpers/bicep-resource');

const MODULE = withoutLineComments(
  fs.readFileSync(path.join(__dirname, '..', '..', 'azure', 'modules', 'document-storage.bicep'), 'utf8')
);
const ACCOUNT = resourceBlock(MODULE, 'documentStorage');
const DEFENDER = resourceBlock(MODULE, 'defenderForStorage');

const BLOB_DATA_CONTRIBUTOR = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe';
const BLOB_DELEGATOR = 'db58b8e5-c6ad-4a2a-8342-4190687cbf4a';

/** The string value of `var <name> = '...'` in the module. */
function moduleString(name) {
  const m = new RegExp(`^var ${name} = '([^']*)'$`, 'm').exec(MODULE);
  assert.ok(m, `var ${name} is a string literal`);
  return m[1];
}

/** Scope, role id and principal of a role assignment, with the role var resolved. */
function grant(symbol) {
  const block = resourceBlock(MODULE, symbol);
  const scope = /^ {2}scope: (\w+)$/m.exec(block);
  const role = /'Microsoft\.Authorization\/roleDefinitions', (\w+)/.exec(block);
  const principal = /principalId: (\w+)/.exec(block);
  assert.ok(scope && role && principal, `${symbol} has scope, role and principal`);
  return { scope: scope[1], roleId: moduleString(role[1]), principal: principal[1] };
}

test('Defender scans every upload and tags the result', async (t) => {
  await t.test('is on for this account and overrides the subscription plan', () => {
    assert.match(DEFENDER, /scope: documentStorage\n/);
    assert.match(DEFENDER, /properties: \{\n {4}isEnabled: true\n/);
    assert.match(DEFENDER, /overrideSubscriptionLevelSettings: true/);
  });

  await t.test('scans on upload under the cap param', () => {
    assert.match(DEFENDER, /onUpload: \{\n {8}isEnabled: true\n {8}capGBPerMonth: capGBPerMonth\n/);
  });

  await t.test('writes the scan result as a blob index tag', () => {
    assert.match(DEFENDER, /blobScanResultsOptions: 'BlobIndexTags'/);
  });

  await t.test('excludes only the sync-state container, never the documents one', () => {
    assert.match(DEFENDER, /excludeBlobsWithPrefix: \[ syncStateContainerName \]/);
  });
});

test('the account is ZRS by default and Hot', () => {
  assert.match(MODULE, /^param redundancy string = 'ZRS'$/m);
  assert.match(ACCOUNT, /sku: \{\n {4}name: 'Standard_\$\{redundancy\}'\n/);
  assert.match(ACCOUNT, /accessTier: 'Hot'\n/);
});

test('versioning is on and previous versions expire after 60 days', () => {
  assert.match(resourceBlock(MODULE, 'blobService'), /isVersioningEnabled: true\n/);
  assert.match(
    resourceBlock(MODULE, 'lifecycle'),
    /version: \{\n {16}delete: \{\n {18}daysAfterCreationGreaterThan: 60\n/
  );
});

test('SAS links reach the public endpoint with no key and no anonymous read', () => {
  assert.match(ACCOUNT, /publicNetworkAccess: 'Enabled'\n/);
  assert.match(ACCOUNT, /defaultAction: 'Allow'\n/);
  assert.match(ACCOUNT, /allowSharedKeyAccess: false\n/);
  assert.match(ACCOUNT, /allowBlobPublicAccess: false\n/);
  assert.match(resourceBlock(MODULE, 'privateEndpoint'), /privateLinkServiceId: documentStorage\.id\n/);
});

test('the API identity holds Delegator on the account, so download links can be signed', () => {
  assert.deepStrictEqual(grant('apiBlobDelegator'), {
    scope: 'documentStorage', roleId: BLOB_DELEGATOR, principal: 'apiPrincipalId'
  });
});

test('sync-state-<env> exists and the API identity can write it', () => {
  assert.strictEqual(moduleString('syncStateContainerName'), 'sync-state-${environmentName}');
  const container = resourceBlock(MODULE, 'syncStateContainer');
  assert.match(container, /parent: blobService\n {2}name: syncStateContainerName\n/);
  assert.match(container, /publicAccess: 'None'/);
  assert.deepStrictEqual(grant('apiSyncStateContributor'), {
    scope: 'syncStateContainer', roleId: BLOB_DATA_CONTRIBUTOR, principal: 'apiPrincipalId'
  });
  assert.match(MODULE, /^output syncStateContainerName string = syncStateContainer\.name$/m);
});
