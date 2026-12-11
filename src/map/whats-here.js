'use strict';

// What is here: hosted and catalogue features touching up to 50 selections. Each target answers on its
// own, so one slow or failing layer leaves the others whole. A selection may be a feature of the caller's
// own import; imports are never targets.

const mapFeatures = require('../repositories/map-features');
const bcgw = require('./bcgw');
const imports = require('./imports');
const { LAYERS, IMPORT_ID } = require('./settings');
const { logger } = require('../utils/logger');

const MAX_SELECTIONS = 50;
const MAX_CATALOGUE_TARGETS = 5;
const MAX_LASSO_VERTICES = 500;
const MAX_ID_LENGTH = 200;
// The import job keeps at most 50,000 features, numbered from 0.
const MAX_FEATURE_INDEX = 49999;
// The spatial index takes no multi-part line or point, so such a selection is queried part by part.
const QUERY_PART = Object.freeze({ MultiLineString: 'LineString', MultiPoint: 'Point' });

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isLayer = key => typeof key === 'string' && Object.hasOwn(LAYERS, key);
const isLonLat = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;
const sameSpot = (a, b) => a[0] === b[0] && a[1] === b[1];

/** Twice the ring's signed area; positive when its vertices run counter-clockwise. */
function signedArea(vertices) {
  return vertices.reduce((sum, [x, y], i) => {
    const [nextX, nextY] = vertices[(i + 1) % vertices.length];
    return sum + x * nextY - nextX * y;
  }, 0);
}

/** A drawn polygon as one closed counter-clockwise ring: Cosmos reads a clockwise ring as the rest of the globe. */
function lasso(geometry) {
  const rings = isObject(geometry) && geometry.type === 'Polygon' ? geometry.coordinates : null;
  if (!Array.isArray(rings) || rings.length !== 1 || !Array.isArray(rings[0]) || !rings[0].every(isLonLat)) {
    return { error: 'geometry must be a Polygon of one ring of [lon, lat] positions' };
  }
  const ring = rings[0];
  const vertices = ring.length > 1 && sameSpot(ring[0], ring[ring.length - 1]) ? ring.slice(0, -1) : ring;
  if (vertices.length < 3 || vertices.length > MAX_LASSO_VERTICES) return { error: `a lasso has 3 to ${MAX_LASSO_VERTICES} vertices` };
  const area = signedArea(vertices);
  if (area === 0) return { error: 'a lasso must enclose an area' };
  const ordered = area > 0 ? vertices : [vertices[0], ...vertices.slice(1).reverse()];
  return { geometry: { type: 'Polygon', coordinates: [[...ordered, ordered[0]].map(([lon, lat]) => [lon, lat])] } };
}

function parseSelection(selection) {
  const keys = isObject(selection) ? Object.keys(selection).sort().join(',') : '';
  if (keys === 'geometry') return lasso(selection.geometry);
  if (keys === 'featureIndex,importId') {
    const { importId, featureIndex } = selection;
    if (typeof importId !== 'string' || !IMPORT_ID.test(importId) || !Number.isInteger(featureIndex) || featureIndex < 0 || featureIndex > MAX_FEATURE_INDEX) {
      return { error: 'needs an import id and a featureIndex' };
    }
    return { importId, featureIndex };
  }
  if (keys !== 'id,layer') return { error: 'must be {layer, id}, {importId, featureIndex} or {geometry}' };
  const { layer, id } = selection;
  if (!isLayer(layer) || typeof id !== 'string' || id === '' || id.length > MAX_ID_LENGTH) {
    return { error: 'needs a hosted layer key and a feature id' };
  }
  return { layer, sourceId: id };
}

/** The request body as `{selections, layers, catalogue}`, or `{error}` for a 400. */
function parseInput(body) {
  const { selections, layers = [], catalogue = [], ...rest } = isObject(body) ? body : {};
  const unknown = Object.keys(rest)[0];
  if (unknown) return { error: `unknown parameter: ${unknown}` };
  if (!Array.isArray(selections) || selections.length === 0 || selections.length > MAX_SELECTIONS) {
    return { error: `selections must list 1 to ${MAX_SELECTIONS} items.` };
  }
  if (!Array.isArray(layers) || !layers.every(isLayer)) return { error: 'layers must list hosted layer keys.' };
  if (!Array.isArray(catalogue) || catalogue.length > MAX_CATALOGUE_TARGETS || !catalogue.every(bcgw.isObjectName)) {
    return { error: `catalogue must list at most ${MAX_CATALOGUE_TARGETS} SCHEMA.OBJECT names.` };
  }
  if (layers.length + catalogue.length === 0) return { error: 'name at least one target in layers or catalogue.' };
  const parsed = selections.map(parseSelection);
  const bad = parsed.findIndex(selection => selection.error);
  if (bad >= 0) return { error: `selection ${bad}: ${parsed[bad].error}.` };
  return { selections: parsed, layers: [...new Set(layers)], catalogue: [...new Set(catalogue)] };
}

const importKey = (importId, featureIndex) => `${importId}:${featureIndex}`;

/** Geometry of every own-import selection, one file read per import. Another user's import gives nothing. */
async function importShapes(selections, userId) {
  const wanted = new Map();
  for (const { importId, featureIndex } of selections) {
    if (importId) wanted.set(importId, [...(wanted.get(importId) || []), featureIndex]);
  }
  const shapes = new Map();
  if (!userId) return shapes;
  await Promise.all([...wanted].map(async ([importId, indexes]) => {
    try {
      for (const [index, geometry] of await imports.importShapes(userId, importId, indexes)) shapes.set(importKey(importId, index), geometry);
    } catch (err) {
      logger.error('[map] what is here import read failed', { importId, error: err.message, stack: err.stack });
    }
  }));
  return shapes;
}

/** A hosted selection's geometry through the repository read, so the row ACL, parent gate and entitlement apply. */
async function selectionShape(selection, ctx) {
  if (selection.geometry) return selection.geometry;
  if (selection.importId) return ctx.importShapes.get(importKey(selection.importId, selection.featureIndex)) || null;
  if (!ctx.allowed(selection.layer)) return null;
  const row = await mapFeatures.featureBySourceId({
    layer: selection.layer, sourceId: selection.sourceId, access: ctx.access, mapAccess: ctx.mapAccess
  });
  return (row && row.geometry) || null;
}

const queryParts = shape => QUERY_PART[shape.type]
  ? shape.coordinates.map(coordinates => ({ type: QUERY_PART[shape.type], coordinates }))
  : [shape];

const outcome = (found, tooMany, cap) => {
  const features = [...found.values()];
  return { status: tooMany || features.length > cap ? 'too-many' : 'ok', features: features.slice(0, cap) };
};

async function hostedTarget(layer, shapes, ctx) {
  const found = new Map();
  let tooMany = false;
  try {
    for (const shape of shapes.flatMap(queryParts)) {
      if (Date.now() >= ctx.deadline) return { layer, status: 'timeout', features: [] };
      const answer = await mapFeatures.intersecting({ layer, geometry: shape, access: ctx.access, mapAccess: ctx.mapAccess });
      tooMany = tooMany || answer.tooMany;
      for (const feature of answer.features) found.set(feature.id, feature);
      if (tooMany || found.size > mapFeatures.MAX_MATCHES) break;
    }
  } catch (err) {
    logger.error('[map] what is here layer failed', { layer, error: err.message, stack: err.stack });
    return { layer, status: 'error', features: [] };
  }
  return { layer, ...outcome(found, tooMany, mapFeatures.MAX_MATCHES) };
}

// One warehouse call per selection: joining overlapping shapes into one multi-geometry filter is
// untested against the warehouse.
async function catalogueTarget(objectName, shapes, ctx) {
  try {
    const answers = await Promise.all(shapes.map(shape => bcgw.intersecting(objectName, shape, { deadline: ctx.deadline })));
    const found = new Map();
    // GeoServer gives no stable id to a feature of a keyless table; each such feature is kept.
    answers.flatMap(answer => answer.features).forEach((feature, i) => found.set(feature.id ?? `unkeyed:${i}`, feature));
    return { objectName, ...outcome(found, answers.some(answer => answer.matched > bcgw.MAX_MATCHES), bcgw.MAX_MATCHES) };
  } catch (err) {
    if (!(err instanceof bcgw.BcgwError)) logger.error('[map] what is here catalogue failed', { objectName, error: err.message, stack: err.stack });
    return { objectName, status: err.reason === 'timeout' ? 'timeout' : 'error', features: [] };
  }
}

/**
 * Answers `input` (from parseInput). `allowed(layer)` says whether the caller may use a hosted layer;
 * a target it refuses is left out, and a selection on it is reported unavailable like an unknown id.
 * `userId` owns the imports a selection may name.
 */
async function whatsHere(input, { access, mapAccess, allowed, userId }) {
  const ctx = { access, mapAccess, allowed, deadline: Date.now() + bcgw.BUDGET_MS };
  ctx.importShapes = await importShapes(input.selections, userId);
  const shapes = await Promise.all(input.selections.map(selection => selectionShape(selection, ctx)));
  const usable = shapes.filter(Boolean);
  const unavailableSelections = shapes.flatMap((shape, i) => (shape ? [] : [i]));
  if (usable.length === 0) return { layers: [], catalogue: [], unavailableSelections };
  const [layers, catalogue] = await Promise.all([
    Promise.all(input.layers.filter(allowed).map(layer => hostedTarget(layer, usable, ctx))),
    Promise.all(input.catalogue.map(objectName => catalogueTarget(objectName, usable, ctx)))
  ]);
  return { layers, catalogue, unavailableSelections };
}

module.exports = { MAX_SELECTIONS, parseInput, whatsHere };
