'use strict';

// Hosted map rows, one version per load (id `<layer>:<loadId>:<sourceId>`). Every read is filtered to the
// layer's `currentVersion`, the caller's row ACL, the live parent gate and the layer's map entitlement.

const cosmos = require('../db/cosmos-nosql');
const { selectWhere, selectFor, eq } = require('./_sql');
const { readForLevel } = require('../helpers/access-sql');
const { hiddenProjectIdsFor } = require('./parent-gate');
const mapLayers = require('./map-layers');
const { logger } = require('../utils/logger');

const CONTAINER = 'mapFeatures';
const ENTITY = 'mapFeatures';
const PARTITION_FIELD = 'projectId';
const MAX_QUERY_POINTS = 4096;
const MAX_MATCHES = 100;
const PAGE_ROWS = 200;
// A read stops after this many rows even short of 101 features; a 4,096-point line splits into at most
// 2,048 rows, so 100 ordinary features fit well inside it.
const MAX_ROWS_READ = 5000;

// The spatial index covers Point, LineString, Polygon and MultiPolygon only, so multi-part lines and
// points are stored one part per row (`<id>~<n>`) and merged again on read.
const SPLIT = Object.freeze({ MultiLineString: 'LineString', MultiPoint: 'Point' });
const MERGE = Object.freeze({ LineString: 'MultiLineString', Point: 'MultiPoint' });
const QUERY_TYPES = new Set(['Point', 'LineString', 'Polygon', 'MultiPolygon']);
const SLIM = ['id', 'layer', 'sourceId', 'part', 'projectId', 'kind', 'label', 'read'];

function badRow(message) {
  return Object.assign(new Error(`[map] bad build row: ${message}`), { code: 'bad-row' });
}

/** The stored rows for one `features.ndjson` row: `level` becomes `read[]`, multi-part lines and points split. */
function storedRowsOf(row, layer, loadId) {
  if (!row || row.layer !== layer || row.loadId !== loadId || typeof row.sourceId !== 'string') {
    throw badRow(`row ${JSON.stringify(row && row.id)} is not of layer ${layer} load ${loadId}`);
  }
  if (row.id !== `${layer}:${loadId}:${row.sourceId}`) throw badRow(`id ${JSON.stringify(row.id)} does not match its source id`);
  if (!Number.isInteger(row.level) || row.level < 1 || row.level > 4) throw badRow(`row ${row.id} has level ${row.level}`);
  const { level, ...rest } = row;
  const base = { ...rest, read: readForLevel(level), geometryValid: true };
  const partType = row.geometry && SPLIT[row.geometry.type];
  if (!partType) return [base];
  return row.geometry.coordinates.map((coordinates, part) => ({
    ...base, id: `${row.id}~${part}`, part, geometry: { type: partType, coordinates }
  }));
}

/** Upserts every row; throws when any write failed, so the commit's redelivery writes them again. */
async function upsertRows(layer, rows) {
  const operations = rows.map(resourceBody => ({ operationType: 'Upsert', partitionKey: layer, resourceBody }));
  const result = await cosmos.bulkVerified(CONTAINER, operations);
  if (result.failed > 0) throw new Error(`[map] ${result.failed} of ${rows.length} row writes failed for ${layer}`);
  return result;
}

/** Ids and reasons of the load's rows whose geometry Cosmos reads as invalid. */
async function invalidGeometries(layer, loadId) {
  const spec = {
    query: 'SELECT c.id, ST_ISVALIDDETAILED(c.geometry).reason AS reason FROM c ' +
      'WHERE c.layer = @layer AND c.loadId = @loadId AND NOT ST_ISVALIDDETAILED(c.geometry).valid',
    parameters: [{ name: '@layer', value: layer }, { name: '@loadId', value: loadId }]
  };
  return (await cosmos.query(CONTAINER, spec, { partitionKey: layer })).items;
}

async function markInvalid(layer, ids) {
  const operations = ids.map(id => ({
    operationType: 'Patch', partitionKey: layer, id,
    resourceBody: { operations: [{ op: 'set', path: '/geometryValid', value: false }] }
  }));
  const result = await cosmos.bulkVerified(CONTAINER, operations);
  if (result.failed > 0) throw new Error(`[map] ${result.failed} validity marks failed for ${layer}`);
}

/**
 * The layer's current version, or null when the caller may read nothing in it: no committed version,
 * or a layer needing a map entitlement (`requiredMapLevel`) the caller lacks.
 */
async function readableVersion(layer, mapAccess) {
  const descriptor = await mapLayers.readDescriptor(layer);
  if (!descriptor || !descriptor.currentVersion) return null;
  const required = descriptor.requiredMapLevel || 0;
  if (required > 0 && !(mapAccess && (mapAccess.admin || mapAccess.level >= required))) return null;
  return descriptor.currentVersion;
}

/** Rows under a project this caller cannot read stay hidden whatever their own `read[]`. */
async function parentCriterion(access) {
  const hidden = await hiddenProjectIdsFor(access);
  if (hidden.length === 0) return null;
  return {
    clause: '(NOT IS_DEFINED(c.projectId) OR IS_NULL(c.projectId) OR NOT ARRAY_CONTAINS(@hiddenProjects, c.projectId))',
    params: [{ name: '@hiddenProjects', value: hidden }]
  };
}

async function versionCriteria(layer, version, access) {
  return [eq('layer', layer, '@layer'), eq('loadId', version, '@currentVersion'), await parentCriterion(access)];
}

const SLIM_SELECT = `VALUE { ${SLIM.map(f => `${JSON.stringify(f)}: c[${JSON.stringify(f)}]`).join(', ')} }`;

/** One row per source id; split parts join back into their multi-part geometry, in part order. */
function mergeParts(rows) {
  const bySource = new Map();
  for (const row of rows) {
    const list = bySource.get(row.sourceId) || [];
    list.push(row);
    bySource.set(row.sourceId, list);
  }
  return [...bySource.values()].map(parts => {
    const { part, ...first } = parts[0];
    if (part === undefined) return first;
    const id = first.id.replace(/~\d+$/, '');
    if (!first.geometry) return { ...first, id };
    const sorted = [...parts].sort((a, b) => a.part - b.part);
    return { ...first, id, geometry: { type: MERGE[first.geometry.type], coordinates: sorted.map(p => p.geometry.coordinates) } };
  });
}

/** One feature of the current version with every field the caller's level may see, or null. */
async function featureBySourceId({ layer, sourceId, access, mapAccess }) {
  const version = await readableVersion(layer, mapAccess);
  if (!version) return null;
  const criteria = [...await versionCriteria(layer, version, access), eq('sourceId', sourceId, '@sourceId')];
  const spec = selectWhere({ access, partitionField: PARTITION_FIELD, criteria, select: selectFor(ENTITY, access, PARTITION_FIELD) });
  const { items } = await cosmos.query(CONTAINER, spec, { partitionKey: layer });
  return items.length ? mergeParts(items)[0] : null;
}

/**
 * At most 100 features from a slim row query, counted after parts merge: pages until 101 distinct
 * features, the rows run out, or MAX_ROWS_READ rows (then `tooMany`, since the count is unknown).
 */
async function distinctFeatures(layer, criteria, access) {
  const spec = selectWhere({ access, partitionField: PARTITION_FIELD, criteria, select: SLIM_SELECT });
  const rows = [];
  const sources = new Set();
  let continuationToken;
  do {
    const page = await cosmos.query(CONTAINER, spec, { partitionKey: layer, maxItemCount: PAGE_ROWS, continuationToken });
    for (const row of page.items) {
      rows.push(row);
      sources.add(row.sourceId);
    }
    continuationToken = page.continuationToken;
  } while (continuationToken && sources.size <= MAX_MATCHES && rows.length < MAX_ROWS_READ);
  if (continuationToken && sources.size <= MAX_MATCHES) {
    logger.warn('[map] feature read stopped at the row bound', { layer, rows: rows.length, features: sources.size });
  }
  return { features: mergeParts(rows).slice(0, MAX_MATCHES), tooMany: sources.size > MAX_MATCHES || Boolean(continuationToken) };
}

/** Slim rows of one project in the current version, at most 100 features. */
async function projectFeatures({ layer, projectId, access, mapAccess }) {
  const version = await readableVersion(layer, mapAccess);
  if (!version) return [];
  const criteria = [...await versionCriteria(layer, version, access), eq('projectId', projectId, '@projectId')];
  return (await distinctFeatures(layer, criteria, access)).features;
}

function geometryError(code, message) {
  return Object.assign(new Error(message), { code, status: 400 });
}

/** Positions in a query geometry, a ring's closing one included (as the build job's shapely count); throws a 400-coded error for anything else. */
function pointCount(geometry) {
  if (!geometry || !QUERY_TYPES.has(geometry.type) || !Array.isArray(geometry.coordinates)) {
    throw geometryError('bad-geometry', `query geometry must be one of ${[...QUERY_TYPES].join(', ')}`);
  }
  const depth = { Point: 0, LineString: 1, Polygon: 2, MultiPolygon: 3 }[geometry.type];
  let positions = [geometry.coordinates];
  for (let i = 0; i < depth; i++) {
    if (!positions.every(Array.isArray)) throw geometryError('bad-geometry', 'query geometry coordinates are malformed');
    positions = positions.flat();
  }
  if (!positions.every(p => Array.isArray(p) && p.length >= 2 && p.every(Number.isFinite))) {
    throw geometryError('bad-geometry', 'query geometry positions must be [lon, lat] numbers');
  }
  return positions.length;
}

/**
 * Features of the current version that intersect `geometry`, valid geometry only. `tooMany` is true
 * when more than 100 features match; the geometry is refused, never truncated, above 4,096 positions.
 */
async function intersecting({ layer, geometry, access, mapAccess }) {
  const points = pointCount(geometry);
  if (points > MAX_QUERY_POINTS) {
    throw geometryError('geometry-too-large', `query geometry has ${points} points; the limit is ${MAX_QUERY_POINTS}`);
  }
  const version = await readableVersion(layer, mapAccess);
  if (!version) return { features: [], tooMany: false };
  const criteria = [
    ...await versionCriteria(layer, version, access),
    { clause: 'NOT (IS_BOOL(c.geometryValid) AND c.geometryValid = false)', params: [] },
    { clause: 'ST_INTERSECTS(c.geometry, @geometry)', params: [{ name: '@geometry', value: geometry }] }
  ];
  return distinctFeatures(layer, criteria, access);
}

module.exports = {
  CONTAINER,
  MAX_QUERY_POINTS,
  MAX_MATCHES,
  storedRowsOf,
  upsertRows,
  invalidGeometries,
  markInvalid,
  featureBySourceId,
  projectFeatures,
  intersecting
};
