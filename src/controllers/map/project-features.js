'use strict';

// GET /projects/:id/map-features: every footprint and component of one project in the current version, with
// each feature's bbox; geometry only with `?geometry=true`. 404 unless ENRICHMENT_SOURCES lists the layer.

const config = require('../../config');
const projects = require('../../repositories/projects');
const mapFeatures = require('../../repositories/map-features');
const { resolveAccess } = require('../../helpers/access-sql');
const { redactAllForAccess } = require('../../vis/redact');
const { serverError } = require('../../helpers/response');
const { NO_MAP_ENTITLEMENT } = require('./layers');

const LAYER = 'eao-project-features';
const GEOMETRY_VALUES = new Set(['true', 'false']);

exports.getProjectMapFeatures = async (req, res) => {
  if (!config.enrichmentSources.includes(LAYER)) return res.status(404).json({ error: 'Not found' });
  const { geometry, ...rest } = req.query || {};
  const unknown = Object.keys(rest)[0];
  if (unknown) return res.status(400).json({ error: `unknown parameter: ${unknown}` });
  if (geometry !== undefined && !GEOMETRY_VALUES.has(geometry)) return res.status(400).json({ error: 'geometry must be true or false' });
  try {
    const access = resolveAccess(req);
    // Same id rule as GET /projects/:id, so a hex Eagle id lists the features of the project it names.
    const project = projects.EAGLE_OBJECT_ID.test(req.params.id)
      ? await projects.getByEagleId(access, req.params.id)
      : await projects.getById(access, req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    // Footprints need no map entitlement, so no Keycloak group read.
    const { features: rows, complete } = await mapFeatures.projectFeatures({
      layer: LAYER, projectId: String(project.id), access, mapAccess: NO_MAP_ENTITLEMENT, geometry: geometry === 'true'
    });
    const features = redactAllForAccess('mapFeatures', rows, access);
    res.set('Cache-Control', 'private, no-store');
    return res.status(200).json({ projectId: project.id, complete, features });
  } catch (err) {
    return serverError(res, err, '[map] project features failed');
  }
};
