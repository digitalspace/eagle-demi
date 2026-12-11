'use strict';

// Hosted map rows, one version per load (id `<layer>:<loadId>:<sourceId>`). Every read is filtered to the
// layer's `currentVersion`, the caller's row ACL, the live parent gate and the layer's map entitlement.

const cosmos = require('../db/cosmos-nosql');
const { selectWhere, selectFor, eq } = require('./_sql');
const { readForLevel } = require('../helpers/access-sql');
const { hiddenProjectIdsFor } = require('./parent-gate');
const mapLayers = require('./map-layers');

const CONTAINER = 'mapFeatures';
const ENTITY = 'mapFeatures';
const PARTITION_FIELD = 'projectId';
const MAX_QUERY_POINTS = 4096;
const MAX_MATCHES = 100;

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

const slimSelect = top => `TOP ${top} VALUE { ${SLIM.map(f => `${JSON.stringify(f)}: c[${JSON.stringify(f)}]`).join(', ')} }`;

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

/** Slim rows of one project in the current version, at most 100 features. */
async function projectFeatures({ layer, projectId, access, mapAccess }) {
  const version = await readableVersion(layer, mapAccess);
  if (!version) return [];
  const criteria = [...await versionCriteria(layer, version, access), eq('projectId', projectId, '@projectId')];
  const spec = selectWhere({ access, partitionField: PARTITION_FIELD, criteria, select: slimSelect(MAX_MATCHES + 1) });
  const { items } = await cosmos.query(CONTAINER, spec, { partitionKey: layer });
  return mergeParts(items).slice(0, MAX_MATCHES);
}

function geometryError(code, message) {
  return Object.assign(new Error(message), { code, status: 400 });
}

/** Number of positions in a query geometry; throws a 400-coded error for anything else. */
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
 * when more than 100 rows match; the geometry is refused, never truncated, above 4,096 points.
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
  const spec = selectWhere({ access, partitionField: PARTITION_FIELD, criteria, select: slimSelect(MAX_MATCHES + 1) });
  const { items } = await cosmos.query(CONTAINER, spec, { partitionKey: layer });
  return { features: mergeParts(items.slice(0, MAX_MATCHES)), tooMany: items.length > MAX_MATCHES };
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
