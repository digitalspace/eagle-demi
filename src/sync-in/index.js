'use strict';

// The one runner for every inbound source in `./sources`: checks the rows, writes them, keeps the
// `sync-run-<name>` record and logs the summary line the alert reads.

const config = require('../config');
const cacheRepo = require('../repositories/cache');
const { logger } = require('../utils/logger');

const TAG = '[sync-in]';
const MAX_ERROR_LENGTH = 300;

const recordId = (name) => `sync-run-${name}`;

/** An error as one line of bounded length, so it cannot break the log line or bloat the record. */
function errorText(err) {
  const text = String(err?.message || err).replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return text.slice(0, MAX_ERROR_LENGTH) || 'unknown error';
}

function sourceOf(sources, name) {
  if (!Object.hasOwn(sources, name)) {
    throw new Error(`${TAG} unknown source: ${name} (known: ${Object.keys(sources).join(', ')})`);
  }
  return sources[name];
}

function rowProblem(row, name, seen) {
  if (!row?.id) return 'no id';
  if (seen.has(row.id)) return 'duplicate id';
  if (!row.projectId) return 'no projectId';
  if (!Array.isArray(row.read) || row.read.length === 0) return 'empty read list';
  if (row.source?.system !== name) return `source.system is not ${name}`;
  return null;
}

function checkRows(rows, name) {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('source returned no rows');
  const seen = new Set();
  rows.forEach((row, index) => {
    const problem = rowProblem(row, name, seen);
    if (problem) throw new Error(`row ${row?.id || `#${index}`}: ${problem}`);
    seen.add(row.id);
  });
}

/** The last good run from a stored record, or null when there is none to compare with. */
function lastGoodOf(record, name) {
  const lastGood = record?.body?.lastGood;
  if (Number.isInteger(lastGood?.rows) && lastGood.rows > 0) return lastGood;
  // A source that has only ever failed stores null, which is not a fault.
  if (record && lastGood !== null) logger.warn(`${TAG} source=${name} run record is malformed: no drop guard this run`);
  return null;
}

function checkDrop(rows, lastGood, allowDrop) {
  if (allowDrop || !lastGood || rows.length * 2 >= lastGood.rows) return;
  throw new Error(`${rows.length} rows is under half of the last good run (${lastGood.rows}); --allow-drop accepts it`);
}

function logLine(summary, error) {
  const fields = {
    source: summary.source,
    mode: summary.mode,
    result: summary.result,
    rows: summary.rows,
    failures: summary.failures,
    ...summary.counts,
    durationMs: summary.durationMs,
    ...(error && { error })
  };
  return `${TAG} ${Object.entries(fields).map(([key, value]) => `${key}=${value}`).join(' ')}`;
}

/** Saves the record. A failed save is logged, not thrown: the run's own outcome is already settled. */
async function saveRecord(cache, summary, lastGood, error) {
  const { source, result, startedAt, finishedAt, durationMs, rows, counts } = summary;
  const lastRun = { result, startedAt, finishedAt, durationMs, rows, counts, error };
  try {
    await cache.put(recordId(source), { body: { source, lastRun, lastGood } });
  } catch (err) {
    logger.error(`${TAG} source=${source} run record not saved: ${errorText(err)}`);
  }
}

/**
 * One run of source `name`. A dry run does everything but write and save. Rejects on an unknown name
 * or any failure; `allowDrop` accepts a run with under half the rows of the last good one.
 */
async function runSource(name, { live = false, allowDrop = false } = {}, deps = {}) {
  const source = sourceOf(deps.sources || require('./sources'), name);
  const cache = deps.cache || cacheRepo;
  const now = deps.now || Date.now;

  const started = new Date(now());
  const summary = {
    source: name,
    mode: live ? 'live' : 'dry',
    result: live ? 'written' : 'dry',
    rows: 0,
    failures: 0,
    counts: {},
    startedAt: started.toISOString(),
    finishedAt: null,
    durationMs: 0
  };
  const finish = (changes) => {
    const finished = new Date(now());
    Object.assign(summary, changes, { finishedAt: finished.toISOString(), durationMs: finished - started });
  };

  if (live && !config.enrichmentSources.includes(name)) {
    finish({ result: 'skipped:disabled' });
    logger.warn(logLine(summary));
    return summary;
  }

  // Undefined until the stored record is read: saving without it would erase the last good run.
  let lastGood;
  try {
    lastGood = lastGoodOf(await cache.get(recordId(name)), name);
    const { rows, counts } = await source.collect({ syncedAt: summary.startedAt });
    summary.rows = Array.isArray(rows) ? rows.length : 0;
    summary.counts = counts || {};
    checkRows(rows, name);
    checkDrop(rows, lastGood, allowDrop);
    if (live) {
      const stored = await source.write(rows);
      if (stored !== rows.length) throw new Error(`stored ${stored} of ${rows.length} rows`);
    }
  } catch (err) {
    finish({ result: 'failed', failures: 1 });
    const error = errorText(err);
    if (live && lastGood !== undefined) await saveRecord(cache, summary, lastGood, error);
    logger.error(logLine(summary, error));
    throw err;
  }

  finish();
  if (live) {
    const { finishedAt, rows, counts } = summary;
    await saveRecord(cache, summary, { finishedAt, rows, counts }, null);
  }
  logger.info(logLine(summary));
  return summary;
}

module.exports = { runSource };
