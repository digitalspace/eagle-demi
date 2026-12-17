'use strict';

/**
 * One project's rows from NRPTI and CORE, the two Mines Digital Services (MDS) systems DEMI reads. A route
 * 404s unless `ENRICHMENT_SOURCES` lists one of its sources, so prod answers as if it did not exist.
 */

const config = require('../config');
const projects = require('../repositories/projects');
const mines = require('../repositories/mines');
const regulatoryRecords = require('../repositories/regulatory-records');
const { resolveAccess, pageSizeFor } = require('../helpers/access-sql');
const { redactAllForAccess } = require('../vis/redact');
const { serverError } = require('../helpers/response');
const { levelOf } = require('../vis/level');
const { NO_STORE } = require('./nosql/mirror-reads');

const STAFF_LEVEL = 2;

// A credential can admit a non-staff holder to a staff-level row, so `read` alone does not keep CORE rows to staff.
const mayRead = (access, source) => source !== 'core' || levelOf(access) <= STAFF_LEVEL;

function listForProject(entity, repository, routeSources) {
  return async (req, res) => {
    try {
      const enabled = routeSources.filter(source => config.enrichmentSources.includes(source));
      if (enabled.length === 0) return res.status(404).json({ error: 'Not found' });

      const access = resolveAccess(req);
      if (access.authenticated) res.setHeader('cache-control', NO_STORE);
      const { pageSize: rawPageSize, continuationToken: token, ...rest } = req.query || {};
      const unknown = Object.keys(rest)[0];
      if (unknown) return res.status(400).json({ error: `unknown parameter: ${unknown}` });
      const { pageSize, error } = pageSizeFor(access, rawPageSize);
      if (error) return res.status(400).json({ error });

      // Same id rule as GET /projects/:id, so a hex Eagle id lists the rows of the project it names.
      const project = projects.EAGLE_OBJECT_ID.test(req.params.id)
        ? await projects.getByEagleId(access, req.params.id)
        : await projects.getById(access, req.params.id);
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const sources = enabled.filter(source => mayRead(access, source));
      const { items, continuationToken } = await repository.listByProject(access, project.id,
        { sources, pageSize, continuationToken: token });
      if (continuationToken) res.setHeader('x-continuation-token', continuationToken);
      return res.json(redactAllForAccess(entity, items, access));
    } catch (err) {
      return serverError(res, err, `${entity} list failed`);
    }
  };
}

exports.getMines = listForProject('mines', mines, ['nrpti', 'core']);
exports.getRegulatoryRecords = listForProject('regulatoryRecords', regulatoryRecords, ['nrpti']);
