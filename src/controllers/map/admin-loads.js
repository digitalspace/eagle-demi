'use strict';

// GET /admin/map/loads and GET /admin/map/loads/:id. Each handler runs requireMapAdmin itself, so a route
// registered with authMiddleware alone still refuses a caller who is not a map admin.

const mapLayers = require('../../repositories/map-layers');
const { requireMapAdmin } = require('../../map/access');
const { LAYERS, LOAD_ID } = require('../../map/settings');
const { serverError } = require('../../helpers/response');

const LIST_PARAMS = new Set(['layer', 'pageSize', 'continuationToken']);
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

const mapAdminOnly = handler => (req, res) => requireMapAdmin(req, res, () => handler(req, res));

function listQuery(query) {
  const unknown = Object.keys(query).find(key => !LIST_PARAMS.has(key));
  if (unknown) return { error: `unknown parameter: ${unknown}` };
  if (query.layer !== undefined && !Object.hasOwn(LAYERS, query.layer)) return { error: `unknown layer: ${query.layer}` };
  const pageSize = query.pageSize === undefined ? DEFAULT_PAGE_SIZE : Number(query.pageSize);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    return { error: `pageSize must be a whole number from 1 to ${MAX_PAGE_SIZE}` };
  }
  return { layer: query.layer, pageSize, continuationToken: query.continuationToken };
}

exports.listLoads = mapAdminOnly(async (req, res) => {
  const parsed = listQuery(req.query || {});
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  try {
    const page = await mapLayers.listLoads(parsed);
    res.set('Cache-Control', 'private, no-store');
    return res.status(200).json(page);
  } catch (err) {
    return serverError(res, err, '[map] load list failed');
  }
});

exports.getLoad = mapAdminOnly(async (req, res) => {
  const loadId = String((req.params && req.params.id) || '');
  if (!LOAD_ID.test(loadId)) return res.status(404).json({ error: 'Load not found.' });
  try {
    const record = await mapLayers.readLoad(loadId);
    if (!record) return res.status(404).json({ error: 'Load not found.' });
    const { id: _id, type: _type, _etag, ...load } = record;
    res.set('Cache-Control', 'private, no-store');
    return res.status(200).json(load);
  } catch (err) {
    return serverError(res, err, '[map] load read failed');
  }
});
