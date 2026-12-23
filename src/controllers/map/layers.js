'use strict';

// GET /map/layers (the manifest) and GET /map/features/:layer/:id. A layer missing from
// ENRICHMENT_SOURCES answers as if it did not exist.

const mapLayers = require('../../repositories/map-layers');
const mapFeatures = require('../../repositories/map-features');
const { hiddenProjectIdsFor } = require('../../repositories/parent-gate');
const { resolveAccess, TIER } = require('../../helpers/access-sql');
const { redactForAccess } = require('../../vis/redact');
const { serverError } = require('../../helpers/response');
const { mapAccessOf, inConsultationGroup } = require('../../map/access');
const { LAYERS, STYLED_LAYERS, isListed } = require('../../map/settings');
const { archiveLink } = require('../../map/tile-grants');
const audit = require('../../utils/audit');
const { logger } = require('../../utils/logger');

const NO_STORE = 'private, no-store';
const NO_MAP_ENTITLEMENT = Object.freeze({ level: 0, consultation: false, admin: false });

const refusedParam = req => Object.keys(req.query || {})[0];

/** Staff archives go to unscoped callers at level 2 or narrower; a project-scoped key or an IDIR-only login gets none. */
const holdsStaffTiles = access => access.tier !== TIER.SCOPED && access.level <= 2;

/**
 * One manifest entry, or null for a layer with no version or an entitlement the caller lacks. An archive
 * holding a now hidden project is `rebuilding`: no link, and no style, because the style names features.
 */
async function manifestEntry(layer, mapAccess, hidden, now) {
  const descriptor = await mapLayers.readDescriptor(layer);
  if (!descriptor || !descriptor.currentVersion || !mapFeatures.mayReadLayer(layer, descriptor, mapAccess)) return null;
  const archive = descriptor.archive || {};
  const entry = {
    layer,
    version: descriptor.currentVersion,
    status: 'ready',
    url: null,
    expiresAt: null,
    bounds: archive.bounds ?? null,
    minZoom: archive.minZoom ?? null,
    maxZoom: archive.maxZoom ?? null,
    sourceLayers: archive.sourceLayers || [],
    sourceUpdatedAt: descriptor.sourceUpdatedAt ?? null,
    loadedAt: descriptor.loadedAt ?? null,
    style: null
  };
  // The job writes no archive when every row is level 1.
  if (entry.sourceLayers.length === 0) return { ...entry, status: 'empty' };
  if ((descriptor.archiveProjects || []).some(id => hidden.has(String(id)))) return { ...entry, status: 'rebuilding' };
  const style = STYLED_LAYERS.includes(layer) ? descriptor.style ?? null : null;
  return { ...entry, ...await archiveLink(layer, descriptor.currentVersion, now), style };
}

exports.getMapLayers = async (req, res) => {
  const unknown = refusedParam(req);
  if (unknown) return res.status(400).json({ error: `unknown parameter: ${unknown}` });
  try {
    const access = resolveAccess(req);
    res.set('Cache-Control', NO_STORE);
    if (!holdsStaffTiles(access)) return res.status(200).json({ layers: [] });
    const [mapAccess, hiddenIds] = await Promise.all([mapAccessOf(req), hiddenProjectIdsFor(access)]);
    const sub = req.user && req.user.sub;
    // A sysadmin key has no sub: no person whose sign-in could be at fault.
    if (sub && inConsultationGroup(mapAccess) && !mapAccess.consultation) {
      logger.info('[map] consultation areas withheld', { sub, reason: 'not-idir' });
    }
    const hidden = new Set(hiddenIds.map(String));
    const now = Date.now();
    const entries = await Promise.all(Object.keys(LAYERS).filter(isListed)
      .map(layer => manifestEntry(layer, mapAccess, hidden, now)));
    const layers = entries.filter(Boolean);
    const granted = layers.filter(entry => entry.url);
    if (granted.length > 0) {
      audit.auditEvent(req, {
        action: 'map.tiles.grant',
        targetType: 'mapLayer',
        targetId: granted.map(entry => entry.layer).join(','),
        detail: { layers: granted.map(({ layer, version }) => ({ layer, version })), expiresAt: granted[0].expiresAt }
      });
    }
    return res.status(200).json({ layers });
  } catch (err) {
    return serverError(res, err, '[map] layer manifest failed');
  }
};

exports.getMapFeature = async (req, res) => {
  const { layer, id } = req.params || {};
  if (!isListed(layer) || !id) return res.status(404).json({ error: 'Feature not found.' });
  const unknown = refusedParam(req);
  if (unknown) return res.status(400).json({ error: `unknown parameter: ${unknown}` });
  try {
    const access = resolveAccess(req);
    // Keycloak groups are read only for a layer that needs a map entitlement.
    const mapAccess = LAYERS[layer].requiredMapLevel > 0 ? await mapAccessOf(req) : NO_MAP_ENTITLEMENT;
    const row = await mapFeatures.featureBySourceId({ layer, sourceId: String(id), access, mapAccess });
    if (!row) return res.status(404).json({ error: 'Feature not found.' });
    const feature = redactForAccess('mapFeatures', row, access);
    if (feature.contacts !== undefined) {
      audit.auditEvent(req, {
        action: 'map.contacts.read', targetType: 'mapFeature', targetId: row.id, detail: { layer, sourceId: row.sourceId }
      });
    }
    res.set('Cache-Control', NO_STORE);
    return res.status(200).json(feature);
  } catch (err) {
    return serverError(res, err, '[map] feature read failed');
  }
};

exports.NO_MAP_ENTITLEMENT = NO_MAP_ENTITLEMENT;
exports.isListed = isListed;
exports.holdsStaffTiles = holdsStaffTiles;
