'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { withoutLineComments } = require('../helpers/bicep-resource');
const { stringParam, boolParam } = require('../helpers/bicep-module');

const readParams = (env) =>
  withoutLineComments(fs.readFileSync(path.join(__dirname, '..', '..', `azure/main.${env}.bicepparam`), 'utf8'));
const PROD_PARAMS = readParams('prod');

const namesSecret = (params, name) =>
  (/^param optionalSecretNames = \[\n([\s\S]*?)^\]$/m.exec(params)?.[1] ?? '').includes(`'${name}'`);

// Each one missing is silent at deploy: no worker runs, or every send throws and lands in the poison queue.
for (const [env, params] of [['test', readParams('test')], ['prod', PROD_PARAMS]]) {
  test(`${env}: syncOutEagleEnabled = true comes with its queue, secret, eagle-api base and milestone`, () => {
    const on = boolParam(params, 'syncOutEagleEnabled', false);
    assert.ok(!on || stringParam(params, 'syncOutQueue', '') !== '', `${env} has no syncOutQueue`);
    assert.ok(!on || namesSecret(params, 'eagle-sync-out-client-secret'),
      `${env} does not name eagle-sync-out-client-secret in optionalSecretNames`);
    assert.ok(!on || stringParam(params, 'eagleProtectedApiBase', '') !== '', `${env} has no eagleProtectedApiBase`);
    assert.ok(!on || /^[0-9a-f]{24}$/.test(stringParam(params, 'eagleEngageMilestone', '')),
      `${env} has no eagleEngageMilestone, so every comment period send is refused`);
  });
}

// Comment periods have no switch of their own: the main and native switches send them.
test('prod sends documents and comment periods to Eagle, and no other kind', () => {
  const on = ['', 'Native', 'Document', 'Organization', 'Project', 'Update', 'Notification', 'Comment']
    .filter(kind => boolParam(PROD_PARAMS, `syncOutEagle${kind}Enabled`, false));
  assert.deepStrictEqual(on, ['', 'Native', 'Document']);
});

test('prod keeps the PDF title worker from writing', () => {
  assert.strictEqual(boolParam(PROD_PARAMS, 'pdfTitleLive', false), false,
    'a title rewrites the stored PDF, and no release rollback undoes that');
});
