'use strict';

// BCP037 is silenced on this property, so a dropped or misplaced line still builds clean.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { resourceBlock, withoutLineComments } = require('../helpers/bicep-resource');

const MODULE = withoutLineComments(fs.readFileSync(
  path.join(__dirname, '..', '..', 'azure', 'modules', 'api-function-flex.bicep'),
  'utf8',
));

test('the API app takes deploys and setting changes as a rolling update', () => {
  const app = resourceBlock(MODULE, 'apiFunctionApp');
  const config = /^ {4}functionAppConfig: \{\n([\s\S]*?)\n {4}\}$/m.exec(app);
  assert.ok(config, 'apiFunctionApp must declare functionAppConfig');
  assert.match(config[1], /^ {6}siteUpdateStrategy: \{\n {8}type: 'RollingUpdate'\n {6}\}$/m,
    'without it Flex uses Recreate and restarts every instance at once');
});
