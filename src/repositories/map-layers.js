'use strict';

// One descriptor per layer (id = layer key) and one record per load (id `load:<loadId>`; a load id has
// no colon, so they never collide). No row ACL: only the map admin routes and the commit read it.

const cosmos = require('../db/cosmos-nosql');
const { pageOptions } = require('./_sql');
const { levelOfRead } = require('../helpers/access-sql');
const projects = require('./projects');

const CONTAINER = 'mapLayers';
const LOAD_PREFIX = 'load:';

const loadRecordId = loadId => `${LOAD_PREFIX}${loadId}`;

/** The descriptor with its `_etag`, or null before the layer's first commit. */
function readDescriptor(layer) {
  return cosmos.readItem(CONTAINER, layer, layer);
}

/** The descriptor, created empty when missing. A lost create race re-reads the winner's. */
async function ensureDescriptor(layer, fields = {}) {
  const found = await readDescriptor(layer);
  if (found) return found;
  const item = {
    id: layer, type: 'layer', layer, currentVersion: null, previousVersion: null, versionStartedAt: null,
    commitLoad: null, commitLeaseUntil: null, ...fields
  };
  try {
    return await cosmos.create(CONTAINER, item);
  } catch (err) {
    if (err.code !== 409) throw err;
    return readDescriptor(layer);
  }
}

/** Writes `descriptor` only over the revision its `_etag` names, else throws 412 and nothing changes. */
function replaceDescriptor(descriptor) {
  if (!descriptor._etag) throw new Error(`[map] descriptor ${descriptor.id} has no etag to guard the write`);
  return cosmos.replace(CONTAINER, descriptor.id, descriptor.id, descriptor, descriptor._etag);
}

function readLoad(loadId) {
  const id = loadRecordId(loadId);
  return cosmos.readItem(CONTAINER, id, id);
}

function createLoad(record) {
  const id = loadRecordId(record.loadId);
  return cosmos.create(CONTAINER, { ...record, id, type: 'load' });
}

function patchLoad(loadId, operations) {
  const id = loadRecordId(loadId);
  return cosmos.patch(CONTAINER, id, id, operations);
}

const LOAD_SUMMARY = 'c.loadId, c.layer, c.status, c.startedAt, c.finishedAt, c.uploadedBy, c.digest, ' +
  'c.allowShrink, c.attempts, c.rebuildOf, c.reason, c.counts';

/** Load records newest first, without the report body; `layer` narrows to one layer. */
async function listLoads({ layer, pageSize, continuationToken } = {}) {
  const parameters = [{ name: '@type', value: 'load' }];
  let where = 'c.type = @type';
  if (layer) {
    where += ' AND c.layer = @layer';
    parameters.push({ name: '@layer', value: layer });
  }
  const spec = { query: `SELECT ${LOAD_SUMMARY} FROM c WHERE ${where} ORDER BY c.startedAt DESC`, parameters };
  const page = await cosmos.query(CONTAINER, spec, pageOptions({ pageSize, continuationToken }));
  return { items: page.items, continuationToken: page.continuationToken || null };
}

/**
 * Live ladder level of each project id, read past every ACL (the commit has no caller). A project
 * with no row is left out, so the caller decides what a missing project means.
 */
async function liveProjectLevels(ids) {
  if (ids.length === 0) return new Map();
  const spec = {
    query: 'SELECT c.id, c.read FROM c WHERE ARRAY_CONTAINS(@ids, c.id)',
    parameters: [{ name: '@ids', value: ids }]
  };
  const { items } = await cosmos.query(projects.CONTAINER, spec, {});
  return new Map(items.map(row => [String(row.id), levelOfRead(row.read)]));
}

/** Load records in any of `statuses`, every layer. Few: only loads still moving or not yet cleaned up. */
async function loadsInStatus(statuses, { rowsUncleared = false } = {}) {
  const cleared = rowsUncleared ? ' AND NOT IS_DEFINED(c.rowsClearedAt)' : '';
  const spec = {
    query: `SELECT * FROM c WHERE c.type = @type AND ARRAY_CONTAINS(@statuses, c.status)${cleared}`,
    parameters: [{ name: '@type', value: 'load' }, { name: '@statuses', value: [...statuses] }]
  };
  return (await cosmos.query(CONTAINER, spec, {})).items;
}

/** Bytes Defender scanned for loads settled in `[from, to)`, for the map scan-cap alert. */
async function scannedBytesBetween(from, to) {
  // IS_NUMBER: one null makes Cosmos return undefined for the whole SUM.
  const total = await cosmos.queryValue(CONTAINER, {
    query: 'SELECT VALUE SUM(c.scanSizeBytes) FROM c ' +
      'WHERE c.type = @type AND c.scannedAt >= @from AND c.scannedAt < @to AND IS_NUMBER(c.scanSizeBytes)',
    parameters: [{ name: '@type', value: 'load' }, { name: '@from', value: from }, { name: '@to', value: to }]
  });
  return Number(total) || 0;
}

/** `{trackId, projectId, level}` for every project with a Track id, read past every ACL for `link.json`. */
async function trackProjectLinks() {
  const spec = {
    query: 'SELECT c.id, c.trackProjectId, c.read FROM c WHERE IS_NUMBER(c.trackProjectId)',
    parameters: []
  };
  const { items } = await cosmos.query(projects.CONTAINER, spec, {});
  return items.map(row => ({ trackId: String(row.trackProjectId), projectId: String(row.id), level: levelOfRead(row.read) }));
}

module.exports = {
  CONTAINER,
  loadRecordId,
  readDescriptor,
  ensureDescriptor,
  replaceDescriptor,
  readLoad,
  createLoad,
  patchLoad,
  listLoads,
  loadsInStatus,
  scannedBytesBetween,
  liveProjectLevels,
  trackProjectLinks
};
