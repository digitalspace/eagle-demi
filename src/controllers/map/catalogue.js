'use strict';

/** Catalogue layer lookups the browser cannot make itself: openmaps WFS sends no CORS headers. */

const bcgw = require('../../map/bcgw');
const { serverError } = require('../../helpers/response');
const { logger } = require('../../utils/logger');

const NO_STORE = 'private, no-store';
const MAX_IDENTIFY_LAYERS = 50;
// A few pixels around a click stay under half a degree at the widest zoom; this only stops a box nobody clicked.
const MAX_IDENTIFY_SPAN_DEGREES = 2;
const UNAVAILABLE = 'The BC Geographic Warehouse did not answer.';

function fail(res, err) {
  res.set('cache-control', NO_STORE);
  if (!(err instanceof bcgw.BcgwError)) return serverError(res, err, 'catalogue lookup failed');
  if (err.reason === 'invalid') return res.status(400).json({ error: err.message });
  if (err.reason === 'unknown') return res.status(404).json({ error: 'No such catalogue layer.' });
  // bcgw has logged the detail.
  return res.status(err.reason === 'timeout' ? 504 : 502).json({ error: UNAVAILABLE });
}

function unknownParam(query, allowed) {
  return Object.keys(query || {}).find(name => !allowed.includes(name));
}

function coordinate(raw, limit) {
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isFinite(value) && Math.abs(value) <= limit ? value : null;
}

/** GET /map/catalogue/:objectName/min-zoom */
exports.minZoom = async (req, res) => {
  const unknown = unknownParam(req.query, []);
  if (unknown) return res.status(400).json({ error: `unknown parameter: ${unknown}` });
  try {
    const minZoom = await bcgw.minZoom(req.params.objectName);
    res.set('cache-control', 'private, max-age=604800');
    return res.json({ minZoom });
  } catch (err) {
    return fail(res, err);
  }
};

/** GET /map/catalogue/:objectName/nearest?lon&lat */
exports.nearest = async (req, res) => {
  const unknown = unknownParam(req.query, ['lon', 'lat']);
  if (unknown) return res.status(400).json({ error: `unknown parameter: ${unknown}` });
  const lon = coordinate(req.query.lon, 180);
  const lat = coordinate(req.query.lat, 90);
  if (lon === null || lat === null) return res.status(400).json({ error: 'lon and lat must be degrees.' });
  try {
    const bounds = await bcgw.nearest(req.params.objectName, lon, lat);
    if (!bounds) return res.set('cache-control', NO_STORE).status(404).json({ error: 'No feature near this point.' });
    res.set('cache-control', 'private, max-age=86400');
    return res.json({ bounds });
  } catch (err) {
    return fail(res, err);
  }
};

/** GET /map/catalogue/:objectName/features/:featureId/bounds */
exports.featureBounds = async (req, res) => {
  const unknown = unknownParam(req.query, []);
  if (unknown) return res.status(400).json({ error: `unknown parameter: ${unknown}` });
  try {
    const bounds = await bcgw.featureBounds(req.params.objectName, req.params.featureId);
    if (!bounds) return res.set('cache-control', NO_STORE).status(404).json({ error: 'Feature not found.' });
    res.set('cache-control', 'private, max-age=86400');
    return res.json({ bounds });
  } catch (err) {
    return fail(res, err);
  }
};

function identifyInput(body) {
  const { objectNames, bbox, ...rest } = body && typeof body === 'object' ? body : {};
  const unknown = Object.keys(rest)[0];
  if (unknown) return { error: `unknown parameter: ${unknown}` };
  if (!Array.isArray(objectNames) || objectNames.length === 0 || objectNames.length > MAX_IDENTIFY_LAYERS ||
      !objectNames.every(bcgw.isObjectName)) {
    return { error: `objectNames must list 1 to ${MAX_IDENTIFY_LAYERS} SCHEMA.OBJECT names.` };
  }
  const [west, south, east, north] = Array.isArray(bbox) && bbox.length === 4 ? bbox : [];
  const valid = [west, south, east, north].every(Number.isFinite) &&
    west >= -180 && east <= 180 && south >= -90 && north <= 90 && west < east && south < north &&
    east - west <= MAX_IDENTIFY_SPAN_DEGREES && north - south <= MAX_IDENTIFY_SPAN_DEGREES;
  if (!valid) return { error: `bbox must be [west, south, east, north] in degrees, at most ${MAX_IDENTIFY_SPAN_DEGREES} degrees wide.` };
  return { objectNames: [...new Set(objectNames)], bbox };
}

/** POST /map/catalogue/identify: one result per layer, so a slow layer does not fail the others. */
exports.identify = async (req, res) => {
  res.set('cache-control', NO_STORE);
  const input = identifyInput(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  const results = await Promise.all(input.objectNames.map(async (objectName) => {
    try {
      return { objectName, status: 'ok', feature: await bcgw.identify(objectName, input.bbox) };
    } catch (err) {
      if (!(err instanceof bcgw.BcgwError)) logger.error('catalogue identify failed', { objectName, error: err.message, stack: err.stack });
      return { objectName, status: err.reason === 'timeout' ? 'timeout' : 'error', feature: null };
    }
  }));
  return res.json({ results });
};
