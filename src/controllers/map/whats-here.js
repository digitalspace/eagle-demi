'use strict';

// POST /map/whats-here: staff only. The audit event names the layer, never an area or contact.

const mapFeatures = require('../../repositories/map-features');
const { resolveAccess } = require('../../helpers/access-sql');
const { redactForAccess } = require('../../vis/redact');
const { serverError } = require('../../helpers/response');
const { mapAccessOf } = require('../../map/access');
const { LAYERS } = require('../../map/settings');
const { parseInput, whatsHere } = require('../../map/whats-here');
const audit = require('../../utils/audit');
const { NO_MAP_ENTITLEMENT, isListed, holdsStaffTiles } = require('./layers');

const NO_STORE = 'private, no-store';

exports.postWhatsHere = async (req, res) => {
  res.set('Cache-Control', NO_STORE);
  const unknown = Object.keys(req.query || {})[0];
  if (unknown) return res.status(400).json({ error: `unknown parameter: ${unknown}` });
  const access = resolveAccess(req);
  if (!holdsStaffTiles(access)) return res.status(403).json({ error: 'Forbidden. Staff only.' });
  const input = parseInput(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  try {
    const named = [...new Set([...input.layers, ...input.selections.map(selection => selection.layer).filter(Boolean)])];
    // Keycloak groups are read only when a named layer needs a map entitlement.
    const restricted = named.filter(layer => LAYERS[layer].requiredMapLevel > 0);
    const mapAccess = restricted.length > 0 ? await mapAccessOf(req) : NO_MAP_ENTITLEMENT;
    const allowed = layer => isListed(layer) && mapFeatures.mayReadLayer(layer, null, mapAccess);
    const answer = await whatsHere(input, { access, mapAccess, allowed, userId: req.user && req.user.sub });
    const layers = answer.layers.map(result => ({
      ...result, features: result.features.map(feature => redactForAccess('mapFeatures', feature, access))
    }));
    for (const layer of restricted.filter(allowed)) {
      audit.auditEvent(req, { action: 'map.areas.search', targetType: 'mapLayer', targetId: layer, detail: { layer } });
    }
    return res.status(200).json({ ...answer, layers });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    return serverError(res, err, '[map] what is here failed');
  }
};
