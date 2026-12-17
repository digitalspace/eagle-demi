'use strict';

// POST /admin/map/layers/:key/deliveries, POST /admin/map/layers/:key/rebuild and PUT
// /admin/map/layers/:key/style, map admins only. A layer missing from ENRICHMENT_SOURCES answers 404
// before anything is written.

const deliveries = require('../../map/deliveries');
const mapLayers = require('../../repositories/map-layers');
const { parseStyle } = require('../../map/layer-style');
const { mapAdminOnly } = require('../../map/access');
const settings = require('../../map/settings');
const { MAX_SCAN_BYTES } = require('../../intake/decision');
const { serverError } = require('../../helpers/response');
const audit = require('../../utils/audit');
const { logger } = require('../../utils/logger');

// Ends the blob name, so no path separator, and the build job opens only GeoPackages.
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.gpkg$/i;
const DELIVERY_FIELDS = new Set(['fileName', 'size', 'allowShrink']);
const REBUILD_FIELDS = new Set(['loadId', 'allowShrink']);
const DISABLED = { error: 'Map storage is not configured.' };
const NO_STORE = 'private, no-store';

const uploaderOf = req => (req.user && req.user.preferred_username) || 'unknown';

function bodyError(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'The body must be a JSON object.';
  const unknown = Object.keys(body).find(key => !allowed.has(key));
  if (unknown) return `unknown field: ${unknown}`;
  if (body.allowShrink !== undefined && typeof body.allowShrink !== 'boolean') return 'allowShrink must be true or false.';
  return null;
}

function deliveryError(body) {
  const error = bodyError(body, DELIVERY_FIELDS);
  if (error) return error;
  if (typeof body.fileName !== 'string' || !FILE_NAME.test(body.fileName)) {
    return 'fileName must be a .gpkg name of letters, digits, dot, dash or underscore, up to 205 characters.';
  }
  if (!Number.isInteger(body.size) || body.size < 1 || body.size > MAX_SCAN_BYTES) {
    return `size must be a whole number of bytes from 1 to ${MAX_SCAN_BYTES}.`;
  }
  return null;
}

function rebuildError(body) {
  const error = bodyError(body || {}, REBUILD_FIELDS);
  if (error) return error;
  if (body && body.loadId !== undefined && (typeof body.loadId !== 'string' || !settings.LOAD_ID.test(body.loadId))) {
    return 'loadId is not a load id.';
  }
  return null;
}

exports.createDelivery = mapAdminOnly(async (req, res) => {
  const layer = String((req.params && req.params.key) || '');
  if (!settings.isListed(layer)) return res.status(404).json({ error: 'Layer not found.' });
  const error = deliveryError(req.body);
  if (error) return res.status(400).json({ error });
  if (!settings.map.storageAccount) return res.status(503).json(DISABLED);
  try {
    const { fileName, size } = req.body;
    const allowShrink = req.body.allowShrink === true;
    const created = await deliveries.createDelivery({ layer, fileName, size, allowShrink, uploadedBy: uploaderOf(req) });
    audit.auditEvent(req, {
      action: 'map.delivery.create', targetType: 'mapLoad', targetId: created.loadId,
      detail: { layer, fileName, size, allowShrink }
    });
    logger.info('[map] delivery link issued', { layer, loadId: created.loadId, expiresAt: created.expiresAt, allowShrink });
    res.set('Cache-Control', NO_STORE);
    return res.status(201).json(created);
  } catch (err) {
    return serverError(res, err, '[map] delivery link failed');
  }
});

exports.rebuildLayer = mapAdminOnly(async (req, res) => {
  const layer = String((req.params && req.params.key) || '');
  if (!settings.isListed(layer)) return res.status(404).json({ error: 'Layer not found.' });
  const error = rebuildError(req.body);
  if (error) return res.status(400).json({ error });
  if (!settings.map.storageAccount) return res.status(503).json(DISABLED);
  try {
    const body = req.body || {};
    const allowShrink = body.allowShrink === true;
    const result = await deliveries.rebuild(layer, { loadId: body.loadId, allowShrink, requestedBy: uploaderOf(req) });
    if (result.status) return res.status(result.status).json({ error: result.error });
    audit.auditEvent(req, {
      action: 'map.layer.rebuild', targetType: 'mapLoad', targetId: result.loadId,
      detail: { layer, rebuildOf: result.rebuildOf, allowShrink }
    });
    res.set('Cache-Control', NO_STORE);
    return res.status(202).json(result);
  } catch (err) {
    return serverError(res, err, '[map] rebuild failed');
  }
});

exports.putLayerStyle = mapAdminOnly(async (req, res) => {
  const layer = String((req.params && req.params.key) || '');
  if (!settings.isListed(layer)) return res.status(404).json({ error: 'Layer not found.' });
  const { error, style, classes } = parseStyle(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const descriptor = await mapLayers.readDescriptor(layer);
    if (!descriptor) return res.status(404).json({ error: 'The layer has no load yet.' });
    // A write under a live commit lease would fail that commit's own descriptor write.
    if (descriptor.commitLoad && Date.parse(descriptor.commitLeaseUntil) > Date.now()) {
      return res.status(409).json({ error: 'A load of the layer is committing. Try again in a few minutes.' });
    }
    await mapLayers.replaceDescriptor({ ...descriptor, style });
  } catch (err) {
    if (err.code === 412) return res.status(409).json({ error: 'The layer changed while saving. Try again.' });
    return serverError(res, err, '[map] layer style write failed');
  }
  audit.auditEvent(req, { action: 'map.layer.style', targetType: 'mapLayer', targetId: layer, detail: { layer, classes } });
  logger.info('[map] layer style stored', { layer, classes });
  res.set('Cache-Control', NO_STORE);
  return res.status(200).json({ layer, classes });
});
