'use strict';

// infra.yaml: the param files read the preflight's decisions through environment variables, and the
// post-deploy check reads the boot log from the time the apply started.

const test = require('node:test');
const assert = require('node:assert');
const { readWorkflow, block, scalars, job, step, runScript, runWithFakeAz } = require('../helpers/workflow-yaml');

const JOB = job(readWorkflow('infra.yaml'), 'infra');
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
