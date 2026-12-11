'use strict';

const projects = require('./projects');
const documents = require('./documents');
const chunks = require('./chunks');
const passages = require('./passages');
const commentPeriods = require('./comment-periods');
const comments = require('./comments');
const notifications = require('./notifications');
const lists = require('./lists');
const updates = require('./updates');
const users = require('./users');
const groups = require('./groups');
const { inspections, inspectionElements, inspectionItems } = require('./inspections');
const mines = require('./mines');
const regulatoryRecords = require('./regulatory-records');
const mapFeatures = require('./map-features');
// Keyed on AI SEARCH field names, not Cosmos ones — the indexer renames columns
// (/demi/access/attribute-level-access/ "Registered entities").
const indexProjects = require('./index-projects');
const indexDocuments = require('./index-documents');

/** Every entity with a field catalog. An entity absent here has no policy, so it has no response. */
const CATALOGS = {
  projects,
  documents,
  chunks,
  passages,
  commentPeriods,
  comments,
  notifications,
  lists,
  updates,
  users,
  groups,
  inspections,
  inspectionElements,
  inspectionItems,
  mines,
  regulatoryRecords,
  mapFeatures,
  'index-projects': indexProjects,
  'index-documents': indexDocuments
};

/** Throws rather than returning an empty catalog: no policy must never read as "nothing hidden". */
function catalogFor(entity) {
  const catalog = CATALOGS[entity];
  if (!catalog) throw new Error(`[vis] no field catalog for entity: ${entity}`);
  return catalog;
}

module.exports = { catalogFor, CATALOGS };
