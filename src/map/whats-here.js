'use strict';

// What is here: hosted and catalogue features touching up to 200 selections, each target answering on its
// own. A selection may be a feature of the caller's own import; imports are never targets.

const mapFeatures = require('../repositories/map-features');
const bcgw = require('./bcgw');
const imports = require('./imports');
const { LAYERS, IMPORT_ID } = require('./settings');
const { sameSpot, signedArea, openRing, normalise, densifyRing, selfCrosses } = require('./query-geometry');
const { mapLimit } = require('../utils/worker-pool');
const { logger } = require('../utils/logger');

const MAX_SELECTIONS = 200;
const MAX_CATALOGUE_TARGETS = 50;
// Cosmos queries in flight per request: selection reads, then ST_INTERSECTS across all hosted targets.
const MAX_COSMOS_IN_FLIGHT = 8;
const MAX_LASSO_VERTICES = 500;
const MAX_ID_LENGTH = 200;
// The import job keeps at most 50,000 features, numbered from 0.
const MAX_FEATURE_INDEX = 49999;
// Cosmos takes no multi-part line or point, and a MultiPolygon parameter is unproven, so a multi-part
// selection is queried part by part.
const QUERY_PART = Object.freeze({ MultiLineString: 'LineString', MultiPoint: 'Point', MultiPolygon: 'Polygon' });

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isLayer = key => typeof key === 'string' && Object.hasOwn(LAYERS, key);
const isLonLat = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;

/** A drawn polygon as one closed counter-clockwise ring with no edge over 10 km, or `{error}`. */
function lasso(geometry) {
  const rings = isObject(geometry) && geometry.type === 'Polygon' ? geometry.coordinates : null;
  if (!Array.isArray(rings) || rings.length !== 1 || !Array.isArray(rings[0]) || !rings[0].every(isLonLat)) {
    return { error: 'geometry must be a Polygon of one ring of [lon, lat] positions' };
  }
  const vertices = openRing(rings[0].filter((p, i, ring) => i === 0 || !sameSpot(p, ring[i - 1])));
  if (vertices.length < 3 || vertices.length > MAX_LASSO_VERTICES) return { error: `a lasso has 3 to ${MAX_LASSO_VERTICES} vertices` };
  if (signedArea(vertices) === 0) return { error: 'a lasso must enclose an area' };
  if (selfCrosses(vertices)) return { error: 'a lasso must not cross or touch itself' };
  const [ring] = normalise({ type: 'Polygon', coordinates: [vertices] }).coordinates;
  const dense = densifyRing(ring);
  if (dense.length > mapFeatures.MAX_QUERY_POINTS) {
    return { error: `a lasso this large has ${dense.length} positions once its edges are cut to 10 km; the limit is ${mapFeatures.MAX_QUERY_POINTS}` };
  }
  return { geometry: { type: 'Polygon', coordinates: [dense.map(([lon, lat]) => [lon, lat])] } };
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

/**
 * A hosted selection's geometry through the repository read, so the row ACL, parent gate and entitlement
 * apply. A row Cosmos marked invalid would match nothing, so it throws a 400-coded error instead.
 */
async function selectionShape(selection, index, ctx) {
  if (selection.geometry) return selection.geometry;
  if (selection.importId) return ctx.importShapes.get(importKey(selection.importId, selection.featureIndex)) || null;
  if (!ctx.allowed(selection.layer)) return null;
  const row = await mapFeatures.featureBySourceId({
    layer: selection.layer, sourceId: selection.sourceId, access: ctx.access, mapAccess: ctx.mapAccess
  });
  if (row && row.geometryValid === false) {
    throw Object.assign(new Error(`selection ${index}: the feature's geometry cannot be used for selection.`), { status: 400 });
  }
  return (row && row.geometry) || null;
}

/** The shape as the single-part, normalised geometries sent to ST_INTERSECTS, whatever its source. */
const queryParts = shape => (QUERY_PART[shape.type]
  ? shape.coordinates.map(coordinates => ({ type: QUERY_PART[shape.type], coordinates }))
  : [shape]).map(normalise);

const outcome = (found, tooMany, cap) => {
  const features = [...found.values()];
  return { status: tooMany || features.length > cap ? 'too-many' : 'ok', features: features.slice(0, cap) };
};

/** One ST_INTERSECTS per hosted layer and selection part, the layers taking turns for the shared slots. */
async function hostedTargets(layers, shapes, ctx) {
  const targets = layers.map(layer => ({ layer, found: new Map(), tooMany: false, failed: null }));
  const jobs = shapes.flatMap(queryParts).flatMap(geometry => targets.map(target => ({ target, geometry })));
  await mapLimit(jobs, MAX_COSMOS_IN_FLIGHT, async ({ target, geometry }) => {
    if (target.failed || target.tooMany || target.found.size > mapFeatures.MAX_MATCHES) return;
    if (Date.now() >= ctx.deadline) {
      target.failed = 'timeout';
      return;
    }
    try {
      const answer = await mapFeatures.intersecting({ layer: target.layer, geometry, access: ctx.access, mapAccess: ctx.mapAccess });
      target.tooMany = target.tooMany || answer.tooMany;
      for (const feature of answer.features) target.found.set(feature.id, feature);
    } catch (err) {
      if (!target.failed) logger.error('[map] what is here layer failed', { layer: target.layer, error: err.message, stack: err.stack });
      target.failed = 'error';
    }
  });
  return targets.map(({ layer, found, tooMany, failed }) => (failed
    ? { layer, status: failed, features: [] }
    : { layer, ...outcome(found, tooMany, mapFeatures.MAX_MATCHES) }));
}

// All selections go to the warehouse as one combined filter per pack: openmaps answers a MULTIPOLYGON or
// GEOMETRYCOLLECTION filter with the union of the single-shape matches.
async function catalogueTarget(objectName, shapes, ctx) {
  try {
    const { features, matched, exact, complete } = await bcgw.intersectingMany(objectName, shapes, { deadline: ctx.deadline });
    return { objectName, status: matched > bcgw.MAX_MATCHES ? 'too-many' : 'ok', matched, exact, complete, features };
  } catch (err) {
    if (!(err instanceof bcgw.BcgwError)) logger.error('[map] what is here catalogue failed', { objectName, error: err.message, stack: err.stack });
    return { objectName, status: err.reason === 'timeout' ? 'timeout' : 'error', features: [] };
  }
}

/**
 * Answers `input` (from parseInput). A hosted layer `allowed` refuses is no target, and a selection on it is
 * unavailable; `userId` owns the imports selections name. A Cosmos-invalid selection throws a 400-coded error.
 */
async function whatsHere(input, { access, mapAccess, allowed, userId }) {
  const ctx = { access, mapAccess, allowed, deadline: Date.now() + bcgw.BUDGET_MS };
  ctx.importShapes = await importShapes(input.selections, userId);
  const shapes = await mapLimit(input.selections, MAX_COSMOS_IN_FLIGHT, (selection, i) => selectionShape(selection, i, ctx));
  const usable = shapes.filter(Boolean);
  const unavailableSelections = shapes.flatMap((shape, i) => (shape ? [] : [i]));
  if (usable.length === 0) return { layers: [], catalogue: [], unavailableSelections };
  const [layers, catalogue] = await Promise.all([
    hostedTargets(input.layers.filter(allowed), usable, ctx),
    Promise.all(input.catalogue.map(objectName => catalogueTarget(objectName, usable, ctx)))
  ]);
  return { layers, catalogue, unavailableSelections };
}

module.exports = { MAX_SELECTIONS, parseInput, whatsHere };
