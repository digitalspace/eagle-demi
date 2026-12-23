'use strict';

/**
 * The deploy role's notActions are the only thing between the deploy identity and the API Management
 * secrets, so the dry run's role must deny each secret read and still allow the template's writes.
 */

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..');

// The dry run calls az only for `bicep build-params`; one subnet is enough to get past it.
// FAKE_TAG_READER_ROLE_ID, when set, becomes the param file's intakeTagReaderRoleId.
const FAKE_AZ = `#!/usr/bin/env node
const subnet = '/subscriptions/s/resourceGroups/net/providers/Microsoft.Network/virtualNetworks/v/subnets/a';
const parameters = { peSubnetId: { value: subnet } };
const roleId = process.env.FAKE_TAG_READER_ROLE_ID;
if (roleId) parameters.intakeTagReaderRoleId = { value: roleId };
console.log(JSON.stringify({ parametersJson: JSON.stringify({ parameters }) }));
`;

function dryRun(env = {}) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-infra-'));
  fs.writeFileSync(path.join(bin, 'az'), FAKE_AZ, { mode: 0o755 });
  const r = spawnSync('bash', [path.join(REPO, 'scripts/bootstrap-infra.sh'), '--dry-run', '--env', 'test', 'c4b0a8-test-rg'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env },
  });
  fs.rmSync(bin, { recursive: true, force: true });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
}

const dryRunNotActions = () => [...dryRun().matchAll(/^ {2}notAction {2}(\S+)$/gm)].map(m => m[1]);

// Azure matches actions case-insensitively, and `*` spans any number of segments.
const matches = (pattern, action) =>
  new RegExp(`^${pattern.split('*').map(s => s.replace(/[.+?^${}()|[\]\\/]/g, '\\$&')).join('.*')}$`, 'i').test(action);
const deniedBy = notActions => op => notActions.some(p => matches(p, op));

const APIM = 'Microsoft.ApiManagement/service';

test('the deploy role denies every API Management secret read the templates do not need', () => {
  const denied = deniedBy(dryRunNotActions());
  const secretReads = [
    `${APIM}/namedValues/listValue/action`,
    `${APIM}/workspaces/namedValues/listValue/action`,
    `${APIM}/subscriptions/listSecrets/action`,
    `${APIM}/subscriptions/regeneratePrimaryKey/action`,
    `${APIM}/workspaces/subscriptions/listSecrets/action`,
    `${APIM}/tenant/listSecrets/action`,
    `${APIM}/gateways/listKeys/action`,
    `${APIM}/users/token/action`,
    `${APIM}/getssotoken/action`,
  ];
  assert.deepStrictEqual(secretReads.filter(op => !denied(op)), []);
});

test('the deploy role still allows the API Management writes azure/modules/apim.bicep makes', () => {
  const denied = deniedBy(dryRunNotActions());
  const templateWrites = [
    `${APIM}/write`,
    `${APIM}/namedValues/write`,
    `${APIM}/subscriptions/write`,
    `${APIM}/products/policies/write`,
  ];
  assert.deepStrictEqual(templateWrites.filter(denied), []);
});

test('the deploy role allows the classic Defender write a Defender for Storage write needs', () => {
  const actions = [...dryRun().matchAll(/^ {2}action {5}(\S+)$/gm)].map(m => m[1]);
  assert.ok(actions.includes('Microsoft.Security/advancedThreatProtectionSettings/write'));
});

test('the deploy role cannot write VM extensions', () => {
  const actions = [...dryRun().matchAll(/^ {2}action {5}(\S+)$/gm)].map(m => m[1]);
  assert.deepStrictEqual(actions.filter(a => matches(a, 'Microsoft.Compute/virtualMachines/extensions/write')), []);
});

// The dry run prints each write with printf %q, which backslash-escapes the JSON body.
const unquote = s => s.replace(/\\(.)/g, '$1');
const roleDefinitionPuts = out => [...out.matchAll(/^\+ az rest --method put -o none --body ((?:\\.|[^\s\\])+) --url (\S+)$/gm)]
  .map(m => ({ body: JSON.parse(unquote(m[1])), url: unquote(m[2]) }))
  .filter(p => p.url.includes('/roleDefinitions/'));
const condition = out => /^Condition \(\d+ bytes\):\n {2}(.+)$/m.exec(out)[1];

// The printed list is not what Azure receives; the PUT body is.
test('the deploy role definition PUT carries its actions and notActions', () => {
  const puts = roleDefinitionPuts(dryRun()).filter(p => p.body.properties.roleName === 'eagle-demi-infra-test');
  assert.strictEqual(puts.length, 1);
  const [permissions] = puts[0].body.properties.permissions;
  assert.ok(permissions.actions.includes('Microsoft.Storage/*'), JSON.stringify(permissions.actions));
  assert.ok(permissions.notActions.includes('Microsoft.Storage/storageAccounts/listkeys/action'),
    JSON.stringify(permissions.notActions));
  assert.deepStrictEqual(permissions.dataActions, []);
});

// The intake sweep reads the scan-result tag with this role; any wider permission could set the tag.
test('the intake tag-read role holds only blobs/tags/read and joins the grant condition', async (t) => {
  const ROLE_ID = '11111111-2222-4333-8444-555555555555';
  const withRole = dryRun({ FAKE_TAG_READER_ROLE_ID: ROLE_ID });
  const without = dryRun();

  await t.test('the role is created under the id from the param file', () => {
    const puts = roleDefinitionPuts(withRole).filter(p => p.url.includes(`/roleDefinitions/${ROLE_ID}?`));
    assert.strictEqual(puts.length, 1);
    const { properties } = puts[0].body;
    assert.strictEqual(properties.roleName, 'eagle-demi-intake-tag-read-test');
    assert.deepStrictEqual(properties.assignableScopes, ['/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3/resourceGroups/c4b0a8-test-rg']);
    assert.deepStrictEqual(properties.permissions.map(p => p.actions), [[]]);
    assert.deepStrictEqual(properties.permissions.map(p => p.dataActions),
      [['Microsoft.Storage/storageAccounts/blobServices/containers/blobs/tags/read']]);
  });

  await t.test('the deploy identity may grant it', () => {
    assert.ok(condition(withRole).includes(ROLE_ID));
  });

  await t.test('without the param, no such role and the condition is otherwise the same', () => {
    assert.deepStrictEqual(roleDefinitionPuts(without).filter(p => p.body.properties.roleName.startsWith('eagle-demi-intake')), []);
    assert.strictEqual(condition(without), condition(withRole).replaceAll(`${ROLE_ID}, `, ''));
  });
});

// Without both, Azure accepts a first on-upload scanning enablement and stores it turned off.
test('the deploy identity can turn on-upload malware scanning on for a new account', async (t) => {
  const out = dryRun();
  const SUB = '/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3';

  await t.test('a subscription-scope role holds only the datascanners read and write', () => {
    const puts = roleDefinitionPuts(out).filter(p => p.body.properties.roleName === 'eagle-demi-datascanners-test');
    assert.strictEqual(puts.length, 1);
    assert.ok(puts[0].url.startsWith(`https://management.azure.com${SUB}/providers/`), puts[0].url);
    const { properties } = puts[0].body;
    assert.deepStrictEqual(properties.assignableScopes, [SUB]);
    assert.deepStrictEqual(properties.permissions.map(p => p.actions),
      [['Microsoft.Security/datascanners/read', 'Microsoft.Security/datascanners/write']]);
    const assigned = [...out.matchAll(/^\+ az rest --method put -o none --url (\S+) --body ((?:\\.|[^\s\\])+)$/gm)]
      .filter(m => unquote(m[1]).startsWith(`https://management.azure.com${SUB}/providers/Microsoft.Authorization/roleAssignments/`))
      .map(m => JSON.parse(unquote(m[2])).properties);
    assert.deepStrictEqual(assigned.map(p => [p.roleDefinitionId.split('/').pop(), p.principalId]),
      [[puts[0].url.split('/roleDefinitions/')[1].split('?')[0], '<eagle-demi-infra-test principal-id>']]);
  });

  await t.test('the condition lets it grant and remove the scanner role for the scanner only', () => {
    const scanner = at => `(${at}[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals `
      + `{cd50fd1f-0421-46f2-8cce-afc587dbcc77} AND ${at}[Microsoft.Authorization/roleAssignments:PrincipalId] `
      + 'ForAnyOfAnyValues:GuidEquals {<storageDataScanner principal-id>})';
    const c = condition(out);
    assert.ok(c.includes(` OR ${scanner('@Request')})`), c);
    assert.ok(c.includes(` OR ${scanner('@Resource')})`), c);
    assert.strictEqual(c.split('cd50fd1f-').length - 1, 2, c);
    assert.strictEqual(c.split('<storageDataScanner principal-id>').length - 1, 2, c);
  });
});

// Both map jobs share one module, so one principal expression stands for two identities and the
// template-drift check cannot see a missing one; the apply would fail at that job's grants.
test('the deploy identity may grant roles to each map job identity main.bicep names', () => {
  const main = fs.readFileSync(path.join(REPO, 'azure/main.bicep'), 'utf8');
  const jobs = main.split(/^module /m).filter(b => b.includes("'./modules/map-build-job.bicep'"))
    .map(b => /^\s+name: '([a-z-]+)-\$\{environmentName\}'$/m.exec(b)?.[1]);
  assert.deepStrictEqual(jobs, ['eagle-map-build', 'eagle-map-import']);
  const c = condition(dryRun());
  for (const job of jobs) {
    assert.strictEqual(c.split(`<${job}-test principal-id>`).length - 1, 2, `${job} in the @Request and @Resource clauses`);
  }
});

test('the federated credentials trust the plain repo subject, which this repo presents', () => {
  const subjects = [...dryRun().matchAll(/--subject (\S+)/g)].map(m => m[1]);
  assert.deepStrictEqual(subjects, [
    'repo:digitalspace/eagle-demi:environment:test-infra-plan',
    'repo:digitalspace/eagle-demi:environment:test-infra',
  ]);
});
