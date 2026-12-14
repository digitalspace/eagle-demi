'use strict';

// One project's works as the staff map card lists them: a live read of Track's works summary, every
// work type, held in memory for 5 minutes and never stored.

const config = require('../config');
const { trackFeedConfigured } = require('../seed/sources');
const { clientCredentialsToken } = require('../services/keycloak-client-token');

const CACHE_TTL_MS = 5 * 60_000;
const TOKEN_MARGIN_MS = 60_000;
const IN_PROGRESS = 'IN_PROGRESS';
const TRACK_PROJECT_ID = /^[1-9]\d{0,9}$/;

// APIM gives up at 30 s, so one try each, and both together stay under it.
const TIMEOUTS = { tokenMs: 5000, worksMs: 15000 };

const cache = new Map();
let token = null;

/** A Track or Keycloak failure; `timeout` when either never answered. */
class TrackWorksError extends Error {
  constructor(message, { timeout = false, cause } = {}) {
    super(message, { cause });
    this.name = 'TrackWorksError';
    this.timeout = timeout;
  }
}

const isTimeout = err => Boolean(err) && (err.name === 'TimeoutError' || err.name === 'AbortError');

async function bearer(now) {
  if (token && now < token.until) return token.value;
  const { accessToken, expiresIn } = await clientCredentialsToken({
    issuer: config.keycloakIssuer,
    clientId: config.trackClientId,
    clientSecret: config.trackClientSecret,
    timeoutMs: TIMEOUTS.tokenMs
  });
  const lifetimeMs = (expiresIn || 0) * 1000;
  token = lifetimeMs > TOKEN_MARGIN_MS ? { value: accessToken, until: now + lifetimeMs - TOKEN_MARGIN_MS } : null;
  return accessToken;
}

async function fetchSummary(trackProjectId, now) {
  const url = `${config.trackApiBase.replace(/\/+$/, '')}/api/v1/projects/${trackProjectId}/works/summary`;
  const res = await globalThis.fetch(url, {
    headers: { Authorization: `Bearer ${await bearer(now)}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUTS.worksMs)
  });
  // A token Track refuses is dropped, so the next read gets a fresh one.
  if (res.status === 401) token = null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) throw new Error('the works summary is not a list');
  return rows;
}

const nameOf = value => (value && typeof value === 'object' ? value.name : null);
const trimmed = value => (typeof value === 'string' ? value.trim() : '');

/** The work's own description: never the project's, which the card already shows. */
function describe(work, projectDescription) {
  const projectText = trimmed(projectDescription);
  for (const value of [work.report_description, work.epic_description]) {
    const text = trimmed(value);
    if (text && text !== projectText) return text;
  }
  return null;
}

function toWork(work, projectDescription) {
  const title = [nameOf(work.work_type), trimmed(work.simple_title)].filter(Boolean).join(' - ');
  const decisionDate = work.work_decision_date || work.decision_date || null;
  return {
    id: work.id ?? null,
    title: title || (work.title ?? null),
    state: work.work_state ?? null,
    phaseName: nameOf(work.current_work_phase) ?? null,
    startDate: work.start_date ?? null,
    decisionDate,
    description: describe(work, projectDescription),
    // A work still under way can carry the outcome of an earlier phase; only a decided work shows one.
    decision: decisionDate ? (work.decision ?? null) : null
  };
}

const ZONED = /(Z|[+-]\d{2}:?\d{2})$/i;

/** Milliseconds for one of Track's ISO timestamps, read as UTC when it names no zone; unreadable sorts last. */
function when(value) {
  if (typeof value !== 'string' || value.trim() === '') return -Infinity;
  const text = value.trim().replace(' ', 'T');
  const ms = Date.parse(text.includes('T') && !ZONED.test(text) ? `${text}Z` : text);
  return Number.isNaN(ms) ? -Infinity : ms;
}

const newestFirst = field => (a, b) => (when(b[field]) > when(a[field])) - (when(b[field]) < when(a[field]));

/** In progress first, newest start first; then the rest, newest decision first. */
function sortWorks(works) {
  const inProgress = works.filter(w => w.state === IN_PROGRESS).sort(newestFirst('startDate'));
  const rest = works.filter(w => w.state !== IN_PROGRESS).sort(newestFirst('decisionDate'));
  return [...inProgress, ...rest];
}

/**
 * Every work Track lists for the project, mapped and in card order. Throws `TrackWorksError`.
 *
 * @param {{trackProjectId: number|string, description?: string}} project
 */
async function projectWorks(project, now = Date.now()) {
  const trackProjectId = String(project.trackProjectId);
  if (!TRACK_PROJECT_ID.test(trackProjectId)) throw new TypeError('trackProjectId must be a positive integer');
  const cached = cache.get(trackProjectId);
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.works;
  let rows;
  try {
    rows = await fetchSummary(trackProjectId, now);
  } catch (err) {
    throw new TrackWorksError(`Track works for project ${trackProjectId}: ${err.message}`, { timeout: isTimeout(err), cause: err });
  }
  const works = sortWorks(rows.filter(row => row && typeof row === 'object').map(row => toWork(row, project.description)));
  cache.set(trackProjectId, { at: now, works });
  return works;
}

/** Test seam: forget cached works and the token. */
function reset() {
  cache.clear();
  token = null;
}

module.exports = { projectWorks, trackFeedConfigured, TrackWorksError, TIMEOUTS, TRACK_PROJECT_ID, reset };
