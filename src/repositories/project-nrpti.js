'use strict';

/**
 * The NRPTI sync's side of the projects container: the `sources.nrpti` summary block. Writer side
 * only, under systemAccess; no route reads through here.
 */

const cosmos = require('../db/cosmos-nosql');
const projects = require('./projects');
const { systemAccess } = require('../helpers/access-sql');
const { selectWhere, fetchAll } = require('./_sql');
const { groupByEagleId, eagleIdMap } = require('./project-links');

const SUMMARY_PATH = '/sources/nrpti';

async function patchSummary(id, summary) {
  return cosmos.patch(projects.CONTAINER, String(id), String(id), [
    { op: 'set', path: SUMMARY_PATH, value: summary }
  ]);
}

async function removeSummary(id) {
  return cosmos.patch(projects.CONTAINER, String(id), String(id), [{ op: 'remove', path: SUMMARY_PATH }]);
}

/** Every project id holding a summary, deleted rows included, so a clear reaches them too. */
async function listIdsWithSummary() {
  return fetchAll(projects.CONTAINER, selectWhere({
    access: systemAccess(),
    partitionField: projects.PARTITION_FIELD,
    criteria: [{ clause: 'IS_DEFINED(c.sources.nrpti)', params: [] }],
    select: 'VALUE c.id'
  }));
}

module.exports = {
  groupByEagleId,
  eagleIdMap,
  patchSummary,
  removeSummary,
  listIdsWithSummary
};
