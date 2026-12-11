'use strict';

// A wrong grant scope, a lost ABAC clause, a queue name the job does not read or a MAP_* setting fed
// from a module output all compile, so the map infra is checked here against the job's own code.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { resourceBlock, withoutLineComments } = require('../helpers/bicep-resource');
const { moduleBlock, settingValue, stringParam, boolParam } = require('../helpers/bicep-module');
const { cosmosContainer } = require('../helpers/cosmos-bicep');

const ROOT = path.join(__dirname, '..', '..');
const read = (file, marker) => withoutLineComments(fs.readFileSync(path.join(ROOT, file), 'utf8'), marker);
const MAIN = read('azure/main.bicep');
const STORE = read('azure/modules/map-store.bicep');
const JOB = read('azure/modules/map-build-job.bicep');
const API_MODULE = read('azure/modules/api-function-flex.bicep');
const TEST_PARAMS = read('azure/main.test.bicepparam');
const PROD_PARAMS = read('azure/main.prod.bicepparam');
const JOB_PY = read('map-build/job.py', '#');

const BLOBS = 'Microsoft.Storage/storageAccounts/blobServices/containers/blobs';
const CONTAINER = '@Resource[Microsoft.Storage/storageAccounts/blobServices/containers:name]';
const SCAN_TAG = '@Resource[Microsoft.Storage/storageAccounts/blobServices/containers/blobs/tags:Malware Scanning scan result<$key_case_sensitive$>]';

/** The string members of an exported object var, e.g. `mapContainers`. */
function exportedObject(source, name) {
  const body = new RegExp(`^var ${name} = \\{\\n([\\s\\S]*?)\\n\\}$`, 'm').exec(source);
  assert.ok(body, `var ${name} is an object literal`);
  return Object.fromEntries([...body[1].matchAll(/^\s+(\w+): '([^']*)'$/gm)].map(m => [m[1], m[2]]));
}
const CONTAINERS = exportedObject(STORE, 'mapContainers');
const QUEUES = exportedObject(API_MODULE, 'mapQueues');

/** A condition var in map-store.bicep, split into its top-level AND clauses. */
function conditionClauses(name) {
  const body = new RegExp(`^var ${name} = join\\(\\[\\n([\\s\\S]*?)\\n\\], '\\\\n'\\)$`, 'm').exec(STORE);
  assert.ok(body, `${name} is a join() of string lines`);
  const vars = {
    blobsAction: BLOBS,
    containerNameAttr: CONTAINER,
    scanResultTag: 'Malware Scanning scan result',
    'mapContainers.incoming': CONTAINERS.incoming,
    'mapContainers.quarantine': CONTAINERS.quarantine,
    'mapContainers.sources': CONTAINERS.sources
  };
  return body[1].split('\n')
    .map(line => line.trim().replace(/^'|'$/g, '').replace(/\\'/g, "'"))
    .join('\n')
    .replace(/\$\{([\w.]+)\}/g, (_, v) => {
      assert.ok(v in vars, `condition var ${v} is resolved by the test`);
      return vars[v];
    })
    .split('\nAND\n')
    .map(c => c.replace(/\s+/g, ' ').trim());
}

test('every MAP_* setting derives from mapStorageAccount, which main.bicep sets from deployMap', () => {
  assert.match(moduleBlock(MAIN, './modules/api-function-flex.bicep'),
    /^\s+mapStorageAccount: deployMap \? mapStorageAccountName : ''$/m);
  assert.match(MAIN, /^var mapStorageAccountName = take\('eaglemap\$\{environmentName\}\$\{uniqueString\(resourceGroup\(\)\.id\)\}', 24\)$/m);
  assert.strictEqual(settingValue(API_MODULE, 'MAP_STORAGE_ACCOUNT'), 'mapStorageAccount');
  assert.strictEqual(settingValue(API_MODULE, 'MAP_SETTLE_SCHEDULE'), "empty(mapStorageAccount) ? '' : '0 */5 * * * *'");
  assert.strictEqual(settingValue(API_MODULE, 'MAP_COMMIT_QUEUE'), "empty(mapStorageAccount) ? '' : mapQueues.commit");
  assert.strictEqual(settingValue(API_MODULE, 'MAP_IMPORT_DONE_QUEUE'), "empty(mapStorageAccount) ? '' : mapQueues.importDone");
});

test('prod sets deployMap = false and test sets it true', () => {
  assert.match(PROD_PARAMS, /^param deployMap = false$/m);
  assert.strictEqual(boolParam(TEST_PARAMS, 'deployMap', false), true);
});

test('deployMap, not deployEnrichment, gates the map store, containers and job', () => {
  assert.match(moduleBlock(MAIN, './modules/map-store.bicep'), /^mapStore '\.\/modules\/map-store\.bicep' = if \(deployFoundation && deployMap\) \{$/m);
  assert.match(moduleBlock(MAIN, './modules/cosmos-nosql.bicep'), /^\s+deployMap: deployMap$/m);
  for (const name of ['mapLayers', 'mapFeatures']) {
    assert.match(cosmosContainer(name), /= if \(deployMap\) \{/, `${name} is gated on deployMap`);
  }
  assert.match(MAIN, /^var deployMapBuildJob = deployMap && !empty\(apiFlexSubnetId\) && !empty\(mapBuildJobImage\)$/m);
});

// On test the shared subnet and the intake one are both full, so the map endpoint has its own.
test('the map endpoint reads its own subnet param, which test sets to snet-demi-pe-test', () => {
  assert.match(moduleBlock(MAIN, './modules/map-store.bicep'),
    /^\s+peSubnetId: empty\(mapPrivateEndpointSubnetId\) \? privateEndpointSubnetId : mapPrivateEndpointSubnetId$/m);
  const subnet = stringParam(TEST_PARAMS, 'mapPrivateEndpointSubnetId', '');
  assert.match(subnet, /\/subnets\/snet-demi-pe-test$/);
  assert.strictEqual(subnet, stringParam(TEST_PARAMS, 'documentPrivateEndpointSubnetId', ''));
});

// The job reads only local vars and the composed account name, so an application-only run writes
// the same job as a full run.
test('the build job module reads no foundation output and no deployFoundation', () => {
  const block = moduleBlock(MAIN, './modules/map-build-job.bicep');
  assert.doesNotMatch(block, /deployFoundation|\b(mapStore|observability|identity|keyVault|cosmos)!?\.outputs\b/);
  assert.match(block, /^\s+storageAccountName: mapStorageAccountName$/m);
});

test('the API identity on the map account', async (t) => {
  const [read, write, del] = conditionClauses('apiCondition');

  await t.test('reads a blob in incoming only once Defender tagged it clean', () => {
    assert.strictEqual(read,
      `( ( !(ActionMatches{'${BLOBS}/read'} AND NOT SubOperationMatches{'Blob.List'}) ) ` +
      `OR ( ${CONTAINER} StringNotEquals 'incoming' ) ` +
      `OR ( ${SCAN_TAG} StringEquals 'No threats found' ) )`);
  });

  await t.test('never writes or deletes in quarantine', () => {
    assert.strictEqual(write,
      `( ( !(ActionMatches{'${BLOBS}/write'}) AND !(ActionMatches{'${BLOBS}/add/action'}) AND ` +
      `!(ActionMatches{'${BLOBS}/delete'}) ) OR ( ${CONTAINER} StringNotEquals 'quarantine' ) )`);
  });

  await t.test('never deletes a kept delivery in sources', () => {
    assert.strictEqual(del, `( ( !(ActionMatches{'${BLOBS}/delete'}) ) OR ( ${CONTAINER} StringNotEquals 'sources' ) )`);
  });

  await t.test('the Contributor grant carries that condition', () => {
    assert.match(resourceBlock(STORE, 'apiBlobContributor'), /condition: apiCondition\n\s+conditionVersion: '2\.0'/);
  });
});

test('demi-intake on the map account only moves unclean files', async (t) => {
  const [write, del] = conditionClauses('intakeCondition');

  await t.test('writes only into quarantine', () => {
    assert.strictEqual(write,
      `( ( !(ActionMatches{'${BLOBS}/write'}) AND !(ActionMatches{'${BLOBS}/add/action'}) ) ` +
      `OR ( ${CONTAINER} StringEquals 'quarantine' ) )`);
  });

  await t.test('deletes only in incoming', () => {
    assert.strictEqual(del, `( ( !(ActionMatches{'${BLOBS}/delete'}) ) OR ( ${CONTAINER} StringEquals 'incoming' ) )`);
  });

  await t.test('the Contributor grant carries that condition', () => {
    const grant = resourceBlock(STORE, 'intakeBlobContributor');
    assert.match(grant, /principalId: intakeIdentity\.properties\.principalId\n/);
    assert.match(grant, /condition: intakeCondition\n\s+conditionVersion: '2\.0'/);
  });

  await t.test('the tag reader is scoped to incoming by name, with no condition', () => {
    const grant = resourceBlock(STORE, 'intakeTagReader');
    assert.match(grant, /scope: incomingContainer\n/);
    assert.match(resourceBlock(STORE, 'incomingContainer'), /\n\s+name: mapContainers\.incoming$/m);
    assert.match(grant, /roleDefinitions', tagReaderRoleId\)/);
    assert.doesNotMatch(grant, /condition/);
  });
});

test('Defender scans only incoming, and deliveries are kept', async (t) => {
  await t.test('every other container is excluded from scanning', () => {
    const excluded = [...resourceBlock(STORE, 'defenderForStorage').matchAll(/^\s+mapContainers\.(\w+)$/gm)].map(m => m[1]);
    const others = Object.keys(CONTAINERS).filter(k => k !== 'incoming');
    assert.deepStrictEqual(excluded.sort(), others.sort());
  });

  await t.test('blob and container soft delete last 14 days', () => {
    assert.match(STORE, /^var retentionDays = 14$/m);
    const blobService = resourceBlock(STORE, 'blobService');
    assert.match(blobService, /deleteRetentionPolicy: \{\n\s+enabled: true\n\s+days: retentionDays/);
    assert.match(blobService, /containerDeleteRetentionPolicy: \{\n\s+enabled: true\n\s+days: retentionDays/);
  });

  await t.test('the only lifecycle rule expires builds after 30 days', () => {
    const lifecycle = resourceBlock(STORE, 'lifecycle');
    assert.deepStrictEqual([...lifecycle.matchAll(/prefixMatch: \[ (.+) \]/g)].map(m => m[1]), ["'${mapContainers.builds}/'"]);
    assert.match(STORE, /^var buildsExpiryDays = 30$/m);
  });
});

test('the build job works the queues and env the job code reads', async (t) => {
  const call = moduleBlock(MAIN, './modules/map-build-job.bicep');

  await t.test('main.bicep hands it the queues map-build/job.py opens', () => {
    const fixed = /for name in \(([^)]+)\)/.exec(JOB_PY)?.[1].match(/"([^"]+)"/g).map(s => s.slice(1, -1));
    assert.deepStrictEqual(fixed, ['map-build', 'map-build-poison', 'map-commit']);
    assert.strictEqual(QUEUES.build, fixed[0]);
    assert.match(call, /^\s+queueName: mapQueues\.build$/m);
    assert.match(call, /^\s+poisonQueueName: '\$\{mapQueues\.build\}-poison'$/m);
    assert.strictEqual(QUEUES.commit, fixed[2]);
    assert.match(call, /^\s+sendQueueName: mapQueues\.commit$/m);
  });

  await t.test('the API module declares each map queue with its poison queue', () => {
    assert.match(API_MODULE, /^var mapQueueNames = empty\(mapStorageAccount\) \? \[\] : flatten\(map\(items\(mapQueues\), q => \[q\.value, '\$\{q\.value\}-poison'\]\)\)$/m);
    assert.match(resourceBlock(API_MODULE, 'mapQueueResources'), /\[for q in mapQueueNames: \{\n\s+parent: queueService\n\s+name: q$/m);
  });

  await t.test('the job gets every variable the code requires', () => {
    const required = /missing = \[n for n in \(([^)]+)\)/.exec(JOB_PY)?.[1].match(/"([^"]+)"/g).map(s => s.slice(1, -1));
    assert.deepStrictEqual(required, ['MAP_QUEUE_ACCOUNT', 'MAP_STORAGE_ACCOUNT']);
    const env = resourceBlock(JOB, 'mapJob');
    for (const name of [...required, 'AZURE_CLIENT_ID']) assert.match(env, new RegExp(`name: '${name}'`));
  });

  await t.test('a replica ends before its message becomes visible again', () => {
    const visibility = Number(/^VISIBILITY_SECONDS = (\d+)$/m.exec(JOB_PY)?.[1]);
    assert.match(JOB, new RegExp(`^var visibilityTimeoutSeconds = ${visibility}$`, 'm'));
    assert.match(JOB, /^var replicaTimeoutSeconds = visibilityTimeoutSeconds - \d+$/m);
  });
});

// Six grants in all, none on the whole account: the account also holds the API host's own queues.
test('the build job identity is granted per container and per queue', () => {
  const call = moduleBlock(MAIN, './modules/map-build-job.bicep');
  assert.match(call, /^\s+readContainers: \[mapContainers\.sources\]$/m);
  assert.match(call, /^\s+writeContainers: \[mapContainers\.builds, mapContainers\.tiles\]$/m);
  const grants = [
    ['queueDataContributor', 'receiveQueueResources[i]', 'queueDataContributorRoleId'],
    ['queueSender', 'sendQueue', 'queueDataMessageSenderRoleId'],
    ['blobReader', 'readContainerResources[i]', 'blobDataReaderRoleId'],
    ['blobContributor', 'writeContainerResources[i]', 'blobDataContributorRoleId']
  ];
  for (const [symbol, scope, role] of grants) {
    const block = resourceBlock(JOB, symbol);
    assert.match(block, new RegExp(`scope: ${scope.replace(/[[\]]/g, '\\$&')}\\n`), `${symbol} is scoped to ${scope}`);
    assert.match(block, new RegExp(`roleDefinitions', ${role}\\)`), `${symbol} grants ${role}`);
  }
  assert.strictEqual([...JOB.matchAll(/'Microsoft\.Authorization\/roleAssignments@/g)].length, grants.length);
  assert.match(JOB, /^var queueDataMessageSenderRoleId = 'c6a89b2d-59bc-44d0-9896-0f6e12d7b80a'$/m);
});

test('test pins the build job image by digest', () => {
  assert.match(TEST_PARAMS, /^param mapBuildJobImage = 'ghcr\.io\/digitalspace\/eagle-demi\/map-build-job@sha256:[0-9a-f]{64}'$/m);
  assert.doesNotMatch(PROD_PARAMS, /^param mapBuildJobImage\b/m);
});

test('mapFeatures indexes geometry with types Cosmos accepts, and loadId', () => {
  const block = cosmosContainer('mapFeatures');
  const types = /spatialIndexes: \[\n\s+\{\n\s+path: '\/geometry\/\*'\n\s+types: \[\n([\s\S]*?)\n\s+\]/.exec(block)?.[1]
    .split('\n').map(s => s.trim().replace(/'/g, ''));
  assert.deepStrictEqual(types, ['Point', 'LineString', 'Polygon', 'MultiPolygon']);
  assert.match(block, /path: '\/loadId\/\?'/);
  assert.match(block, /paths: \[\n\s+'\/layer'\n/);
});
