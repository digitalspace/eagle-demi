'use strict';

/** The caller's own launchpad order and bookmarks, behind centreSession, keyed on the token `sub`. */

const { APPS } = require('../centre/catalog');
const launchpadPrefs = require('../repositories/launchpad-prefs');
const { auditEvent } = require('../utils/audit');
const { serverError } = require('../helpers/response');

const TILE_APPS = new Set(APPS.filter(app => app.active).map(app => app.name));
const MAX_BOOKMARKS = 3;
const MAX_LABEL = 100;
const MAX_URL = 2048;

const onlyKey = (body, key) => Boolean(body) && typeof body === 'object' && !Array.isArray(body)
  && Object.keys(body).length === 1 && key in body;

function isHttpUrl(url) {
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

function orderProblem(body) {
  if (!onlyKey(body, 'order') || !Array.isArray(body.order)) return 'Send {order: [app names]}.';
  if (body.order.some(name => !TILE_APPS.has(name))) return 'order may list only launchpad app names.';
  if (new Set(body.order).size !== body.order.length) return 'order may list each app once.';
  return null;
}

function bookmarksProblem(body) {
  if (!onlyKey(body, 'bookmarks') || !Array.isArray(body.bookmarks)) return 'Send {bookmarks: [{label, url}]}.';
  if (body.bookmarks.length > MAX_BOOKMARKS) return `At most ${MAX_BOOKMARKS} bookmarks per application.`;
  for (const b of body.bookmarks) {
    if (!b || typeof b !== 'object' || Object.keys(b).some(key => key !== 'label' && key !== 'url')) {
      return 'Each bookmark is {label, url}.';
    }
    if (typeof b.label !== 'string' || !b.label.trim() || b.label.length > MAX_LABEL) {
      return `Each bookmark needs a label of 1 to ${MAX_LABEL} characters.`;
    }
    if (typeof b.url !== 'string' || b.url.length > MAX_URL || !isHttpUrl(b.url)) {
      return `Each bookmark url must be an absolute http or https address of at most ${MAX_URL} characters.`;
    }
  }
  return null;
}

exports.saveOrder = async (req, res) => {
  const problem = orderProblem(req.body);
  if (problem) return res.status(400).json({ error: problem });
  try {
    await launchpadPrefs.saveOrder(req.user.sub, req.body.order);
    auditEvent(req, {
      action: 'centre.launchpad.order', targetType: 'launchpad', targetId: req.user.sub, detail: { order: req.body.order }
    });
    return res.json({ order: req.body.order });
  } catch (err) {
    return serverError(res, err, '[demi-api] centre launchpad order failed');
  }
};

exports.saveBookmarks = async (req, res) => {
  const app = req.params.app;
  if (!TILE_APPS.has(app)) return res.status(404).json({ error: 'Unknown application.' });
  const problem = bookmarksProblem(req.body);
  if (problem) return res.status(400).json({ error: problem });
  const bookmarks = req.body.bookmarks.map(b => ({ label: b.label.trim(), url: b.url }));
  try {
    await launchpadPrefs.saveBookmarks(req.user.sub, app, bookmarks);
    // Counts only: bookmark addresses can carry personal detail.
    auditEvent(req, {
      action: 'centre.launchpad.bookmarks', targetType: 'launchpad', targetId: req.user.sub,
      detail: { app, count: bookmarks.length }
    });
    return res.json({ bookmarks });
  } catch (err) {
    return serverError(res, err, '[demi-api] centre launchpad bookmarks failed');
  }
};
