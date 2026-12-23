'use strict';

// infra.yaml: the param files read the preflight's decisions through environment variables, and the
// post-deploy check reads the boot log from the time the apply started.

const test = require('node:test');
const assert = require('node:assert');
const { readWorkflow, block, scalars, job, steps, step, runScript, runWithFakeAz } = require('../helpers/workflow-yaml');

const WORKFLOW = readWorkflow('infra.yaml');
const JOB = job(WORKFLOW, 'infra');
const env = (name) => scalars(block(step(JOB, name), 8, 'env'), 10);

test('infra.yaml passes the preflight decisions to the what-if and the apply, and the apply start to the post-deploy check', () => {
  assert.strictEqual(scalars(step(JOB, 'Preflight'), 8).id, 'preflight');
  for (const name of ['What-if', 'Apply']) {
    assert.strictEqual(env(name).DEPLOY_FOUNDATION, '${{ steps.preflight.outputs.foundation }}', name);
    assert.strictEqual(env(name).DEPLOY_EXTRACTION_JOB, '${{ steps.preflight.outputs.deploy_extraction_job }}', name);
    assert.strictEqual(env(name).DEVBOX_EXISTS, '${{ steps.preflight.outputs.devbox_exists }}', name);
  }

  const gate = runWithFakeAz(runScript(step(JOB, 'Decide whether to apply')), {
    env: { EVENT: 'workflow_dispatch', WHAT_IF_ONLY: 'false', DEPLOY_FOUNDATION: 'true', TARGET_ENV: 'test', GITHUB_SHA: 'abcdef1234567' },
  });
  assert.strictEqual(gate.status, 0, gate.stderr);
  assert.match(gate.found, /^name=infra-fnd-abcdef1-\d{6}$/m);
  // The form scripts/infra-postdeploy.sh accepts.
  assert.match(gate.found, /^started_at=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m);
  assert.strictEqual(scalars(step(JOB, 'Decide whether to apply'), 8).id, 'gate');
  assert.strictEqual(env('Check the app settings survived').DEPLOY_STARTED_AT, '${{ steps.gate.outputs.started_at }}');
});

// A vars.* or inputs.* value that is not set reaches the step as an empty string.
const gateRun = (env) => runWithFakeAz(runScript(step(JOB, 'Decide whether to apply')), {
  env: { INFRA_APPLY: '', WHAT_IF_ONLY: '', DEPLOY_FOUNDATION: 'false', TARGET_ENV: 'test', GITHUB_SHA: 'abcdef1234567', ...env },
});

test('infra.yaml applies a push only when INFRA_APPLY is true, a dispatch unless what-if-only, a pull request never', () => {
  const cases = [
    [{ EVENT: 'push' }, false],
    [{ EVENT: 'push', INFRA_APPLY: 'true' }, true],
    [{ EVENT: 'push', INFRA_APPLY: 'yes' }, false],
    [{ EVENT: 'pull_request', INFRA_APPLY: 'true' }, false],
    [{ EVENT: 'workflow_dispatch', WHAT_IF_ONLY: 'false' }, true],
    [{ EVENT: 'workflow_dispatch', WHAT_IF_ONLY: 'true' }, false],
  ];
  for (const [env, applies] of cases) {
    const r = gateRun(env);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.found, new RegExp(`^apply=${applies}$`, 'm'), JSON.stringify(env));
  }
  assert.match(gateRun({ EVENT: 'pull_request' }).summary, /app settings check runs on push and dispatch only/);
});

const CHECK = 'Check the templates name every live app setting';

test('infra.yaml checks live app settings between the what-if and the gate, not on a pull request, and a failure stops the apply', () => {
  const names = steps(JOB).map((s) => scalars(s, 8).name);
  assert.deepStrictEqual(names.slice(names.indexOf('What-if'), names.indexOf('Apply') + 1),
    ['What-if', CHECK, 'Decide whether to apply', 'Apply']);
  const check = scalars(step(JOB, CHECK), 8);
  assert.strictEqual(check.if, "github.event_name != 'pull_request'");
  assert.strictEqual(check.run, 'scripts/infra-appsettings-check.sh "$TARGET_ENV"');
  assert.strictEqual(check['continue-on-error'], undefined);
  // An if: with no status function runs only while every earlier step passed.
  for (const name of ['Decide whether to apply', 'Apply']) {
    assert.doesNotMatch(scalars(step(JOB, name), 8).if ?? '', /always\(|failure\(|cancelled\(/, name);
  }
});

test('infra.yaml labels an Unsupported resource by its own id and prints no property value', () => {
  const roleAssignment = "[extensionResourceId('/subscriptions/s/resourceGroups/g/providers/Microsoft.KeyVault/vaults/kv', "
    + "'Microsoft.Authorization/roleAssignments', guid('kv', '/providers/Microsoft.Authorization/roleDefinitions/5e0bd9bd'))]";
  const whatIf = {
    changes: [
      { changeType: 'Unsupported', resourceId: roleAssignment, unsupportedReason: 'cannot be calculated until the deployment is under way' },
      {
        changeType: 'Modify',
        resourceId: '/subscriptions/s/resourceGroups/g/providers/Microsoft.Web/sites/app',
        delta: [{ path: 'properties', propertyChangeType: 'Modify', children: [{ path: 'tag', propertyChangeType: 'Modify', before: 'OLD-VALUE', after: 'NEW-VALUE' }] }]
      }
    ]
  };
  const r = runWithFakeAz(runScript(step(JOB, 'What-if')), {
    // The fake az echoes inside single quotes.
    azOut: JSON.stringify(whatIf).replace(/'/g, "'\\''"),
    env: { RUNNER_TEMP: '.', TARGET_ENV: 'test', GITHUB_SHA: 'abcdef1234567', DEPLOY_FOUNDATION: 'false', RESOURCE_GROUP: 'g', PARAMS: 'p' },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.summary.includes(`- **Unsupported** \`${roleAssignment}\`: cannot be calculated until the deployment is under way`), r.summary);
  assert.match(r.summary, /^- \*\*Modify\*\* `Microsoft\.Web\/sites\/app`$/m);
  assert.match(r.summary, /^ {4}- Modify `properties\.tag`$/m);
  assert.match(r.summary, /What-if does not show app settings/);
  assert.doesNotMatch(r.summary, /VALUE/);
});

test('infra.yaml picks prod only for a dispatch on a v* tag, and refuses any other dispatch ref', () => {
  const pick = runScript(steps(job(WORKFLOW, 'guard'))[0]);
  const cases = [
    [['pull_request', 'branch', '12/merge'], 'test-infra-plan'],
    [['push', 'branch', 'main'], 'test-infra'],
    [['workflow_dispatch', 'branch', 'main'], 'test-infra'],
    [['workflow_dispatch', 'tag', 'v1.2.3'], 'prod-infra'],
    [['workflow_dispatch', 'branch', 'feat/x'], null],
    [['workflow_dispatch', 'tag', 'release-1'], null],
  ];
  for (const [[EVENT, REF_TYPE, REF_NAME], environment] of cases) {
    const r = runWithFakeAz(pick, { env: { EVENT, REF_TYPE, REF_NAME } });
    const label = `${EVENT} on ${REF_TYPE} ${REF_NAME}`;
    if (environment === null) {
      assert.notStrictEqual(r.status, 0, `${label} must fail`);
      assert.strictEqual(r.found, '', `${label} must pick nothing`);
    } else {
      assert.strictEqual(r.status, 0, r.stderr);
      assert.match(r.found, new RegExp(`^environment=${environment}$`, 'm'), label);
    }
  }
});
