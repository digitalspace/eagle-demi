'use strict';

// In-memory Cosmos for the map repositories: point reads, etag-guarded replace, patch, bulk, and the
// few queries they send, answered from the bound parameters rather than by parsing SQL.

const cosmos = require('../../src/db/cosmos-nosql');
const { forgetParents } = require('../../src/repositories/parent-gate');

const fail = (code, message) => Object.assign(new Error(message), { code });

function setPath(item, path, value) {
  const keys = path.split('/').filter(Boolean);
  let target = item;
  for (const key of keys.slice(0, -1)) target = target[key] ??= {};
  target[keys.at(-1)] = value;
}

/** A `VALUE { "f": c["f"], ... }` projection keeps only the named fields Cosmos would return. */
function projected(query, row) {
  const fields = [...query.matchAll(/"([^"]+)": c\["[^"]+"\]/g)].map(m => m[1]);
  if (!/^SELECT (TOP \d+ )?VALUE \{/.test(query) || fields.length === 0) return row;
  return Object.fromEntries(fields.filter(f => row[f] !== undefined).map(f => [f, row[f]]));
}

/**
 * `projects` are project rows (`{id, read}`); `invalid` names feature ids Cosmos would call invalid.
 * Returns the store: `layers` and `features` maps by id, and `bulkCalls` counting row writes.
 */
function mapStore(t, { projects = [], invalid = [] } = {}) {
  forgetParents();
  t.after(() => forgetParents());
  const state = { layers: new Map(), features: new Map(), bulkCalls: 0, specs: [], pages: 0 };
  let etag = 0;
  const stamp = item => { item._etag = `"e${++etag}"`; return structuredClone(item); };
  const bump = id => stamp(state.layers.get(id));
  state.bumpEtag = bump;

  t.mock.method(cosmos, 'readItem', async (container, id) => {
    const item = container === 'mapLayers' ? state.layers.get(id) : state.features.get(id);
    return item ? structuredClone(item) : null;
  });
  t.mock.method(cosmos, 'create', async (container, item) => {
    if (state.layers.has(item.id)) throw fail(409, 'conflict');
    state.layers.set(item.id, structuredClone(item));
    return bump(item.id);
  });
  t.mock.method(cosmos, 'replace', async (container, id, _pk, item, ifMatch) => {
    const stored = state.layers.get(id);
    if (!stored || stored._etag !== ifMatch) throw fail(412, 'precondition failed');
    state.layers.set(id, structuredClone(item));
    return bump(id);
  });
  t.mock.method(cosmos, 'patch', async (container, id, _pk, operations) => {
    const stored = state.layers.get(id);
    if (!stored) throw fail(404, 'not found');
    for (const { path, value } of operations) setPath(stored, path, structuredClone(value));
    return bump(id);
  });
  t.mock.method(cosmos, 'bulkVerified', async (container, operations) => {
    state.bulkCalls += 1;
    for (const op of operations) {
      if (op.operationType === 'Upsert') state.features.set(op.resourceBody.id, structuredClone(op.resourceBody));
      if (op.operationType === 'Delete') state.features.delete(op.id);
      if (op.operationType === 'Patch') {
        for (const { path, value } of op.resourceBody.operations) setPath(state.features.get(op.id), path, value);
      }
    }
    return { succeeded: operations.length, failed: 0 };
  });
  t.mock.method(cosmos, 'query', async (container, spec, options = {}) => {
    state.specs.push({ container, spec });
    const bound = Object.fromEntries(spec.parameters.map(p => [p.name, p.value]));
    if (container === 'projects') {
      const ids = bound['@ids'];
      const linked = p => !spec.query.includes('IS_NUMBER(c.trackProjectId)') || typeof p.trackProjectId === 'number';
      return { items: projects.filter(p => (!ids || ids.includes(p.id)) && linked(p)).map(p => structuredClone(p)) };
    }
    if (container === 'mapLayers' && !bound['@statuses']) {
      // listLoads: newest first, optionally one layer.
      return { items: [...state.layers.values()].filter(item => item.type === 'load' && (!bound['@layer'] || item.layer === bound['@layer']))
        .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).map(item => structuredClone(item)) };
    }
    if (container === 'mapLayers') {
      const uncleared = spec.query.includes('NOT IS_DEFINED(c.rowsClearedAt)');
      return { items: [...state.layers.values()].filter(item => item.type === 'load' && bound['@statuses'].includes(item.status) &&
        (!uncleared || item.rowsClearedAt === undefined)).map(item => structuredClone(item)) };
    }
    if (container !== 'mapFeatures') return { items: [] };
    if (spec.query.includes('ST_ISVALIDDETAILED')) {
      return { items: invalid.filter(id => state.features.get(id)?.loadId === bound['@loadId']).map(id => ({ id, reason: 'self-intersection' })) };
    }
    const hidden = bound['@hiddenProjects'] || [];
    const validOnly = spec.query.includes('c.geometryValid = false');
    const items = [...state.features.values()].filter(row => row.layer === bound['@layer'] &&
      !(validOnly && row.geometryValid === false) &&
      (bound['@currentVersion'] === undefined || row.loadId === bound['@currentVersion']) &&
      !hidden.includes(row.projectId) &&
      (bound['@sourceId'] === undefined || row.sourceId === bound['@sourceId']) &&
      (bound['@projectId'] === undefined || row.projectId === bound['@projectId']) &&
      (bound['@sourceIds'] === undefined || bound['@sourceIds'].includes(row.sourceId)) &&
      (bound['@loadId'] === undefined || row.loadId === bound['@loadId']))
      .map(row => (spec.query.startsWith('SELECT VALUE c.id ') ? row.id : projected(spec.query, row)));
    if (!options.maxItemCount) return { items: structuredClone(items) };
    const from = Number(options.continuationToken || 0);
    const to = from + options.maxItemCount;
    state.pages += 1;
    return { items: structuredClone(items.slice(from, to)), continuationToken: to < items.length ? String(to) : undefined };
  });
  return state;
}

module.exports = { mapStore };
