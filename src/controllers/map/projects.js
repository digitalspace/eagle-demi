'use strict';

// GET /map/projects and GET /map/reference: the staff map's project points and filter options.

const projectMap = require('../../repositories/project-map');
const { resolveAccess } = require('../../helpers/access-sql');
const { redactForAccess } = require('../../vis/redact');
const { isEagleOnlyProjectId } = require('../../merge/project');
const { serverError } = require('../../helpers/response');
const { PROJECT_TYPES, ENVIRONMENTAL_REGIONS, typeCodeOf, regionCodeOf } = require('../../map/project-types');

const CACHE_CONTROL = 'private, max-age=60';
// An issued certificate's number; Track keeps any other outcome as free text in the same field.
const CERTIFICATE_NUMBER = /^[A-Za-z]{1,3}\d{2}-\d{2}$/;
const IN_PROGRESS = new Set(['IN_PROGRESS', 'in-progress']);

/** `{certificateNumber, certificateStatus}`: at most one set, both null for a blank value. */
function certificateOf(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (CERTIFICATE_NUMBER.test(text)) return { certificateNumber: text, certificateStatus: null };
  return { certificateNumber: null, certificateStatus: text || null };
}

// Track switches off an abandoned work without closing it, so only an active one counts.
const hasActiveWork = (works) => Array.isArray(works) &&
  works.some(work => work && work.isActive === true && IN_PROGRESS.has(work.workState));

/** One GeoJSON Feature per redacted row still active with a centroid; an `eagle-<id>` twin of a listed Track row is left out. */
function featuresOf(rows) {
  const shown = rows.filter(row => row.isActive === true && row.centroid);
  const trackEagleIds = new Set(shown.filter(row => !isEagleOnlyProjectId(row.id) && row.eagleId).map(row => row.eagleId));
  return shown
    .filter(row => !(isEagleOnlyProjectId(row.id) && trackEagleIds.has(row.eagleId)))
    .map(row => ({
      type: 'Feature',
      id: row.id,
      geometry: row.centroid,
      properties: {
        name: row.name ?? null,
        typeCode: typeCodeOf(row.projectType),
        // Staff only: the redactor drops `environmentalRegion` above level 2.
        regionCode: regionCodeOf(row.environmentalRegion),
        ...certificateOf(row.eaCertificate),
        hasActiveWork: hasActiveWork(row.works)
      }
    }));
}

const refusedParam = (req) => Object.keys(req.query || {})[0];

exports.getMapProjects = async (req, res) => {
  const unknown = refusedParam(req);
  if (unknown) return res.status(400).json({ error: `unknown parameter: ${unknown}` });
  try {
    const access = resolveAccess(req);
    const rows = await projectMap.listForMap(access);
    const features = featuresOf(rows.map(row => redactForAccess('projects', row, access)));
    res.set('Cache-Control', CACHE_CONTROL);
    return res.status(200).json({ type: 'FeatureCollection', features });
  } catch (err) {
    return serverError(res, err, '[map] project feed failed');
  }
};

exports.getMapReference = (req, res) => {
  const unknown = refusedParam(req);
  if (unknown) return res.status(400).json({ error: `unknown parameter: ${unknown}` });
  res.set('Cache-Control', CACHE_CONTROL);
  return res.status(200).json({ projectTypes: PROJECT_TYPES, regions: ENVIRONMENTAL_REGIONS });
};
