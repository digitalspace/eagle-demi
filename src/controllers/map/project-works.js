'use strict';

// GET /map/projects/:id/works: every Track work of one project, read live from Track. Staff users only.

const projects = require('../../repositories/projects');
const trackWorks = require('../../map/track-works');
const { resolveAccess } = require('../../helpers/access-sql');
const { serverError } = require('../../helpers/response');
const { holdsStaffTiles } = require('./layers');
const { logger } = require('../../utils/logger');

exports.getProjectWorks = async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const unknown = Object.keys(req.query || {})[0];
  if (unknown) return res.status(400).json({ error: `unknown parameter: ${unknown}` });
  const access = resolveAccess(req);
  if (!holdsStaffTiles(access)) return res.status(403).json({ error: 'Forbidden. Staff only.' });
  if (!trackWorks.trackFeedConfigured()) return res.status(503).json({ error: 'The Track feed is not configured.' });
  let project;
  try {
    // Same id rule as GET /projects/:id, so a hex Eagle id lists the works of the project it names.
    project = projects.EAGLE_OBJECT_ID.test(req.params.id)
      ? await projects.getByEagleId(access, req.params.id)
      : await projects.getById(access, req.params.id);
  } catch (err) {
    return serverError(res, err, '[map] project works: project read failed');
  }
  if (!project || !trackWorks.TRACK_PROJECT_ID.test(String(project.trackProjectId ?? ''))) {
    return res.status(404).json({ error: 'Project not found' });
  }
  try {
    const works = await trackWorks.projectWorks(project);
    return res.status(200).json({ projectId: project.id, trackProjectId: project.trackProjectId, works });
  } catch (err) {
    if (!(err instanceof trackWorks.TrackWorksError)) return serverError(res, err, '[map] project works failed');
    logger.error('[map] project works: Track read failed', { error: err.message, stack: err.stack });
    return err.timeout
      ? res.status(504).json({ error: 'Track did not answer in time.' })
      : res.status(502).json({ error: 'Track could not list the works.' });
  }
};
