'use strict';

/** The caller's own search columns, default and saved searches, behind centreSession, keyed on the token `sub`. */

const searchPrefs = require('../repositories/search-prefs');
const audit = require('../utils/audit');
const { logger } = require('../utils/logger');
const { serverError } = require('../helpers/response');
const { nameAndSlug, bodyProblem, PARAMS, MAX_PARAMS_LENGTH } = require('./nosql/userdata');

/** eagle-centre's search tab ids (`src/screens/search/groups.ts`). */
const SEARCH_GROUPS = ['projects', 'notifications', 'documents', 'updates', 'comment-periods', 'organizations', 'contacts'];
const COLUMN_KEY = /^[A-Za-z0-9_.-]{1,40}$/;
const MAX_COLUMNS = 40;
const MAX_SEARCHES = 50;

const isObject = body => Boolean(body) && typeof body === 'object' && !Array.isArray(body);
const isKeyList = list => Array.isArray(list) && list.length <= MAX_COLUMNS
  && list.every(key => typeof key === 'string' && COLUMN_KEY.test(key)) && new Set(list).size === list.length;

function columnsProblem(body) {
  if (!isObject(body)) return 'Send {order, shown}.';
  const problem = bodyProblem(body, ['order', 'shown']);
  if (problem) return problem;
  if (!isKeyList(body.order) || !isKeyList(body.shown)) {
    return `order and shown must each list at most ${MAX_COLUMNS} distinct column keys of A-Z a-z 0-9 _ . -`;
  }
  if (body.shown.some(key => !body.order.includes(key))) return 'shown may list only keys in order.';
  return null;
}

/** A stored slug, or null: nameAndSlug returns any valid slug unchanged. */
function slugOf(raw) {
  if (typeof raw !== 'string') return null;
  const slug = raw.toLowerCase();
  return nameAndSlug({ name: slug }).slug === slug ? slug : null;
}

const paramsOk = params => typeof params === 'string' && params.length <= MAX_PARAMS_LENGTH && PARAMS.test(params);

const present = ({ slug, name, params, pinned, savedAt }) => ({ slug, name, params, pinned: Boolean(pinned), savedAt });

const NOT_FOUND = { error: 'Saved search not found.' };

exports.SEARCH_GROUPS = SEARCH_GROUPS;

exports.getSearchView = async (req, res) => {
  try {
    return res.json(await searchPrefs.getView(req.user.sub));
  } catch (err) {
    return serverError(res, err, '[demi-api] centre search view read failed');
  }
};

exports.saveColumns = async (req, res) => {
  const group = req.params.group;
  if (!SEARCH_GROUPS.includes(group)) return res.status(404).json({ error: 'Unknown search group.' });
  const problem = columnsProblem(req.body);
  if (problem) return res.status(400).json({ error: problem });
  const columns = { order: req.body.order, shown: req.body.shown };
  try {
    await searchPrefs.saveColumns(req.user.sub, group, columns);
    logger.info(`[demi-api] centre search columns for ${group} stored for ${req.user.sub}`);
    audit.auditEvent(req, {
      action: 'centre.search.columns', targetType: 'search-view', targetId: req.user.sub,
      detail: { group, order: columns.order.length, shown: columns.shown.length }
    });
    return res.json(columns);
  } catch (err) {
    return serverError(res, err, '[demi-api] centre search columns failed');
  }
};

exports.saveDefault = async (req, res) => {
  const body = req.body;
  if (!isObject(body) || bodyProblem(body, ['defaultSearch']) || !('defaultSearch' in body)) {
    return res.status(400).json({ error: 'Send {defaultSearch: slug or null}.' });
  }
  const slug = body.defaultSearch === null ? null : slugOf(body.defaultSearch);
  try {
    // The default must name a search that exists, so the page never opens a missing one.
    if (body.defaultSearch !== null && (!slug || !await searchPrefs.getSearch(req.user.sub, slug))) {
      return res.status(404).json(NOT_FOUND);
    }
    await searchPrefs.saveDefault(req.user.sub, slug);
    logger.info(`[demi-api] centre default search stored for ${req.user.sub}`);
    audit.auditEvent(req, {
      action: 'centre.search.default', targetType: 'search-view', targetId: req.user.sub, detail: { slug }
    });
    return res.json({ defaultSearch: slug });
  } catch (err) {
    return serverError(res, err, '[demi-api] centre default search failed');
  }
};

exports.listSearches = async (req, res) => {
  try {
    return res.json((await searchPrefs.listSearches(req.user.sub)).map(present));
  } catch (err) {
    return serverError(res, err, '[demi-api] centre saved searches read failed');
  }
};

exports.saveSearch = async (req, res) => {
  const body = isObject(req.body) ? req.body : {};
  const problem = bodyProblem(body, ['name', 'params']);
  if (problem) return res.status(400).json({ error: problem });
  const { name, slug, error } = nameAndSlug(body);
  if (error) return res.status(400).json({ error });
  if (!paramsOk(body.params)) {
    return res.status(400).json({
      error: `params must be a query string of at most ${MAX_PARAMS_LENGTH} characters, made of A-Z a-z 0-9 _ . % & = + , : * -`
    });
  }
  const sub = req.user.sub;
  const fields = { name, params: body.params, savedAt: new Date().toISOString() };
  try {
    const existing = await searchPrefs.getSearch(sub, slug);
    // Counted only for a new slug, so re-saving an existing search is never refused at the cap.
    if (!existing && await searchPrefs.countSearches(sub) >= MAX_SEARCHES) {
      return res.status(400).json({ error: `At most ${MAX_SEARCHES} saved searches per user.` });
    }
    const saved = existing
      ? await searchPrefs.patchSearch(sub, slug, fields)
      : await searchPrefs.createSearch(sub, { slug, ...fields, pinned: false });
    logger.info(`[demi-api] centre saved search ${slug} stored for ${sub}`);
    audit.auditEvent(req, {
      action: 'centre.search.save', targetType: 'saved-search', targetId: sub,
      // Length, never the query string: what a user searched for is their data, not an audit row.
      detail: { slug, paramsLength: fields.params.length, replaced: Boolean(existing) }
    });
    return res.json({ ...present(saved), replaced: Boolean(existing) });
  } catch (err) {
    if (err.code === 409) return res.status(409).json({ error: 'A search with this name was saved at the same time.' });
    return serverError(res, err, '[demi-api] centre saved search write failed');
  }
};

exports.updateSearch = async (req, res) => {
  const slug = slugOf(req.params.slug);
  if (!slug) return res.status(404).json(NOT_FOUND);
  const body = isObject(req.body) ? req.body : {};
  const problem = bodyProblem(body, ['name', 'pinned']);
  if (problem) return res.status(400).json({ error: problem });
  if (!('name' in body) && !('pinned' in body)) return res.status(400).json({ error: 'Send {name} or {pinned}.' });
  if ('pinned' in body && typeof body.pinned !== 'boolean') return res.status(400).json({ error: 'pinned must be true or false.' });
  const renamed = 'name' in body ? nameAndSlug(body) : null;
  if (renamed && renamed.error) return res.status(400).json({ error: renamed.error });

  const sub = req.user.sub;
  const newSlug = renamed ? renamed.slug : slug;
  const fields = {
    ...(renamed && { name: renamed.name }),
    ...('pinned' in body && { pinned: body.pinned })
  };
  try {
    const existing = await searchPrefs.getSearch(sub, slug);
    if (!existing) return res.status(404).json(NOT_FOUND);
    let saved;
    if (newSlug === slug) {
      saved = await searchPrefs.patchSearch(sub, slug, fields);
    } else {
      if (await searchPrefs.getSearch(sub, newSlug)) {
        return res.status(409).json({ error: 'Another saved search has this name.' });
      }
      // New row first, then the old one goes: a failure in between leaves a copy, never a loss.
      saved = await searchPrefs.createSearch(sub, { ...present(existing), ...fields, slug: newSlug });
      await searchPrefs.removeSearch(sub, slug);
      await searchPrefs.moveDefault(sub, slug, newSlug);
    }
    logger.info(`[demi-api] centre saved search ${slug} updated for ${sub}`);
    audit.auditEvent(req, {
      action: 'centre.search.update', targetType: 'saved-search', targetId: sub,
      detail: { slug, newSlug, renamed: Boolean(renamed), ...('pinned' in body && { pinned: body.pinned }) }
    });
    return res.json(present(saved));
  } catch (err) {
    if (err.code === 409) return res.status(409).json({ error: 'Another saved search has this name.' });
    return serverError(res, err, '[demi-api] centre saved search update failed');
  }
};

exports.deleteSearch = async (req, res) => {
  const slug = slugOf(req.params.slug);
  if (!slug) return res.status(404).json(NOT_FOUND);
  const sub = req.user.sub;
  try {
    if (!await searchPrefs.removeSearch(sub, slug)) return res.status(404).json(NOT_FOUND);
    await searchPrefs.moveDefault(sub, slug, null);
    logger.info(`[demi-api] centre saved search ${slug} deleted for ${sub}`);
    audit.auditEvent(req, {
      action: 'centre.search.delete', targetType: 'saved-search', targetId: sub, detail: { slug }
    });
    return res.json({ slug });
  } catch (err) {
    return serverError(res, err, '[demi-api] centre saved search delete failed');
  }
};
