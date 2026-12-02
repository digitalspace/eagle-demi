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
