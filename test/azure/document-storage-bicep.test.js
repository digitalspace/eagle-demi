'use strict';

// Defender off, a private-only endpoint or a missing grant all still compile, so the documents
// account's settings are checked here.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { resourceBlock, withoutLineComments } = require('../helpers/bicep-resource');
const { moduleBlock } = require('../helpers/bicep-module');

const readCode = (file) => withoutLineComments(fs.readFileSync(path.join(__dirname, '..', '..', file), 'utf8'));
const MODULE = readCode('azure/modules/document-storage.bicep');
const MAIN = readCode('azure/main.bicep');
const STORAGE_CALL = moduleBlock(MAIN, './modules/document-storage.bicep');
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

  await t.test('main.bicep passes the documents cap, not the intake one', () => {
    assert.match(STORAGE_CALL, /^\s+capGBPerMonth: documentCapGBPerMonth$/m);
  });

  await t.test('writes the scan result as a blob index tag', () => {
    assert.match(DEFENDER, /blobScanResultsOptions: 'BlobIndexTags'/);
  });

  await t.test('excludes only the sync-state container, never the documents one', () => {
    assert.match(DEFENDER, /excludeBlobsWithPrefix: \[ syncStateContainerName \]/);
  });
});

test('the account is ZRS and Hot', () => {
  assert.match(ACCOUNT, /sku: \{\n {4}name: 'Standard_ZRS'\n/);
  assert.match(ACCOUNT, /accessTier: 'Hot'\n/);
});

test('versioning is on', () => {
  assert.match(resourceBlock(MODULE, 'blobService'), /isVersioningEnabled: true\n/);
});

test('the only lifecycle rule deletes previous versions of zips and nothing else', () => {
  assert.strictEqual((MODULE.match(/managementPolicies@/g) || []).length, 1, 'one management policy');
  const policy = resourceBlock(MODULE, 'storageLifecycle');
  const lines = (re) => [...policy.matchAll(re)].map((m) => m[1]);
  assert.match(policy, /^\s+parent: documentStorage$/m);
  // Every rule needs a name, so the names list shows a second rule even one with no prefixMatch.
  assert.deepStrictEqual(lines(/^\s+name: (.*)$/gm), ["'default'", "'zip-versions-expiry'"]);
  assert.deepStrictEqual(lines(/^\s+enabled: (.*)$/gm), ['true']);
  assert.deepStrictEqual(lines(/^\s+prefixMatch: (.*)$/gm), ["['${documentsContainer.name}/zips/']"]);
  assert.match(policy, /version: \{\s+delete: \{\s+daysAfterCreationGreaterThan: 1\s+\}/);
  assert.deepStrictEqual(lines(/^\s+(daysAfter\w+: .*)$/gm), ['daysAfterCreationGreaterThan: 1']);
  assert.doesNotMatch(policy, /baseBlob|snapshot/);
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
  assert.match(MODULE, /^ {2}syncState: 'sync-state-\$\{env\}'$/m);
  assert.match(MODULE, /^var syncStateContainerName = names\.syncState$/m);
  const container = resourceBlock(MODULE, 'syncStateContainer');
  assert.match(container, /parent: blobService\n {2}name: syncStateContainerName\n/);
  assert.match(container, /publicAccess: 'None'/);
  assert.deepStrictEqual(grant('apiSyncStateContributor'), {
    scope: 'syncStateContainer', roleId: BLOB_DATA_CONTRIBUTOR, principal: 'apiPrincipalId'
  });
  assert.match(MODULE, /^output syncStateContainerName string = syncStateContainer\.name$/m);
});

// main.bicep names the account in AZURE_STORAGE_ACCOUNT on runs that skip this module, so a different
// seed points the API at an account that does not exist.
test('main.bicep derives the account name from the same seed as the module', () => {
  const seed = (src, symbol) => new RegExp(`^var ${symbol} = documentStorageNames\\((.+)\\)$`, 'm').exec(src)?.[1];
  assert.ok(seed(MODULE, 'names'), 'the module names its account with documentStorageNames');
  assert.strictEqual(seed(MAIN, 'documentNames'), seed(MODULE, 'names'));
});
