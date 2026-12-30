'use strict';

// A wrong scan cap, a dropped filter or a lost tag-write deny all still compile, so the intake
// account's Defender settings are checked here.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { resourceBlock, withoutLineComments } = require('../helpers/bicep-resource');

const ROOT = path.join(__dirname, '..', '..');
const read = (file, marker) => withoutLineComments(fs.readFileSync(path.join(ROOT, file), 'utf8'), marker);
const MODULE = read('azure/modules/document-intake.bicep');
const MAIN = read('azure/main.bicep');
const API_MODULE = read('azure/modules/api-function-flex.bicep');
const TEST_PARAMS = read('azure/main.test.bicepparam');
const PROD_PARAMS = read('azure/main.prod.bicepparam');
const PREFLIGHT = read('scripts/infra-preflight.sh', '#');
const COSMOS_MODULE = read('azure/modules/cosmos-nosql.bicep');
const BLOBS = 'Microsoft.Storage/storageAccounts/blobServices/containers/blobs';
const CONTAINER = '@Resource[Microsoft.Storage/storageAccounts/blobServices/containers:name]';

const DEFENDER = resourceBlock(MODULE, 'defenderForStorage');

/** The string value of `var <name> = '...'` in the module. */
function moduleString(name) {
  const m = new RegExp(`^var ${name} = '([^']*)'$`, 'm').exec(MODULE);
  assert.ok(m, `var ${name} is a string literal`);
  return m[1];
}

/** A container var resolved through the exported intakeContainers object. */
function containerName(name) {
  const key = new RegExp(`^var ${name} = intakeContainers\\.(\\w+)$`, 'm').exec(MODULE);
  assert.ok(key, `var ${name} reads intakeContainers`);
  const value = new RegExp(`^ {2}${key[1]}: '([^']*)'$`, 'm').exec(MODULE);
  assert.ok(value, `intakeContainers.${key[1]} is declared`);
  return value[1];
}

/** The lines of `var <name> = join([...], '\n')`, unquoted; a bare var name on a line expands to that var's lines. */
function conditionLines(name) {
  const body = new RegExp(`^var ${name} = join\\(\\[\\n([\\s\\S]*?)\\n\\], '\\\\n'\\)$`, 'm').exec(MODULE);
  assert.ok(body, `${name} is a join() of string lines`);
  return body[1].split('\n').flatMap((line) => {
    const trimmed = line.trim();
    return /^\w+$/.test(trimmed)
      ? conditionLines(trimmed)
      : [trimmed.replace(/^'|'$/g, '').replace(/\\'/g, "'")];
  });
}

/**
 * An ABAC condition var as Azure receives it, with top-level `AND` lines kept on their own line.
 * Each `${var}` is resolved from the module, so a container swap shows up.
 */
function conditionText(name) {
  const vars = {
    blobsAction: moduleString('blobsAction'),
    containerNameAttr: moduleString('containerNameAttr'),
    scanResultTag: moduleString('scanResultTag'),
    incomingContainer: containerName('incomingContainer'),
    quarantineContainer: containerName('quarantineContainer'),
    deadletterContainer: containerName('deadletterContainer')
  };
  return conditionLines(name).join('\n').replace(/\$\{(\w+)\}/g, (_, v) => {
    assert.ok(v in vars, `condition var ${v} is resolved by the test`);
    return vars[v];
  });
}

const collapse = (text) => text.replace(/\s+/g, ' ').trim();

/** The API identity's condition split into its top-level AND clauses, whitespace collapsed. */
function apiConditionClauses() {
  return conditionText('apiCondition').split('\nAND\n').map(collapse);
}

test('Defender settings match the intake plan table', async (t) => {
  await t.test('uses the stable 2025-06-01 API on the intake account', () => {
    assert.match(DEFENDER, /'Microsoft\.Security\/defenderForStorageSettings@2025-06-01'/);
    assert.match(DEFENDER, /name: 'current'/);
    assert.match(DEFENDER, /scope: intakeStorage\n/);
  });

  await t.test('is on and overrides the subscription plan', () => {
    assert.match(DEFENDER, /properties: \{\n {4}isEnabled: true\n/);
    assert.match(DEFENDER, /overrideSubscriptionLevelSettings: true/);
  });

  await t.test('scans on upload under the per-environment cap', () => {
    assert.match(DEFENDER, /onUpload: \{\n {8}isEnabled: true\n {8}capGBPerMonth: capGBPerMonth\n/);
  });

  await t.test('skips quarantine and deadletter, so copies are not scanned again', () => {
    assert.match(DEFENDER, /excludeBlobsWithPrefix: \[ quarantineContainer, deadletterContainer \]/);
    assert.match(MODULE, /quarantine: 'quarantine'\n {2}deadletter: 'deadletter'\n/);
  });

  await t.test('skips files over 2 GB', () => {
    assert.match(DEFENDER, /excludeBlobsLargerThan: 2147483648\n/);
  });

  await t.test('writes the result as a blob index tag, which the sweep and the ABAC condition read', () => {
    assert.match(DEFENDER, /blobScanResultsOptions: 'BlobIndexTags'/);
    assert.match(MODULE, /var scanResultTag = 'Malware Scanning scan result'/);
    assert.match(MODULE, /tags:\$\{scanResultTag\}<\$key_case_sensitive\$>\] StringEquals \\'No threats found\\'/);
  });

  await t.test('leaves sensitive data discovery off', () => {
    assert.match(DEFENDER, /sensitiveDataDiscovery: \{\n {6}isEnabled: false\n/);
  });
});

// Policy Deny-PublicPaaSEndpoints refuses a public custom topic, and Defender cannot deliver to a private one.
test('the module declares no Event Grid resource; the sweep polls the tag instead', () => {
  // Covers Microsoft.EventGrid/* and Defender's topic property.
  assert.doesNotMatch(MODULE, /EventGrid/);
});

test('the cap is 5 GB on test and 25 GB on prod', () => {
  assert.match(TEST_PARAMS, /^param intakeCapGBPerMonth = 5$/m);
  assert.match(PROD_PARAMS, /^param intakeCapGBPerMonth = 25$/m);
  assert.match(MAIN, /^\s+capGBPerMonth: intakeCapGBPerMonth$/m);
});

test('intake is on in both', () => {
  assert.match(TEST_PARAMS, /^param deployDocumentIntake = true$/m);
  assert.match(PROD_PARAMS, /^param deployDocumentIntake = true$/m);
  assert.match(MAIN,
    /^module documentIntake '\.\/modules\/document-intake\.bicep' = if \(deployFoundation && deployDocumentIntake\) \{$/m);
});

/** A top-level module call's body, up to its closing brace at column 0. */
function moduleCall(source, symbol) {
  const start = source.indexOf(`module ${symbol} `);
  assert.ok(start >= 0, `module ${symbol} is declared`);
  return source.slice(start, source.indexOf('\n}', start));
}

const subnet = (name) => '/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3/resourceGroups/c4b0a8-test-networking' +
  `/providers/Microsoft.Network/virtualNetworks/c4b0a8-test-vwan-spoke/subnets/${name}`;

// The shared endpoint subnet on test is full; moving the shared param would move four live endpoints.
test('the intake, documents and map endpoints have their own subnets and no other endpoint moves', async (t) => {
  await t.test('test puts the intake endpoint on the privateEndpoint subnet', () => {
    assert.ok(TEST_PARAMS.includes(`param intakePrivateEndpointSubnetId = '${subnet('privateEndpoint')}'\n`));
    assert.ok(TEST_PARAMS.includes(`param privateEndpointSubnetId = '${subnet('c4b0a8-test-cond-ext-pe-subnet')}'\n`));
  });

  await t.test('test puts the documents endpoint on snet-demi-pe-test', () => {
    assert.ok(TEST_PARAMS.includes(`param documentPrivateEndpointSubnetId = '${subnet('snet-demi-pe-test')}'\n`));
  });

  await t.test('an empty intake subnet falls back to the shared one', () => {
    assert.match(moduleCall(MAIN, 'documentIntake'),
      /^\s+peSubnetId: empty\(intakePrivateEndpointSubnetId\) \? privateEndpointSubnetId : intakePrivateEndpointSubnetId$/m);
  });

  await t.test('an empty documents subnet falls back to the shared one', () => {
    assert.match(moduleCall(MAIN, 'documentStorage'),
      /^\s+peSubnetId: empty\(documentPrivateEndpointSubnetId\) \? privateEndpointSubnetId : documentPrivateEndpointSubnetId$/m);
  });

  await t.test('prod sets no documents subnet', () => {
    assert.doesNotMatch(PROD_PARAMS, /^param documentPrivateEndpointSubnetId\b/m);
  });

  // Exempt by module, not by param name, so a new module that borrows an own-subnet param lands here.
  await t.test('every other endpoint still reads privateEndpointSubnetId', () => {
    const ownSubnet = ['documentIntake', 'documentStorage', 'mapStore'];
    const others = [...MAIN.matchAll(/^module (\w+) /gm)].map((m) => m[1])
      .filter((symbol) => !ownSubnet.includes(symbol))
      .map((symbol) => /^\s+peSubnetId: (.+)$/m.exec(moduleCall(MAIN, symbol))?.[1])
      .filter(Boolean);
    assert.deepStrictEqual(others, [
      'privateEndpointSubnetId', 'privateEndpointSubnetId', 'privateEndpointSubnetId',
      "deployFoundryPrivateEndpoint ? privateEndpointSubnetId : ''"
    ]);
  });
});

// eagle-admin and eagle-centre PUT the bytes from their own origins; a missing origin fails in the browser, not the deploy.
test('intake CORS admits the DEMI frontend, eagle-admin and, on test, eagle-centre', () => {
  assert.match(moduleCall(MAIN, 'documentIntake'), /^\s+allowedOrigins: union\(frontendHostNames, intakeUploadOrigins\)$/m);
  assert.match(TEST_PARAMS,
    /^param intakeUploadOrigins = \[\n\s+'test\.projects\.eao\.gov\.bc\.ca'\n\s+replace\(centreTestSite, 'https:\/\/', ''\)\n\]$/m);
  assert.match(PROD_PARAMS, /^param intakeUploadOrigins = \[\n\s+'projects\.eao\.gov\.bc\.ca'\n\]$/m);
});

// Local eagle-admin dev servers upload to test; a local origin on prod would open it to any localhost page.
test('intake CORS admits local dev origins on test only', async (t) => {
  await t.test('the module adds extraOrigins as given, without an https:// prefix', () => {
    assert.match(MODULE, /^var corsOrigins = concat\(map\(allowedOrigins, h => 'https:\/\/\$\{h\}'\), extraOrigins\)$/m);
    assert.match(resourceBlock(MODULE, 'blobService'), /corsRules: empty\(corsOrigins\) \? \[\] : \[\n\s+\{\n\s+allowedOrigins: corsOrigins$/m);
  });

  await t.test('main.bicep drops intakeDevOrigins on prod', () => {
    assert.match(moduleCall(MAIN, 'documentIntake'), /^\s+extraOrigins: environmentName == 'prod' \? \[\] : intakeDevOrigins$/m);
  });

  await t.test('test allows the local eagle-admin dev server', () => {
    assert.match(TEST_PARAMS, /^param intakeDevOrigins = \[\n\s+'http:\/\/localhost:4200'\n\]$/m);
  });

  await t.test('prod sets no local origin', () => {
    assert.match(PROD_PARAMS, /^param intakeDevOrigins = \[\]$/m);
    assert.doesNotMatch(PROD_PARAMS, /localhost|127\.0\.0\.1/);
  });
});

// eagle-edge derives the same host from the naming rule for the eagle-admin CSP.
test('main.bicep outputs the intake blob host from the account name', () => {
  assert.match(MAIN,
    /^output intakeBlobHost string = deployDocumentIntake \? '\$\{intakeStorageAccountName\}\.blob\.\$\{environment\(\)\.suffixes\.storage\}' : ''$/m);
});

test('the extraction queues and setting', async (t) => {
  await t.test('the API module declares the queue and its poison queue from one param', () => {
    assert.match(resourceBlock(API_MODULE, 'extractionQueueResource'), /= if \(!empty\(extractionQueue\)\) \{\n\s+parent: queueService\n\s+name: extractionQueue$/m);
    assert.match(resourceBlock(API_MODULE, 'extractionPoison'), /= if \(!empty\(extractionQueue\)\) \{\n\s+parent: queueService\n\s+name: '\$\{extractionQueue\}-poison'$/m);
    assert.match(resourceBlock(API_MODULE, 'queueService'), /\|\| !empty\(extractionQueue\)\) \{/);
  });

  // appSettings is a whole-collection PUT: an undeclared setting is deleted by the next deploy.
  await t.test('the API app reads the same queue name', () => {
    assert.match(API_MODULE, /name: 'EXTRACTION_QUEUE'\n\s+value: extractionQueue\n/);
    assert.match(moduleCall(MAIN, 'apiFunctionFlex'), /^\s+extractionQueue: extractionQueue$/m);
  });

  await t.test('test names the queue and prod names none', () => {
    assert.match(TEST_PARAMS, /^param extractionQueue = 'extract'$/m);
    assert.match(PROD_PARAMS, /^param extractionQueue = ''$/m);
  });
});

test('the extraction job module call', async (t) => {
  const call = moduleCall(MAIN, 'extractionJob');

  // The module grants a role on the secret itself, which fails when the vault lacks it.
  await t.test('deploys only with the vault key named, a subnet, an image and the queue', () => {
    assert.match(MAIN, /^var extractionJobApiKeySecretName = 'extraction-job-api-key'$/m);
    const gate = /^var deployExtractionJobApp = (.+)$/m.exec(MAIN);
    assert.ok(gate, 'deployExtractionJobApp is declared');
    for (const part of ['deployExtractionJob', '!empty(apiFlexSubnetId)', '!empty(extractionQueue)', '!empty(extractSubnetId)',
      '!empty(extractionJobImage)', 'contains(optionalSecretNames, extractionJobApiKeySecretName)']) {
      assert.ok(gate[1].split(' && ').includes(part), `gate has ${part}`);
    }
    assert.match(call, /^module extractionJob '\.\/modules\/extraction-job\.bicep' = if \(deployExtractionJobApp\) \{$/m);
    assert.match(call, /^\s+apiKeySecretName: extractionJobApiKeySecretName$/m);
  });

  // Reading the API module's outputs also orders the job after the queues it is granted on.
  await t.test('works the queues the API module declares, on the API host account', () => {
    assert.match(call, /^\s+queueAccountName: apiFunctionFlex!\.outputs\.storageAccountName$/m);
    assert.match(call, /^\s+queueName: extractionQueue$/m);
    assert.match(call, /^\s+poisonQueueName: '\$\{extractionQueue\}-poison'$/m);
    assert.match(call, /^\s+demiApiUrl: 'https:\/\/\$\{apiFunctionFlex!\.outputs\.apiFunctionAppHostName\}\/api'$/m);
    assert.match(call, /^\s+appInsightsConnectionString: appInsightsConnectionString$/m);
  });

  await t.test('test names the key and the new subnet, pins the image by digest, and leaves GPU unset', () => {
    assert.match(TEST_PARAMS, /^\s+'extraction-job-api-key'$/m);
    assert.match(TEST_PARAMS, /^param deployExtractionJob = bool\(readEnvironmentVariable\('DEPLOY_EXTRACTION_JOB', 'true'\)\)$/m);
    assert.ok(TEST_PARAMS.includes(`param extractSubnetId = '${subnet('snet-demi-extract-test')}'\n`));
    // A tag can move under a deployed job; only a digest names the exact image.
    assert.match(TEST_PARAMS, /^param extractionJobImage = 'ghcr\.io\/digitalspace\/eagle-demi\/extraction-job@sha256:[0-9a-f]{64}'$/m);
    assert.doesNotMatch(MAIN + TEST_PARAMS, /deployExtractionGpu/);
  });

  await t.test('prod sets no subnet and no image', () => {
    assert.match(PROD_PARAMS, /^param extractSubnetId = ''$/m);
    assert.match(PROD_PARAMS, /^param extractionJobImage = ''$/m);
    assert.doesNotMatch(PROD_PARAMS, /extraction-job-api-key/);
  });
});

test('the extraction budget counts the job resources only', async (t) => {
  const BUDGET = read('azure/modules/cost-budget.bicep');
  const budget = resourceBlock(BUDGET, 'costBudget');

  // Without the filter a second budget covers the whole group and alerts on every other resource.
  await t.test('cost-budget.bicep filters on resource id only when ids are given', () => {
    assert.match(BUDGET, /^param resourceIds array = \[\]$/m);
    assert.match(budget, /properties: union\(empty\(resourceIds\) \? \{\} : \{\n\s+filter: \{\n\s+dimensions: \{\n\s+name: 'ResourceId'\n\s+operator: 'In'\n\s+values: resourceIds\n/);
  });

  // The app reads the whole-group budget by name as BUDGET_NAME.
  await t.test('the whole-group budget keeps its name and passes no filter', () => {
    assert.match(BUDGET, /^param name string = ''$/m);
    assert.match(budget, /^\s+name: empty\(name\) \? budgetName : name$/m);
    // Four spaces: inside params, not the module's own deployment name.
    assert.doesNotMatch(moduleCall(MAIN, 'costBudget'), /^ {4}(name|resourceIds):/m);
  });

  await t.test('the job budget has its own name and lists the environment and every job', () => {
    const call = moduleCall(MAIN, 'extractionBudget');
    assert.match(call, /^module extractionBudget '\.\/modules\/cost-budget\.bicep' = if \(deployFoundation && deployExtractionJobApp\) \{$/m);
    assert.match(call, /^ {4}name: 'demi-extract-budget-\$\{environmentName\}'$/m);
    assert.match(call, /resourceId\('Microsoft\.App\/managedEnvironments', extractionJob!\.outputs\.extractEnvironmentName\)/);
    assert.match(call, /map\(extractionJob!\.outputs\.extractJobNames, n => resourceId\('Microsoft\.App\/jobs', n\)\)/);
    assert.match(call, /^\s+budgetAmount: extractionBudgetAmount$/m);
    assert.match(call, /^\s+startDate: extractionBudgetStartDate$/m);
  });

  await t.test('test sets 35 CAD and a pinned start month', () => {
    assert.match(TEST_PARAMS, /^param extractionBudgetAmount = 35$/m);
    assert.match(TEST_PARAMS, /^param extractionBudgetStartDate = '\d{4}-\d{2}-01'$/m);
  });
});

test('the intake account is keyless and uploads stay private to the account', () => {
  const account = resourceBlock(MODULE, 'intakeStorage');
  assert.match(account, /allowSharedKeyAccess: false/, 'policy Deny-Storage-Shared-Key refuses the create otherwise');
  assert.match(account, /allowBlobPublicAccess: false/);
  assert.match(account, /minimumTlsVersion: 'TLS1_2'/);
  assert.match(account, /supportsHttpsTrafficOnly: true/);
  assert.match(resourceBlock(MODULE, 'blobService'), /deleteRetentionPolicy: \{\n {6}enabled: true/);
});

// Neither Contributor nor Delegator grants blobs/tags/write, so the API identity (and any SAS it signs)
// cannot set the scan-result tag. Owner would let it mark a file clean.
test('the API identity holds only Contributor with apiCondition and Delegator, never Owner', () => {
  assert.strictEqual(moduleString('blobDelegatorRoleId'), 'db58b8e5-c6ad-4a2a-8342-4190687cbf4a');
  const grants = roleAssignments().filter(({ block }) => /principalId: apiPrincipalId\n/.test(block));
  assert.deepStrictEqual(grants.map((g) => g.symbol).sort(), ['apiBlobContributor', 'apiBlobDelegator']);
  for (const { symbol, block } of grants) {
    assert.match(block, /roleDefinitions', (blobDataContributorRoleId|blobDelegatorRoleId)\)/, symbol);
  }
  assert.match(resourceBlock(MODULE, 'apiBlobContributor'), /condition: apiCondition\n {4}conditionVersion: '2\.0'/);
});

test('the API identity ABAC condition', async (t) => {
  const clauses = apiConditionClauses();

  await t.test('has exactly two AND clauses', () => {
    assert.strictEqual(clauses.length, 2);
  });

  // Listing is excluded so the API can still enumerate incoming; the blob read itself stays gated.
  await t.test('clause 1 gates blob reads but not Blob.List', () => {
    assert.ok(clauses[0].startsWith(
      `( ( !(ActionMatches{'${BLOBS}/read'} AND NOT SubOperationMatches{'Blob.List'}) ) OR (`), clauses[0]);
  });

  await t.test('clause 1 allows a read only in incoming and only once tagged clean', () => {
    assert.ok(clauses[0].endsWith(
      `OR ( ${CONTAINER} StringEquals 'incoming' AND ` +
      `@Resource[${BLOBS}/tags:Malware Scanning scan result<$key_case_sensitive$>] StringEquals 'No threats found' ) )`),
      clauses[0]);
  });

  await t.test('clause 2 gates writes, creates and deletes', () => {
    assert.ok(clauses[1].startsWith(
      `( ( !(ActionMatches{'${BLOBS}/write'}) AND !(ActionMatches{'${BLOBS}/add/action'}) ` +
      `AND !(ActionMatches{'${BLOBS}/delete'}) ) OR (`), clauses[1]);
  });

  await t.test('clause 2 allows them only in incoming', () => {
    assert.ok(clauses[1].endsWith(`OR ( ${CONTAINER} StringEquals 'incoming' ) )`), clauses[1]);
  });

  // The quarantine copy runs as demi-intake-<env>, which is the only identity that may touch these.
  await t.test('names neither quarantine nor deadletter', () => {
    assert.doesNotMatch(clauses.join(' '), /quarantine|deadletter/);
  });
});

// demi-intake-<env> reads the tag the API identity's read gate trusts. If it could write one, a wrong
// sweep decision could mark an unscanned file clean and the API would release it.
test('demi-intake-<env> reads tags but can never write one', async (t) => {
  // The role holds only blobs/tags/read (scripts/bootstrap-infra.sh), so the grant needs no condition.
  await t.test('intakeTagReader grants the tag-read role on incoming only, with no condition', () => {
    const grant = resourceBlock(MODULE, 'intakeTagReader');
    assert.match(grant, /principalId: intakeIdentity\.properties\.principalId\n/);
    assert.match(grant, /scope: containers\[0\]\n/);
    assert.match(MODULE, /^resource containers '[^']+' = \[for name in \[incomingContainer, /m);
    assert.match(grant, /name: guid\(containers\[0\]\.id, intakeIdentity\.id, tagReaderRoleId\)\n/);
    assert.match(grant, /roleDefinitions', tagReaderRoleId\)/);
    assert.doesNotMatch(grant, /condition/);
  });

  // Owner can set tags, so a wrong sweep decision could mark a file clean.
  await t.test('no resource in the module uses Storage Blob Data Owner', () => {
    assert.doesNotMatch(MODULE, /blobDataOwnerRoleId|b7e6dc6d-f1e8-4753-8033-0f276bb0955b/);
  });

  // Reads and deletes in incoming must stay outside the clause; the copy into quarantine is its only write.
  await t.test('the Contributor grant allows writes only into quarantine', () => {
    const grant = resourceBlock(MODULE, 'intakeBlobContributor');
    assert.match(grant, /principalId: intakeIdentity\.properties\.principalId\n/);
    assert.match(grant, /condition: intakeCondition\n {4}conditionVersion: '2\.0'/);
    assert.strictEqual(collapse(conditionText('intakeCondition')),
      `( ( !(ActionMatches{'${BLOBS}/write'}) AND !(ActionMatches{'${BLOBS}/add/action'}) ) ` +
      `OR ( ${CONTAINER} StringEquals 'quarantine' ) )`);
  });
});

// Role definition ids are tenant-wide, so each environment needs its own.
test('main.bicep passes each environment its own tag-read role id', () => {
  assert.match(MODULE, /@minLength\(36\)\n@maxLength\(36\)\nparam tagReaderRoleId string\n/);
  assert.match(moduleCall(MAIN, 'documentIntake'), /^\s+tagReaderRoleId: intakeTagReaderRoleId$/m);
  const roleId = (params) => {
    const m = /^param intakeTagReaderRoleId = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'$/m.exec(params);
    assert.ok(m, 'intakeTagReaderRoleId is a GUID');
    return m[1];
  };
  assert.notStrictEqual(roleId(TEST_PARAMS), roleId(PROD_PARAMS));
});

/** Every role assignment in the module, as { symbol, block }. */
function roleAssignments() {
  return [...MODULE.matchAll(/^resource (\w+) 'Microsoft\.Authorization\/roleAssignments@/gm)]
    .map((m) => ({ symbol: m[1], block: resourceBlock(MODULE, m[1]) }));
}

/** Every role assignment in the module with the given role id var, as { symbol, condition text }. */
function conditionsForRole(roleVar) {
  return roleAssignments()
    .filter(({ block }) => block.includes(`roleDefinitions', ${roleVar})`))
    .map(({ symbol, block }) => {
      const cond = /condition: (\w+)\n/.exec(block);
      assert.ok(cond, `${symbol} carries a condition`);
      return { symbol, text: conditionText(cond[1]) };
    });
}

// Azure rejects a condition that names an action its role does not grant (InvalidRoleAssignmentCondition).
test('each role assignment condition fits its role', async (t) => {
  // Data Contributor cannot set a tag, so a tag clause on it only refuses tagless uploads and copies.
  await t.test('no Data Contributor condition names a tag write or a request tag', () => {
    assert.strictEqual(moduleString('blobDataContributorRoleId'), 'ba92f5b4-2d11-453d-a403-e96b0029c9fe');
    const grants = conditionsForRole('blobDataContributorRoleId');
    assert.deepStrictEqual(grants.map((g) => g.symbol).sort(), ['apiBlobContributor', 'intakeBlobContributor']);
    for (const { symbol, text } of grants) {
      assert.doesNotMatch(text, /blobs\/tags\/write|Blob\.Write\.WithTagHeaders|@Request\[[^\]]*\/blobs\/tags/, symbol);
    }
  });
});

// listPending filters on scanStatus and orders by createdAt; the month-to-date sum filters on scannedAt.
// The container excludes /* and Cosmos rejects an ORDER BY on a path with no range index.
test('the documents container indexes the fields the intake sweep queries', async (t) => {
  const docs = resourceBlock(COSMOS_MODULE, 'documentsContainer');
  const included = docs.slice(docs.indexOf('includedPaths:'), docs.indexOf('excludedPaths:'));
  assert.ok(included.length > 0, 'documents declares includedPaths before excludedPaths');
  for (const field of ['scanStatus', 'createdAt', 'scannedAt']) {
    await t.test(`includes /${field}/?`, () => {
      assert.match(included, new RegExp(`path: '/${field}/\\?'\n`));
    });
  }
});

test('the API app carries every intake setting and the second identity', async (t) => {
  for (const name of [
    'INTAKE_STORAGE_ACCOUNT', 'INTAKE_INCOMING_CONTAINER', 'INTAKE_QUARANTINE_CONTAINER',
    'INTAKE_QUARANTINE_CLIENT_ID', 'INTAKE_CAP_GB_PER_MONTH', 'INTAKE_SWEEP_SCHEDULE',
    'INTAKE_PENDING_TIMEOUT_HOURS'
  ]) {
    // appSettings is a whole-collection PUT: an undeclared setting is deleted by the next deploy.
    await t.test(`declares ${name}`, () => {
      assert.match(API_MODULE, new RegExp(`name: '${name}'\\n`));
    });
  }

  await t.test('sweeps every 5 minutes and times out after 6 hours', () => {
    assert.match(API_MODULE, /name: 'INTAKE_SWEEP_SCHEDULE'\n\s+value: empty\(intakeStorageAccount\) \? '' : '0 \*\/5 \* \* \* \*'\n/);
    assert.match(API_MODULE, /value: empty\(intakeStorageAccount\) \? '' : '6'/);
  });

  // The sweep prints capBytes from this, and the cap alerts compare against that value.
  await t.test('passes the same cap Defender enforces', () => {
    assert.match(API_MODULE, /value: empty\(intakeStorageAccount\) \? '' : string\(intakeCapGBPerMonth\)/);
    assert.match(MAIN, /^\s+intakeCapGBPerMonth: intakeCapGBPerMonth$/m);
  });

  // The quarantine copy picks its credential by this client id; a resource id or '' leaves it on the API identity.
  await t.test('sets INTAKE_QUARANTINE_CLIENT_ID to the intake identity client id', () => {
    assert.match(API_MODULE, /name: 'INTAKE_QUARANTINE_CLIENT_ID'\n\s+value: intakeIdentityClientId\n/);
    assert.match(MAIN, /^\s+intakeIdentityClientId: intakeIdentityClientId$/m);
    assert.match(MODULE, /^output intakeIdentityClientId string = intakeIdentity\.properties\.clientId$/m);
  });

  // Application-only runs skip the module and read the same identity back as an existing resource.
  await t.test('reads the client id, not the resource id, on runs that skip the module', () => {
    assert.match(MAIN, /^var intakeIdentityClientId = !deployDocumentIntake \? '' : \(deployFoundation \? documentIntake!\.outputs\.intakeIdentityClientId : intakeIdentityExisting!\.properties\.clientId\)$/m);
    assert.match(resourceBlock(MAIN, 'intakeIdentityExisting'), /name: 'demi-intake-\$\{environmentName\}'/);
    assert.match(resourceBlock(MODULE, 'intakeIdentity'), /name: 'demi-intake-\$\{environmentName\}'/);
  });

  // ARM reads an unconditional lookup even when the ternary skips it.
  await t.test('looks up the intake identity only on application runs with intake on', () => {
    assert.match(resourceBlock(MAIN, 'intakeIdentityExisting'), /^resource intakeIdentityExisting '[^']+' existing = if \(deployDocumentIntake && !deployFoundation\) \{$/m);
  });

  // Empty INTAKE_STORAGE_ACCOUNT leaves intakeScanSweep unregistered and uploads answer 503.
  await t.test('passes the intake account name only when intake is deployed', () => {
    assert.match(MAIN, /^\s+intakeStorageAccount: deployDocumentIntake \? intakeStorageAccountName : ''$/m);
    assert.match(MAIN, /^\s+storageAccountName: intakeStorageAccountName$/m);
  });

  await t.test('attaches demi-intake-<env> when intake is deployed', () => {
    assert.match(API_MODULE, /empty\(intakeIdentityId\) \? \{\} : \{ '\$\{intakeIdentityId\}': \{\} \}/);
    assert.match(MAIN, /^\s+intakeIdentityId: intakeIdentityId$/m);
  });
});

test('the scan cap alerts', async (t) => {
  const alert = resourceBlock(MODULE, 'capAlert');

  await t.test('warn at 75% and error at 100% of the cap', () => {
    assert.match(MODULE, /var capAlerts = \[\n {2}\{ percent: 75, severity: 2 \}\n {2}\{ percent: 100, severity: 1 \}\n\]/);
    assert.match(alert, /severity: a\.severity/);
  });

  // The sweep logs the month-to-date total; a log alert cannot sum further back than two days.
  await t.test('read the newest month-to-date line and compare it with the cap it carries', () => {
    assert.match(alert, /Message contains "\[intake\] month-to-date" \| top 1 by TimeGenerated desc/);
    assert.match(alert, /extract\("scannedBytes=\(\[0-9\]\+\)", 1, Message\)/);
    assert.match(alert, /extract\("capBytes=\(\[0-9\]\+\)", 1, Message\)/);
    assert.match(alert, /where capBytes > 0 and scannedBytes \* 100 >= capBytes \* \$\{a\.percent\}'/);
    assert.match(alert, /windowSize: 'P1D'/);
  });

  await t.test('notify demi-alerts-<env> from the API log workspace', () => {
    assert.match(alert, /actionGroups: \[ actionGroupId \]/);
    assert.match(alert, /scopes: \[ logsWorkspaceId \]/);
    assert.match(MAIN, /^\s+logsWorkspaceId: observability!\.outputs\.workspaceId\n\s+actionGroupId: actionGroupId$/m);
  });
});

test('a dead sweep alerts after 2 hours without a month-to-date line', () => {
  const alert = resourceBlock(MODULE, 'sweepSilentAlert');
  assert.match(alert, /^resource sweepSilentAlert '[^']+' = \{$/m, 'not gated: no rollout pass skips it');
  assert.match(alert, /query: 'AppTraces \| where Message contains "\[intake\] month-to-date scannedBytes="'/);
  assert.match(alert, /windowSize: 'PT2H'/);
  assert.match(alert, /timeAggregation: 'Count'\n\s+operator: 'LessThan'\n\s+threshold: 1\n/);
  assert.match(alert, /actionGroups: \[ actionGroupId \]/);
});

test('a foundation-only edit to the module turns the foundation on in infra-preflight.sh', () => {
  const list = /FOUNDATION_MODULES=\(\n([\s\S]*?)\n\)/.exec(PREFLIGHT);
  assert.ok(list, 'FOUNDATION_MODULES is declared');
  assert.match(list[1], /^\s+azure\/modules\/document-intake\.bicep$/m);
});
