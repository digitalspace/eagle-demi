'use strict';

// A group or inspection element that moves parent while the old copy cannot be deleted: the next push removes it.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../../src/db/cosmos-nosql');
const { logger } = require('../../../src/utils/logger');
const projects = require('../../../src/repositories/projects');
const inspections = require('../../../src/repositories/inspections');
const groupController = require('../../../src/controllers/nosql/group');
const inspectionController = require('../../../src/controllers/nosql/inspection');
const {
  GROUP_EAGLE_ID, ELEMENT_EAGLE_ID, INSPECTION_EAGLE_ID, STAFF,
  eagleGroup, eagleInspectionElement, storedProject, storedInspection, mockRes
} = require('../../helpers/eagle-mirror-fixtures');
const { mirrorStore } = require('../../helpers/mirror-store');

async function push(handler, eagleId, doc) {
  const res = mockRes();
  await handler({ params: { eagleId }, query: {}, user: STAFF, body: { doc } }, res);
  return res.statusCode;
}

/** The first delete answers 503, as Cosmos does under load; later ones land. */
function failFirstRemove(t) {
  const remove = cosmos.remove;
  let failed = false;
  t.mock.method(cosmos, 'remove', async (...args) => {
    if (!failed) {
      failed = true;
      throw Object.assign(new Error('service unavailable'), { code: 503 });
    }
    return remove(...args);
  });
}

test('test 11: a move whose old-copy delete fails answers 500, and the next push leaves one row', async (t) => {
  t.beforeEach(() => {
    for (const level of ['info', 'warn', 'error']) t.mock.method(logger, level, () => {});
    t.mock.method(projects, 'readByEagleId', async () => storedProject());
  });
  t.afterEach(() => t.mock.restoreAll());

  await t.test('group', async () => {
    const mirror = mirrorStore(t, [{
      container: 'groups', id: GROUP_EAGLE_ID, eagleId: GROUP_EAGLE_ID, projectId: '999',
      sourceSystem: 'eagle', read: ['sysadmin']
    }]);
    failFirstRemove(t);

    assert.strictEqual(await push(groupController.upsertFromEagle, GROUP_EAGLE_ID, eagleGroup()), 500);
    assert.strictEqual(await push(groupController.upsertFromEagle, GROUP_EAGLE_ID, eagleGroup()), 200);

    assert.deepStrictEqual(mirror.rows('groups').map(row => row.projectId), ['207']);
  });

  await t.test('inspection element', async () => {
    t.mock.method(inspections, 'findParent', async () => storedInspection());
    t.mock.method(inspections, 'setAclForElement', async () => ({ succeeded: 0, failed: 0 }));
    const mirror = mirrorStore(t, [{
      container: 'inspections', id: ELEMENT_EAGLE_ID, kind: 'InspectionElement', inspection: 'old-inspection',
      projectId: '207', sourceSystem: 'eagle', read: ['sysadmin', 'inspector', 'staff']
    }]);
    failFirstRemove(t);
    const handler = inspectionController.upsertElementFromEagle;

    assert.strictEqual(await push(handler, ELEMENT_EAGLE_ID, eagleInspectionElement()), 500);
    assert.strictEqual(await push(handler, ELEMENT_EAGLE_ID, eagleInspectionElement()), 200);

    assert.deepStrictEqual(mirror.rows('inspections').map(row => row.inspection), [INSPECTION_EAGLE_ID]);
  });
});
