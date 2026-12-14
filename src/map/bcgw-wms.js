'use strict';

/**
 * Catalogue WMS tiles fetched for the browser: openmaps sends no CORS header, so MapLibre cannot draw them.
 * Every GetMap parameter is built here; the caller picks a layer, a box and, to highlight, a feature and colour.
 */

const { logger } = require('../utils/logger');
const { BcgwError, isObjectName, readCappedBuffer } = require('./bcgw');

const HOST = 'openmaps.gov.bc.ca';
// The same rule bcgw.featureBounds applies to the part after `SCHEMA.OBJECT.`.
const FEATURE_ID_SUFFIX = /^[A-Za-z0-9_-]{1,100}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const TILE_PX = 512;
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 8000;
// Separate from bcgw's identify slots, so a screen of tiles never queues behind a lookup.
const MAX_IN_FLIGHT = 16;
const MERCATOR_EXTENT = 20037508.342789244;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// EPIC.map's highlight style: gold gets a navy casing to carry over a pale basemap.
const HIGHLIGHT_COLOR = '#FCBA19';
const CASING_COLOR = '#013366';
const WIDTH_PX = 3;
const CASING_WIDTH_PX = 6;
const FILL_OPACITY = 0.2;
const POINT_SIZE_PX = 12;

let inFlight = 0;
const waiting = [];

function acquire(deadline) {
  if (inFlight < MAX_IN_FLIGHT) {
    inFlight++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = {};
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(waiter), 1);
      reject(new BcgwError('timeout', 'no free tile slot before the deadline'));
    }, Math.max(0, deadline - Date.now()));
    waiter.resolve = () => { clearTimeout(timer); resolve(); };
    waiting.push(waiter);
  });
}

function release() {
  const next = waiting.shift();
  if (next) next.resolve();
  else inFlight--;
}

/** `minx,miny,maxx,maxy` in EPSG:3857 metres, inside the projection's bounds; null when not. */
function parseBbox(raw) {
  const parts = typeof raw === 'string' ? raw.split(',') : [];
  if (parts.length !== 4) return null;
  const [minX, minY, maxX, maxY] = parts.map(part => (part.trim() === '' ? NaN : Number(part)));
  const inside = value => Number.isFinite(value) && Math.abs(value) <= MERCATOR_EXTENT;
  if (![minX, minY, maxX, maxY].every(inside) || minX >= maxX || minY >= maxY) return null;
  return [minX, minY, maxX, maxY];
}

const stroke = (color, width) =>
  `<Stroke><CssParameter name="stroke">${color}</CssParameter><CssParameter name="stroke-width">${width}</CssParameter></Stroke>`;
const fill = color =>
  `<Fill><CssParameter name="fill">${color}</CssParameter><CssParameter name="fill-opacity">${FILL_OPACITY}</CssParameter></Fill>`;
const circle = inner =>
  `<PointSymbolizer><Graphic><Mark><WellKnownName>circle</WellKnownName>${inner}</Mark><Size>${POINT_SIZE_PX}</Size></Graphic></PointSymbolizer>`;
const geometryRule = (pattern, symbolizers) =>
  '<Rule><ogc:Filter><ogc:PropertyIsLike wildCard="*" singleChar="." escapeChar="!">' +
  '<ogc:Function name="geometryType"><ogc:Function name="geometry"/></ogc:Function>' +
  `<ogc:Literal>${pattern}</ogc:Literal></ogc:PropertyIsLike></ogc:Filter>${symbolizers}</Rule>`;

/** A style of our own also lifts the scale limit the layer's published style sets. Both inputs are checked. */
function highlightSld(objectName, color) {
  const casing = color.toUpperCase() === HIGHLIGHT_COLOR ? stroke(CASING_COLOR, CASING_WIDTH_PX) : null;
  const line = (casing ? `<LineSymbolizer>${casing}</LineSymbolizer>` : '') +
    `<LineSymbolizer>${stroke(color, WIDTH_PX)}</LineSymbolizer>`;
  const rules = geometryRule('*Point*', (casing ? circle(casing) : '') + circle(fill(color) + stroke(color, WIDTH_PX))) +
    geometryRule('*Polygon*', `<PolygonSymbolizer>${fill(color)}</PolygonSymbolizer>${line}`) +
    `<Rule><ElseFilter/>${line}</Rule>`;
  return '<StyledLayerDescriptor xmlns="http://www.opengis.net/sld" xmlns:ogc="http://www.opengis.net/ogc" version="1.0.0">' +
    `<NamedLayer><Name>pub:${objectName}</Name><UserStyle><FeatureTypeStyle>${rules}</FeatureTypeStyle></UserStyle>` +
    '</NamedLayer></StyledLayerDescriptor>';
}

function getMapParams(objectName, { bbox, featureId, color }) {
  if (!isObjectName(objectName)) throw new BcgwError('invalid', 'layer must be a SCHEMA.OBJECT name');
  const box = parseBbox(bbox);
  if (!box) throw new BcgwError('invalid', 'bbox must be minx,miny,maxx,maxy inside EPSG:3857 bounds');
  if (color !== undefined && (typeof color !== 'string' || !COLOR.test(color))) {
    throw new BcgwError('invalid', 'color must be #rrggbb');
  }
  if (color !== undefined && featureId === undefined) throw new BcgwError('invalid', 'color needs a featureId');
  const params = {
    SERVICE: 'WMS', REQUEST: 'GetMap', VERSION: '1.1.1', LAYERS: `pub:${objectName}`,
    FORMAT: 'image/png', TRANSPARENT: 'TRUE', WIDTH: TILE_PX, HEIGHT: TILE_PX, SRS: 'EPSG:3857', BBOX: box.join(',')
  };
  if (featureId === undefined) return params;
  const prefix = `${objectName}.`;
  if (typeof featureId !== 'string' || !featureId.startsWith(prefix) || !FEATURE_ID_SUFFIX.test(featureId.slice(prefix.length))) {
    throw new BcgwError('invalid', 'featureId must be the object name, a dot and an id');
  }
  return { ...params, FEATUREID: featureId, SLD_BODY: highlightSld(objectName, color || HIGHLIGHT_COLOR) };
}

const isPng = bytes => bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);

/** One 512 px PNG tile; with `featureId`, only that feature in the highlight style. */
async function tile(objectName, query) {
  const params = getMapParams(objectName, query);
  const deadline = Date.now() + TIMEOUT_MS;
  let acquired = false;
  try {
    await acquire(deadline);
    acquired = true;
    // A redirect could lead off the fixed host, so it fails the call.
    const res = await fetch(`https://${HOST}/geo/pub/${objectName}/ows?${new URLSearchParams(params)}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now()))
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new BcgwError(res.status === 404 ? 'unknown' : 'error', `HTTP ${res.status}`);
    }
    // The warehouse answers a request it cannot serve with 200 and exception XML.
    if (!(res.headers.get('content-type') || '').startsWith('image/png')) {
      await res.body?.cancel();
      throw new BcgwError('error', `answer was ${res.headers.get('content-type')}, not image/png`);
    }
    const bytes = await readCappedBuffer(res, MAX_BYTES);
    if (!isPng(bytes)) throw new BcgwError('error', 'answer was not a PNG');
    return bytes;
  } catch (err) {
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    const failure = err instanceof BcgwError ? err
      : new BcgwError(timedOut ? 'timeout' : 'error', timedOut ? 'no answer in time' : err && err.message);
    logger.warn('[bcgw-wms] tile failed', { objectName, reason: failure.reason, error: failure.message });
    throw failure;
  } finally {
    if (acquired) release();
  }
}

module.exports = { tile };
