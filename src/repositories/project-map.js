'use strict';

// The map's read of the `projects` container: active projects with a centroid, slim rows.

const { eq, isDefinedAndNotNull, selectWhere, selectFor, fetchAll } = require('./_sql');

const CONTAINER = 'projects';
const PARTITION_FIELD = 'id';
// About 400 projects today; a feed past this is a fault to fix, not a list to cut.
const MAP_CAP = 5000;

const FEED_FIELDS = ['id', 'read', 'isPublished', 'vis', 'pinsRead',
  'eagleId', 'name', 'projectType', 'isActive', 'eaCertificate', 'centroid', 'environmentalRegion'];

/** The feed fields of this caller's `selectFor` projection; `works` keeps each work's `workState`. */
function feedSelect(access) {
  const full = selectFor(CONTAINER, access, PARTITION_FIELD);
  // selectFor owns the level rule; '*' is level 0, every field.
  const projected = (field) => full === '*' || full.includes(`${JSON.stringify(field)}:`);
  const props = FEED_FIELDS.filter(projected).map(field => `${JSON.stringify(field)}: c[${JSON.stringify(field)}]`);
  if (projected('works')) {
    props.push('"works": ARRAY(SELECT VALUE {"workState": w.workState} FROM w IN c.works)');
  }
  return `VALUE { ${props.join(', ')} }`;
}

/** Rows of active projects with a centroid this caller may read; throws past MAP_CAP. */
async function listForMap(access) {
  const spec = selectWhere({
    access,
    partitionField: PARTITION_FIELD,
    criteria: [eq('isActive', true, '@isActive'), isDefinedAndNotNull('centroid.type')],
    // No TOP: the SDK runs a cross-partition TOP in pages of 10 rows, one round trip each.
    select: feedSelect(access)
  });
  const rows = await fetchAll(CONTAINER, spec);
  if (rows.length > MAP_CAP) throw new Error(`[project-map] more than ${MAP_CAP} projects match the map feed`);
  return rows;
}

module.exports = { listForMap, MAP_CAP };
