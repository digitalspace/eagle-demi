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
const FAKE_AZ = `#!/usr/bin/env node
const subnet = '/subscriptions/s/resourceGroups/net/providers/Microsoft.Network/virtualNetworks/v/subnets/a';
console.log(JSON.stringify({ parametersJson: JSON.stringify({ parameters: { peSubnetId: { value: subnet } } }) }));
`;

function dryRun() {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-infra-'));
  fs.writeFileSync(path.join(bin, 'az'), FAKE_AZ, { mode: 0o755 });
  const r = spawnSync('bash', [path.join(REPO, 'scripts/bootstrap-infra.sh'), '--dry-run', '--env', 'test', 'c4b0a8-test-rg'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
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

test('the federated credentials trust the plain repo subject, which this repo presents', () => {
  const subjects = [...dryRun().matchAll(/--subject (\S+)/g)].map(m => m[1]);
  assert.deepStrictEqual(subjects, [
    'repo:digitalspace/eagle-demi:environment:test-infra-plan',
    'repo:digitalspace/eagle-demi:environment:test-infra',
  ]);
});
