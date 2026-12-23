'use strict';

/**
 * Saved lassos, saved queries, prefs and the Workplans view. The partition key comes from the verified credential,
 * never from a client `userId`. Reads are unaudited; every write leaves an audit row.
 */

const userdata = require('../../repositories/userdata');
const { logger } = require('../../utils/logger');
const { serverError } = require('../../helpers/response');
const { isRegistryIdentity } = require('../../helpers/auth');
const { auditEvent } = require('../../utils/audit');
const { PROJECT_ID } = require('./works-staff');

const MAX_NAME_LENGTH = 80;
const MAX_LASSOS = 50;
const MAX_QUERIES = 50;
const MAX_PARAMS_LENGTH = 2000;
const MIN_RING_POINTS = 3;
const MAX_RING_POINTS = 500;
const MAX_BODY_BYTES = 64 * 1024;
const SLUG = /^[a-z0-9-]{1,80}$/;
/** What a search query string may carry once the leading `?` is off: the characters the search
 * routes already accept in a key or a value, percent-encoding included. */
const PARAMS = /^[A-Za-z0-9_.%&=+,:*-]*$/;

const PER_PAGE_OPTIONS = [6, 12, 24];
/** The Angular app's screen keys plus the `/developers` path. The frontend offers
 * only `LANDING_OPTIONS` in frontend/src/shell/prefs.ts, every one of them in this list. */
const LANDING_SCREENS = [
  'map', 'search', 'summary', 'notify', 'links', 'rbac', 'developers', 'api', 'keys',
  'profile', 'sessions'
];
const DEFAULT_PREFS = { landing: 'map', perPage: 6 };
const VIEW_ID = 'workplans-view';
/** The Acts the Workplans Timeline groups by, as `ACT_YEARS` in frontend/src/workplans/chart-facts.ts. */
const ACT_YEARS = [1996, 2002, 2018];
const MAX_OPEN_PROJECTS = 1000;

/**
 * The owner, and the partition key: a person's token `sub`, since two people can share a `preferred_username`.
 * A registry key has no `sub` and keeps its `key:<name>`; the shared break-glass key owns nothing.
 */
function owner(req) {
  const user = req.user || {};
  if (isRegistryIdentity(user)) return user.preferred_username.toLowerCase();
  return typeof user.sub === 'string' ? user.sub : '';
}

/** Every credential with no owner would share the '' partition, so each handler refuses it first. */
const NO_OWNER = { error: 'The token names no user.' };

/** The stored key, derived from the name. Same rule for every named row here. */
function slugFor(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Size first, then unknown keys: the error a write body is refused with, or null. */
function bodyProblem(body, allowed) {
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES) return `body must be at most ${MAX_BODY_BYTES} bytes`;
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  return unknown.length > 0 ? `unknown field(s): ${unknown.join(', ')}` : null;
}

function nameAndSlug(body) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name.length < 1 || name.length > MAX_NAME_LENGTH) return { error: `name must be 1-${MAX_NAME_LENGTH} characters` };
  const slug = slugFor(name);
  if (!SLUG.test(slug)) return { error: 'name must contain at least one letter or digit' };
  return { name, slug };
}

// For controllers/centre-search.js. Not enumerable: every enumerable export here is a /me handler,
// and test/controllers/nosql/userdata.test.js calls each one as such.
for (const [key, value] of Object.entries({ nameAndSlug, bodyProblem, PARAMS, MAX_PARAMS_LENGTH })) {
  Object.defineProperty(exports, key, { value });
}

/** GeoJSON order, `[longitude, latitude]` — same as everything else stored here. */
function ringError(ring) {
  if (!Array.isArray(ring) || ring.length < MIN_RING_POINTS || ring.length > MAX_RING_POINTS) {
    return `ring must be an array of ${MIN_RING_POINTS}-${MAX_RING_POINTS} [longitude, latitude] pairs`;
  }
  for (const point of ring) {
    if (!Array.isArray(point) || point.length !== 2) return 'ring points must be [longitude, latitude] pairs';
    const [lng, lat] = point;
    if (!Number.isFinite(lng) || !Number.isFinite(lat) || Math.abs(lng) > 180 || Math.abs(lat) > 90) {
      return 'ring coordinates must be finite, longitude -180..180 and latitude -90..90';
    }
  }
  return null;
}

function viewProblem({ minimizedActs, openProjects }) {
  if (!Array.isArray(minimizedActs) || !minimizedActs.every((year) => Number.isInteger(year) && ACT_YEARS.includes(year))) {
    return `minimizedActs must be an array of: ${ACT_YEARS.join(', ')}`;
  }
  if (!Array.isArray(openProjects) || openProjects.length > MAX_OPEN_PROJECTS ||
    !openProjects.every((id) => typeof id === 'string' && PROJECT_ID.test(id))) {
    return `openProjects must be an array of at most ${MAX_OPEN_PROJECTS} project ids`;
  }
  return null;
}

function presentLasso(record) {
  return {
    slug: record.slug,
    name: record.name,
    ring: record.ring,
    updatedAt: record.updatedAt
  };
}

function presentQuery(record) {
  return {
    slug: record.slug,
    name: record.name,
    params: record.params,
    savedAt: record.savedAt
  };
}

exports.getMyData = async (req, res) => {
  try {
    const me = owner(req);
    if (!me) return res.status(403).json(NO_OWNER);
    const rows = await userdata.listAll(me);
    const prefs = rows.find((row) => row.type === 'prefs');
    return res.json({
      prefs: prefs ? { landing: prefs.landing, perPage: prefs.perPage } : { ...DEFAULT_PREFS },
      lassos: rows.filter((row) => row.type === 'lasso').map(presentLasso),
      queries: rows.filter((row) => row.type === 'query').map(presentQuery)
    });
  } catch (err) {
    return serverError(res, err, 'user data read failed');
  }
};

exports.saveLasso = async (req, res) => {
  try {
    const me = owner(req);
    if (!me) return res.status(403).json(NO_OWNER);
    const body = req.body || {};
    const problem = bodyProblem(body, ['name', 'ring']);
    if (problem) {
      return res.status(400).json({ error: problem });
    }

    const { name, slug, error } = nameAndSlug(body);
    if (error) {
      return res.status(400).json({ error });
    }
    const badRing = ringError(body.ring);
    if (badRing) {
      return res.status(400).json({ error: badRing });
    }

    const id = `lasso:${slug}`;
    const existing = await userdata.getItem(me, id);
    // Counted only when the id is new, so re-saving an existing area is never refused at the cap.
    if (!existing && await userdata.countByType(me, 'lasso') >= MAX_LASSOS) {
      return res.status(400).json({ error: `at most ${MAX_LASSOS} saved areas per user` });
    }

    const now = new Date().toISOString();
    const saved = await userdata.put(me, {
      id,
      type: 'lasso',
      slug,
      name,
      ring: body.ring,
      createdAt: (existing && existing.createdAt) || now,
      updatedAt: now
    });

    logger.info(`[demi-api] saved area ${slug} stored for ${me}`);
    auditEvent(req, {
      action: 'userdata.lasso.save',
      targetType: 'userdata',
      targetId: id,
      // Vertex count, never the ring: an audit row must not become a copy of the user's data.
      detail: { slug, vertices: body.ring.length, replaced: Boolean(existing) }
    });

    return res.json(presentLasso(saved));
  } catch (err) {
    return serverError(res, err, 'saved area write failed');
  }
};

exports.deleteLasso = async (req, res) => {
  try {
    const me = owner(req);
    if (!me) return res.status(403).json(NO_OWNER);
    const slug = String(req.params.slug).toLowerCase();
    if (!SLUG.test(slug)) {
      return res.status(404).json({ error: 'Saved area not found' });
    }

    const id = `lasso:${slug}`;
    if (!await userdata.remove(me, id)) {
      return res.status(404).json({ error: 'Saved area not found' });
    }

    logger.info(`[demi-api] saved area ${slug} deleted for ${me}`);
    auditEvent(req, {
      action: 'userdata.lasso.delete',
      targetType: 'userdata',
      targetId: id,
      detail: { slug }
    });

    return res.json({ message: 'Saved area deleted' });
  } catch (err) {
    return serverError(res, err, 'saved area delete failed');
  }
};

exports.saveQuery = async (req, res) => {
  try {
    const me = owner(req);
    if (!me) return res.status(403).json(NO_OWNER);
    const body = req.body || {};
    const problem = bodyProblem(body, ['name', 'params']);
    if (problem) {
      return res.status(400).json({ error: problem });
    }

    const { name, slug, error } = nameAndSlug(body);
    if (error) {
      return res.status(400).json({ error });
    }
    // A search query string without its leading `?`, e.g. `record=documents&keywords=wildlife`.
    const params = typeof body.params === 'string' ? body.params : null;
    if (params === null || params.length > MAX_PARAMS_LENGTH || !PARAMS.test(params)) {
      return res.status(400).json({
        error: `params must be a query string of at most ${MAX_PARAMS_LENGTH} characters, ` +
          'made of A-Z a-z 0-9 _ . % & = + , : * -'
      });
    }

    const id = `query:${slug}`;
    const existing = await userdata.getItem(me, id);
    // Counted only when the id is new, so re-saving an existing query is never refused at the cap.
    if (!existing && await userdata.countByType(me, 'query') >= MAX_QUERIES) {
      return res.status(400).json({ error: `at most ${MAX_QUERIES} saved queries per user` });
    }

    const saved = await userdata.put(me, {
      id,
      type: 'query',
      slug,
      name,
      params,
      savedAt: new Date().toISOString()
    });

    logger.info(`[demi-api] saved query ${slug} stored for ${me}`);
    auditEvent(req, {
      action: 'userdata.query.save',
      targetType: 'userdata',
      targetId: id,
      // Length, never the query string: what a user searched for is their data, not an audit row.
      detail: { slug, paramsLength: params.length, replaced: Boolean(existing) }
    });

    return res.json(presentQuery(saved));
  } catch (err) {
    return serverError(res, err, 'saved query write failed');
  }
};

exports.deleteQuery = async (req, res) => {
  try {
    const me = owner(req);
    if (!me) return res.status(403).json(NO_OWNER);
    const slug = String(req.params.slug).toLowerCase();
    if (!SLUG.test(slug)) {
      return res.status(404).json({ error: 'Saved query not found' });
    }

    const id = `query:${slug}`;
    if (!await userdata.remove(me, id)) {
      return res.status(404).json({ error: 'Saved query not found' });
    }

    logger.info(`[demi-api] saved query ${slug} deleted for ${me}`);
    auditEvent(req, {
      action: 'userdata.query.delete',
      targetType: 'userdata',
      targetId: id,
      detail: { slug }
    });

    return res.json({ message: 'Saved query deleted' });
  } catch (err) {
    return serverError(res, err, 'saved query delete failed');
  }
};

exports.putPrefs = async (req, res) => {
  try {
    const me = owner(req);
    if (!me) return res.status(403).json(NO_OWNER);
    const body = req.body || {};
    const problem = bodyProblem(body, ['landing', 'perPage']);
    if (problem) {
      return res.status(400).json({ error: problem });
    }
    if (!LANDING_SCREENS.includes(body.landing)) {
      return res.status(400).json({ error: `landing must be one of: ${LANDING_SCREENS.join(', ')}` });
    }
    if (!PER_PAGE_OPTIONS.includes(body.perPage)) {
      return res.status(400).json({ error: `perPage must be one of: ${PER_PAGE_OPTIONS.join(', ')}` });
    }

    const prefs = { landing: body.landing, perPage: body.perPage };
    await userdata.put(me, { id: 'prefs', type: 'prefs', ...prefs, updatedAt: new Date().toISOString() });

    logger.info(`[demi-api] preferences stored for ${me}`);
    auditEvent(req, {
      action: 'userdata.prefs.update',
      targetType: 'userdata',
      targetId: 'prefs',
      detail: prefs
    });

    return res.json(prefs);
  } catch (err) {
    return serverError(res, err, 'preferences write failed');
  }
};

/** Nothing stored reads as the screen's defaults: every Act open, every project row minimized. */
exports.getWorkplansView = async (req, res) => {
  try {
    const me = owner(req);
    if (!me) return res.status(403).json(NO_OWNER);
    const stored = await userdata.getItem(me, VIEW_ID);
    return res.json({
      minimizedActs: (stored && stored.minimizedActs) || [],
      openProjects: (stored && stored.openProjects) || []
    });
  } catch (err) {
    return serverError(res, err, 'workplans view read failed');
  }
};

exports.putWorkplansView = async (req, res) => {
  try {
    const me = owner(req);
    if (!me) return res.status(403).json(NO_OWNER);
    const body = req.body || {};
    const problem = bodyProblem(body, ['minimizedActs', 'openProjects']) || viewProblem(body);
    if (problem) {
      return res.status(400).json({ error: problem });
    }

    const view = {
      minimizedActs: [...new Set(body.minimizedActs)].sort((a, b) => a - b),
      openProjects: [...new Set(body.openProjects)].sort()
    };
    await userdata.put(me, { id: VIEW_ID, type: VIEW_ID, ...view, updatedAt: new Date().toISOString() });

    logger.info(`[demi-api] workplans view stored for ${me}`);
    auditEvent(req, {
      action: 'userdata.workplansView.update',
      targetType: 'userdata',
      targetId: VIEW_ID,
      // Counts, never the ids: an audit row must not become a copy of the user's data.
      detail: { minimizedActs: view.minimizedActs.length, openProjects: view.openProjects.length }
    });

    return res.json(view);
  } catch (err) {
    return serverError(res, err, 'workplans view write failed');
  }
};
