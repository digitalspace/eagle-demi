'use strict';

/**
 * BC Geographic Warehouse (openmaps) lookups for catalogue layers the map shows. The host is fixed and
 * every parameter is built here, so a caller picks only a layer name and a place, never a URL.
 */

const { logger } = require('../utils/logger');
const { labelColumns, nameOf } = require('./bcgw-labels');

const HOST = 'openmaps.gov.bc.ca';
const OBJECT_NAME = /^[A-Z0-9_]{1,64}\.[A-Z0-9_]{1,128}$/;
// Some layers key features by name, spaces included. A comma would start a second id in the warehouse's list.
const FEATURE_ID_SUFFIX = /^[^,\p{Cc}]{1,100}$/u;
// The geometry column name goes into a CQL filter, so it must be a bare identifier.
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const CALL_TIMEOUT_MS = 8000;
// Under APIM's 30 s, for an operation that makes several calls.
const BUDGET_MS = 20000;
const MAX_IN_FLIGHT = 8;
const MAX_BYTES = {
  capabilities: 256 * 1024,
  schema: 64 * 1024,
  feature: 256 * 1024,
  bounds: 2 * 1024 * 1024,
  matches: 1024 * 1024
};
const MAX_MATCHES = 100;
// A stored hosted-layer geometry, the largest selection, holds at most 4,096 points.
const MAX_OUTLINE_POSITIONS = 4096;
// Packs a layer may take from one request's budget; the shapes past them are reported unchecked.
const MAX_PACKS = 4;
const SCHEMA_TTL_MS = 24 * 60 * 60 * 1000;
const NEAREST_WINDOWS_DEGREES = [0.5, 4, 32];
// OGC 0.28 mm pixel; halved for MapLibre's 512 px tiles.
const SCALE_AT_ZOOM_ZERO = 559082264.028 / 2;
const MAX_ZOOM = 24;

// The warehouse answers a request it cannot serve with 200 and this XML, whatever format was asked.
const OWS_EXCEPTION = /<(?:\w+:)?ExceptionReport\b/;
const MAX_SCALE = /<MaxScaleDenominator>\s*([\d.eE+-]+)\s*<\/MaxScaleDenominator>/g;

class BcgwError extends Error {
  /** `reason`: `invalid` (refused before any call), `unknown` (no such layer), `timeout`, `too-large` or `error`. */
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const isObjectName = name => typeof name === 'string' && OBJECT_NAME.test(name);

/** At most `max` calls at once; `acquire` waits for a free slot until the deadline. */
function limiter(max) {
  let inFlight = 0;
  const waiting = [];
  const acquire = (deadline) => {
    if (inFlight < max) {
      inFlight++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {};
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(waiter), 1);
        reject(new BcgwError('timeout', 'no free slot before the deadline'));
      }, Math.max(0, deadline - Date.now()));
      waiter.resolve = () => { clearTimeout(timer); resolve(); };
      waiting.push(waiter);
    });
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next.resolve();
    else inFlight--;
  };
  return { acquire, release };
}

const slots = limiter(MAX_IN_FLIGHT);

async function readCappedBuffer(res, maxBytes) {
  if (Number(res.headers.get('content-length')) > maxBytes) {
    await res.body?.cancel();
    throw new BcgwError('too-large', `answer over ${maxBytes} bytes`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body || []) {
    size += chunk.length;
    // Leaving the loop cancels the stream, so the rest is never downloaded.
    if (size > maxBytes) throw new BcgwError('too-large', `answer over ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function failureOf(err) {
  if (err instanceof BcgwError) return err;
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return new BcgwError('timeout', 'no answer in time');
  return new BcgwError('error', err && err.message);
}

/** One request to the layer's own OWS endpoint; resolves to the body text. */
async function call(objectName, op, params, { maxBytes, deadline, post = false }) {
  const url = `https://${HOST}/geo/pub/${objectName}/ows`;
  const query = new URLSearchParams(params).toString();
  let acquired = false;
  try {
    await slots.acquire(deadline);
    acquired = true;
    const remaining = Math.min(CALL_TIMEOUT_MS, deadline - Date.now());
    if (remaining <= 0) throw new BcgwError('timeout', 'budget spent before the call');
    // A redirect could lead off the fixed host, so it fails the call.
    const res = await fetch(post ? url : `${url}?${query}`, {
      method: post ? 'POST' : 'GET',
      headers: post ? { 'Content-Type': 'application/x-www-form-urlencoded' } : undefined,
      body: post ? query : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(remaining)
    });
    if (!res.ok) {
      await res.body?.cancel();
      // openmaps answers a layer it does not publish with 404 on the layer's own endpoint.
      throw new BcgwError(res.status === 404 ? 'unknown' : 'error', `HTTP ${res.status}`);
    }
    const text = (await readCappedBuffer(res, maxBytes)).toString('utf8');
    if (OWS_EXCEPTION.test(text)) {
      const code = /exceptionCode="([^"]+)"/.exec(text);
      throw new BcgwError('error', `exception report ${code ? code[1] : ''}`.trim());
    }
    return text;
  } catch (err) {
    const failure = failureOf(err);
    logger.warn('[bcgw] call failed', { objectName, op, reason: failure.reason, error: failure.message });
    throw failure;
  } finally {
    if (acquired) slots.release();
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new BcgwError('error', 'unreadable JSON');
  }
}

function getFeatureParams(objectName, extra) {
  return {
    service: 'WFS',
    version: '2.0.0',
    request: 'GetFeature',
    typeNames: `pub:${objectName}`,
    outputFormat: 'application/json',
    srsName: 'EPSG:4326',
    count: '1',
    ...extra
  };
}

async function firstFeature(objectName, op, extra, options) {
  const body = parseJson(await call(objectName, op, getFeatureParams(objectName, extra), options));
  const features = body && Array.isArray(body.features) ? body.features : [];
  return features[0] || null;
}

/** [west, south, east, north] of a GeoJSON geometry, or null when it has no coordinates. */
function boundsOf(geometry) {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  const walk = (node) => {
    if (!Array.isArray(node) || node.length === 0) return;
    if (typeof node[0] === 'number') {
      box[0] = Math.min(box[0], node[0]);
      box[1] = Math.min(box[1], node[1]);
      box[2] = Math.max(box[2], node[0]);
      box[3] = Math.max(box[3], node[1]);
      return;
    }
    node.forEach(walk);
  };
  walk(geometry && geometry.coordinates);
  return Number.isFinite(box[0]) ? box : null;
}

function requireObjectName(objectName) {
  if (!isObjectName(objectName)) throw new BcgwError('invalid', 'object name must be SCHEMA.OBJECT');
}

const schemas = new Map();

/** The layer's geometry column and other columns, from DescribeFeatureType; kept a day per layer. */
async function schemaOf(objectName, deadline) {
  const kept = schemas.get(objectName);
  if (kept && kept.expiresAt > Date.now()) return kept;
  const body = parseJson(await call(objectName, 'schema', {
    service: 'WFS',
    version: '2.0.0',
    request: 'DescribeFeatureType',
    typeNames: `pub:${objectName}`,
    outputFormat: 'application/json'
  }, { maxBytes: MAX_BYTES.schema, deadline }));
  const columns = (body && Array.isArray(body.featureTypes) && body.featureTypes[0] && body.featureTypes[0].properties) || [];
  const geometry = (columns.find(column => String(column.type || '').startsWith('gml:')) || {}).name;
  if (!geometry || !COLUMN.test(geometry)) throw new BcgwError('error', 'layer has no usable geometry column');
  const attributes = columns.map(column => column.name).filter(name => typeof name === 'string' && name !== geometry && COLUMN.test(name));
  const schema = { geometry, attributes, expiresAt: Date.now() + SCHEMA_TTL_MS };
  schemas.set(objectName, schema);
  return schema;
}

/** Lowest map zoom the warehouse draws the layer at; null when it declares no limit. */
async function minZoom(objectName, { deadline = Date.now() + BUDGET_MS } = {}) {
  requireObjectName(objectName);
  const body = await call(objectName, 'min-zoom', { service: 'WMS', version: '1.3.0', request: 'GetCapabilities' },
    { maxBytes: MAX_BYTES.capabilities, deadline });
  const scales = [...body.matchAll(MAX_SCALE)].map(found => Number(found[1])).filter(value => value > 0);
  // A style can limit each rule; the layer draws as soon as the loosest one does.
  if (scales.length === 0) return null;
  const zoom = Math.ceil(Math.log2(SCALE_AT_ZOOM_ZERO / Math.max(...scales)));
  return Math.max(0, Math.min(zoom, MAX_ZOOM));
}

/** Bounds of a feature near the point, searching wider windows in turn; null when none is in reach. */
async function nearest(objectName, lon, lat, { deadline = Date.now() + BUDGET_MS } = {}) {
  requireObjectName(objectName);
  for (const half of NEAREST_WINDOWS_DEGREES) {
    const window = [Math.max(lon - half, -180), Math.max(lat - half, -90), Math.min(lon + half, 180), Math.min(lat + half, 90)];
    let feature;
    try {
      // CRS84 states longitude first; WFS 2.0 reads a bare EPSG:4326 box as latitude first.
      feature = await firstFeature(objectName, 'nearest', { bbox: `${window.join(',')},urn:ogc:def:crs:OGC:1.3:CRS84` },
        { maxBytes: MAX_BYTES.feature, deadline });
    } catch (err) {
      // A feature too heavy to carry still says the layer has something in this window.
      if (err.reason === 'too-large') return window;
      throw err;
    }
    if (feature) return boundsOf(feature.geometry) || window;
  }
  return null;
}

/** Bounds of one feature by its WFS id (`SCHEMA.OBJECT.<id>`); null when the warehouse has no such feature. */
async function featureBounds(objectName, featureId, { deadline = Date.now() + BUDGET_MS } = {}) {
  requireObjectName(objectName);
  const prefix = `${objectName}.`;
  if (typeof featureId !== 'string' || !featureId.startsWith(prefix) || !FEATURE_ID_SUFFIX.test(featureId.slice(prefix.length))) {
    throw new BcgwError('invalid', 'feature id must be the object name, a dot and an id');
  }
  const feature = await firstFeature(objectName, 'bounds', { featureID: featureId }, { maxBytes: MAX_BYTES.bounds, deadline });
  return feature ? boundsOf(feature.geometry) : null;
}

// GeoServer makes up a `.fid-` id for a table with no key; no later request can find it.
const stableId = (objectName, feature) =>
  typeof feature.id === 'string' && feature.id.startsWith(`${objectName}.`) && !feature.id.includes('.fid-') ? feature.id : null;

const ring = ([west, south, east, north]) =>
  `POLYGON((${west} ${south}, ${east} ${south}, ${east} ${north}, ${west} ${north}, ${west} ${south}))`;

/**
 * The layer's first feature touching the box, or null. INTERSECTS tests the geometry itself; WFS `bbox`
 * may match on envelopes alone. A feature too heavy to carry comes back without its geometry.
 */
async function identify(objectName, bbox, { deadline = Date.now() + BUDGET_MS } = {}) {
  requireObjectName(objectName);
  const { geometry, attributes } = await schemaOf(objectName, deadline);
  const filter = { cql_filter: `INTERSECTS(${geometry}, SRID=4326;${ring(bbox)})` };
  const options = { maxBytes: MAX_BYTES.feature, deadline };
  let feature;
  let measured = true;
  try {
    feature = await firstFeature(objectName, 'identify', filter, options);
  } catch (err) {
    if (err.reason !== 'too-large' || attributes.length === 0) throw err;
    measured = false;
    feature = await firstFeature(objectName, 'identify', { ...filter, propertyName: attributes.join(',') }, options);
  }
  if (!feature) return null;
  const properties = feature.properties || {};
  return {
    id: stableId(objectName, feature),
    name: nameOf(await labelColumns(objectName, call, deadline), properties),
    properties,
    geometry: measured ? feature.geometry || null : null,
    bounds: measured ? boundsOf(feature.geometry) : null
  };
}

// A stored row may carry a height; only longitude and latitude reach the filter.
const isPosition = point => Array.isArray(point) && (point.length === 2 || point.length === 3) && point.every(Number.isFinite);
const isLine = line => Array.isArray(line) && line.length >= 2 && line.every(isPosition);
const isRing = ring => isLine(ring) && ring.length >= 4 && ring[0].every((value, i) => value === ring[ring.length - 1][i]);
const isPolygon = rings => Array.isArray(rings) && rings.length >= 1 && rings.every(isRing);
const positionsOf = line => line.map(([lon, lat]) => `${lon} ${lat}`).join(', ');
const ringsOf = rings => rings.map(ring => `(${positionsOf(ring)})`).join(', ');

// WKT from numbers checked one by one, so nothing but digits and the type words reaches the CQL.
const WKT = {
  Point: { valid: isPosition, text: c => `POINT(${positionsOf([c])})`, count: () => 1 },
  LineString: { valid: isLine, text: c => `LINESTRING(${positionsOf(c)})`, count: c => c.length },
  Polygon: { valid: isPolygon, text: c => `POLYGON(${ringsOf(c)})`, count: c => c.flat().length },
  MultiPoint: { valid: c => Array.isArray(c) && c.length >= 1 && c.every(isPosition), text: c => `MULTIPOINT(${c.map(p => `(${positionsOf([p])})`).join(', ')})`, count: c => c.length },
  MultiLineString: { valid: c => Array.isArray(c) && c.length >= 1 && c.every(isLine), text: c => `MULTILINESTRING(${ringsOf(c)})`, count: c => c.flat().length },
  MultiPolygon: { valid: c => Array.isArray(c) && c.length >= 1 && c.every(isPolygon), text: c => `MULTIPOLYGON(${c.map(p => `(${ringsOf(p)})`).join(', ')})`, count: c => c.flat(2).length }
};

function wktOf(shape) {
  const kind = shape && Object.hasOwn(WKT, shape.type) ? WKT[shape.type] : null;
  if (!kind || !kind.valid(shape.coordinates) || kind.count(shape.coordinates) > MAX_OUTLINE_POSITIONS) {
    throw new BcgwError('invalid', `outline must be a closed ring or a GeoJSON geometry of at most ${MAX_OUTLINE_POSITIONS} [lon, lat] positions`);
  }
  return kind.text(shape.coordinates);
}

const asGeometry = shape => (Array.isArray(shape) ? { type: 'Polygon', coordinates: [shape] } : shape);

function packText(items) {
  if (items.length === 1) return items[0].text;
  if (items.every(({ shape }) => shape.type === 'Polygon' || shape.type === 'MultiPolygon')) {
    return WKT.MultiPolygon.text(items.flatMap(({ shape }) => (shape.type === 'Polygon' ? [shape.coordinates] : shape.coordinates)));
  }
  return `GEOMETRYCOLLECTION(${items.map(item => item.text).join(', ')})`;
}

/** WKT filters for `shapes`, each joining as many shapes as fit `MAX_OUTLINE_POSITIONS`. */
function packsOf(shapes) {
  if (!Array.isArray(shapes) || shapes.length === 0) throw new BcgwError('invalid', 'shapes must list at least one outline');
  const packs = [];
  let open = null;
  for (const shape of shapes.map(asGeometry)) {
    const item = { shape, text: wktOf(shape), count: WKT[shape.type].count(shape.coordinates) };
    if (!open || open.count + item.count > MAX_OUTLINE_POSITIONS) packs.push(open = { items: [], count: 0 });
    open.items.push(item);
    open.count += item.count;
  }
  return packs.map(pack => packText(pack.items));
}

async function matchesOf(objectName, { geometry, attributes }, wkt, deadline) {
  const body = parseJson(await call(objectName, 'intersecting', getFeatureParams(objectName, {
    count: String(MAX_MATCHES),
    cql_filter: `INTERSECTS(${geometry}, SRID=4326;${wkt})`,
    ...(attributes.length ? { propertyName: attributes.join(',') } : {})
  }), { maxBytes: MAX_BYTES.matches, deadline, post: true }));
  const features = (body && Array.isArray(body.features) ? body.features : [])
    .map(feature => ({ id: stableId(objectName, feature), properties: feature.properties || {} }));
  return { features, matched: Number.isInteger(body && body.numberMatched) ? body.numberMatched : features.length };
}

/** Up to `MAX_MATCHES` features touching `shapes`, attributes only, one POST per pack (long outlines pass the URL limit).
 * `complete` is false when packs past `MAX_PACKS` or the budget went unchecked; `exact` false when `matched` is a lower bound. */
async function intersectingMany(objectName, shapes, { deadline = Date.now() + BUDGET_MS } = {}) {
  requireObjectName(objectName);
  const packs = packsOf(shapes);
  const schema = await schemaOf(objectName, deadline);
  const found = new Map();
  let checked = 0;
  let largest = 0;
  let listedAll = true;
  for (const wkt of packs.slice(0, MAX_PACKS)) {
    let answer;
    try {
      answer = await matchesOf(objectName, schema, wkt, deadline);
    } catch (err) {
      if (checked === 0 || err.reason !== 'timeout') throw err;
      break;
    }
    checked++;
    largest = Math.max(largest, answer.matched);
    listedAll = listedAll && answer.features.length === answer.matched && answer.features.every(feature => feature.id);
    // GeoServer gives no stable id to a feature of a keyless table; each such feature is kept.
    answer.features.forEach(feature => found.set(feature.id ?? Symbol('unkeyed'), feature));
  }
  const complete = checked === packs.length;
  const exact = complete && (checked === 1 || listedAll);
  const features = [...found.values()].slice(0, MAX_MATCHES);
  if (features.length > 0) {
    const columns = await labelColumns(objectName, call, deadline);
    features.forEach(feature => { feature.name = nameOf(columns, feature.properties); });
  }
  return { features, matched: checked === 1 ? largest : Math.max(found.size, largest), exact, complete };
}

module.exports = {
  HOST, FEATURE_ID_SUFFIX, BUDGET_MS, MAX_MATCHES, BcgwError, isObjectName, limiter, readCappedBuffer,
  minZoom, nearest, featureBounds, identify, intersectingMany
};
