'use strict';

// The map's filter codes for a project's type and environmental region, from their stored names.

const PROJECT_TYPES = require('../data/project-types.json');
const ENVIRONMENTAL_REGIONS = require('../data/environmental-regions.json');
const { PROJECT_TYPE_SPELLINGS, spellingsOf } = require('../helpers/spellings');

const codeByName = (rows) => new Map(rows.map(row => [row.name, row.code]));
const TYPE_CODES = codeByName(PROJECT_TYPES);
const REGION_CODES = codeByName(ENVIRONMENTAL_REGIONS);

/** Code of a type stored in either Eagle's or Track's spelling; null for an unlisted one. */
function typeCodeOf(projectType) {
  const name = spellingsOf(PROJECT_TYPE_SPELLINGS, projectType).find(spelling => TYPE_CODES.has(spelling));
  return name === undefined ? null : TYPE_CODES.get(name);
}

/** Code of a Track `region_env` name; null for an unlisted one. */
const regionCodeOf = (name) => REGION_CODES.get(name) ?? null;

module.exports = { PROJECT_TYPES, ENVIRONMENTAL_REGIONS, typeCodeOf, regionCodeOf };
