'use strict';

// JSON over HTTP from another system: a timeout, retries, and a wait when throttled.

const { logger } = require('../utils/logger');

const FETCH_TIMEOUT_MS = parseInt(process.env.SEED_FETCH_TIMEOUT_MS || '120000', 10);
const FETCH_RETRIES = 3;

/**
 * 429s get their own budget: eagle-api allows 200 requests a minute and a comment sweep spends that
 * inside a minute, so the window must be waited out rather than retried three times a second apart.
 */
const RATE_LIMIT_RETRIES = 5;

/** Used only when the response names no window of its own. */
const RATE_LIMIT_BACKOFF_MS = [5000, 15000, 60000];

/** A header asking for longer than this must not park a nightly run; at the cap we ask again. */
const RATE_LIMIT_MAX_WAIT_MS = 120000;

const sleepMs = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/** `status` is left off a failure that had no HTTP answer. */
const httpError = (status, message) => Object.assign(new Error(message), status === undefined ? {} : { status });

/** JSON.parse quotes the start of a bad body, which can hold a token or a name, so its error is
 *  dropped, not kept as `cause`. */
async function readJson(res, prefix = '') {
  try {
    return await res.json();
  } catch (err) {
    if (err.name !== 'SyntaxError') throw err;
  }
  throw new Error(`${prefix}HTTP ${res.status}, the answer was not valid JSON`);
}

/** One header as a non-negative number of seconds, or null when it is absent or unparseable. */
function headerSeconds(headers, name) {
  const raw = headers && typeof headers.get === 'function' ? headers.get(name) : null;
  const seconds = Number(raw);
  return raw === null || raw === '' || !Number.isFinite(seconds) || seconds < 0 ? null : seconds;
}

/**
 * How long to wait out a 429: `retry-after`, else `ratelimit-reset`, else the `ratelimit-policy`
 * window (`200;w=60`), else the 5/15/60 second ladder.
 */
function rateLimitWaitMs(headers, attempt) {
  const policy = headers && typeof headers.get === 'function' ? headers.get('ratelimit-policy') : null;
  const window = policy && String(policy).match(/(?:^|[;,])\s*w=(\d+)/);
  const seconds = headerSeconds(headers, 'retry-after')
    ?? headerSeconds(headers, 'ratelimit-reset')
    ?? (window ? Number(window[1]) : null);

  const ladder = RATE_LIMIT_BACKOFF_MS[Math.min(attempt, RATE_LIMIT_BACKOFF_MS.length) - 1];
  const waitMs = seconds === null ? ladder : seconds * 1000;
  // Floored because a `ratelimit-reset: 0` would otherwise retry instantly and spend the budget on
  // nothing; capped so one bad header cannot hold the run for an hour.
  return Math.min(Math.max(waitMs, 1000), RATE_LIMIT_MAX_WAIT_MS);
}

/**
 * Body and headers, retried; the error of a failed HTTP answer carries its `status`.
 * A 429 was never served, so it spends the rate-limit budget, not an ordinary retry.
 * @param {object} [headers]    request headers — the Track team feed needs a bearer token.
 * @param {function} [opts.sleep] test seam, so a backoff costs a test no wall-clock time.
 * @param {boolean} [opts.retryClientErrors=true] false throws on a 4xx other than 429 at once.
 * @param {string} [opts.tag='[seed]'] prefix of the log line and the error.
 * @returns {Promise<{body: *, headers: Headers}>}
 */
async function fetchJsonWithHeaders(url, headers, { sleep = sleepMs, retryClientErrors = true, tag = '[seed]' } = {}) {
  let lastError;
  let attempt = 1;
  let throttled = 0;

  while (attempt <= FETCH_RETRIES) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: controller.signal, headers });
      if (res.status === 429) {
        throttled++;
        if (throttled > RATE_LIMIT_RETRIES) {
          lastError = httpError(429,
            `HTTP 429 Too Many Requests, still throttled after ${RATE_LIMIT_RETRIES} waits`);
          break;
        }
        const waitMs = rateLimitWaitMs(res.headers, throttled);
        logger.warn(`${tag} 429 from ${url}: waiting ${Math.round(waitMs / 1000)}s ` +
          `(${throttled}/${RATE_LIMIT_RETRIES})`);
        await sleep(waitMs);
        continue;
      }
      if (!res.ok) throw httpError(res.status, `HTTP ${res.status} ${res.statusText}`);
      return { body: await readJson(res), headers: res.headers };
    } catch (err) {
      lastError = err;
      // A transient failure mid-seed would otherwise truncate the corpus silently, so retry
      // rather than letting a partial page count as the end of the data.
      const giveUp = !retryClientErrors && err.status >= 400 && err.status < 500;
      if (!giveUp && attempt < FETCH_RETRIES) {
        await sleep(1000 * attempt);
      }
      attempt++;
      if (giveUp) break;
    } finally {
      clearTimeout(timer);
    }
  }
  // `attempt` counts ordinary failures, `throttled` the 429s: the sum is the requests actually made.
  throw httpError(lastError.status,
    `${tag} failed to fetch ${url} after ${attempt - 1 + throttled} attempts: ${lastError.message}`);
}

/**
 * @param {object} [headers] request headers — the Track team feed needs a bearer token.
 * @param {object} [opts]    see `fetchJsonWithHeaders`.
 */
async function fetchJson(url, headers, opts) {
  return (await fetchJsonWithHeaders(url, headers, opts)).body;
}

module.exports = { fetchJson, fetchJsonWithHeaders, rateLimitWaitMs, readJson };
