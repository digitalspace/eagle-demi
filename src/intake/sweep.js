'use strict';

/**
 * Result pass reads each pending upload's Defender tags and settles it; timeout pass rejects rows pending past
 * INTAKE_PENDING_TIMEOUT_HOURS, never one scanned clean. Each tick logs the plain-text lines the alerts parse.
 */

const config = require('../config');
const { logger } = require('../utils/logger');
const { moveToQuarantine, readScan } = require('./blobs');
const { applyScanResult, rejectUnscannable, objectKeyFor } = require('./handler');
const { UPLOAD_LINK_SECONDS, decide, monthBounds } = require('./decision');

const HOUR_MS = 60 * 60 * 1000;
const GIB = 1073741824;
const PAGE_SIZE = 100;
const MAX_ROWS = 500;
// host.json functionTimeout is 30 minutes; the timeout pass and month line need the rest.
const RESULT_BUDGET_MS = 20 * 60 * 1000;
const UPLOAD_GRACE_MS = (UPLOAD_LINK_SECONDS + 5 * 60) * 1000;
// An abandoned row's link stays valid; the extra hour covers ticks that ran late or failed.
const LATE_UPLOAD_WINDOW_MS = UPLOAD_GRACE_MS + HOUR_MS;
const NO_UPLOAD = 'no-upload';

let resultKeyLogged = false;

/** Log the current UTC calendar month's scanned bytes. Plain text: the alerts parse the message only. */
async function logMonthToDate(store, now) {
  const { from, to } = monthBounds(now);
  const scannedBytes = await store.scannedBytesBetween(from, to);
  const capBytes = config.intake.capGBPerMonth * GIB;
  logger.info(`[intake] month-to-date scannedBytes=${scannedBytes} capBytes=${capBytes}`);
}

function defaultDeps() {
  return {
    store: require('./store'), blobs: require('./blobs'), nrs: require('../storage')
  };
}

/**
 * A release that copied the upload and then failed to settle leaves an object no row names. Only a
 * row without `s3Key`: a key the row carries can name an object another row uses.
 */
async function removeUnreleasedCopy(row, nrs) {
  if (row.s3Key) return;
  const key = objectKeyFor(row);
  try {
    await nrs.removeObject(key);
  } catch (err) {
    logger.error('[intake] could not remove the copy of a rejected upload; no row names it', {
      documentId: row.id, key, error: err.message, stack: err.stack
    });
  }
}

const rejectedFields = reason => ({ scanStatus: 'rejected', scanRejectReason: reason, read: [], isPublished: false });

/** One settled row; a failure is counted and logged so the rest of the batch still runs. */
async function sweepRow(row, { store, blobs, nrs }, summary) {
  try {
    const stat = await moveToQuarantine(blobs.quarantine(), row.id);
    const reason = stat ? 'timeout' : NO_UPLOAD;
    const settled = await store.settle(row, rejectedFields(reason));
    if (!settled) return;
    summary[reason === 'timeout' ? 'timedOut' : 'noUpload'] += 1;
    if (stat) logger.warn('intake quarantined', { documentId: row.id, result: null, reason, moved: true });
    await removeUnreleasedCopy(row, nrs);
  } catch (err) {
    summary.failed += 1;
    logger.error('[intake] sweep could not reject a pending upload', {
      documentId: row.id, error: err.message, stack: err.stack
    });
  }
}

/**
 * Settle a pending row whose upload the client gave up on, as the sweep would once the link expires.
 * A blob that did arrive is left to the scan. Answers `uploaded`, `abandoned` or `raced`.
 */
async function abandon(row, { store, blobs }) {
  if (await blobs.quarantine().statObject(row.id)) return 'uploaded';
  return (await store.settle(row, rejectedFields(NO_UPLOAD))) ? 'abandoned' : 'raced';
}

/** What the attention line counts beside the summaries' failures. A set, since both passes can meet one waiting row. */
const newAttention = () => ({ cleanWaiting: new Set(), awaitingOverHour: 0, refusedNotMalicious: 0 });

const isScannedClean = scan => scan.state === 'scanned' && decide(scan.result.value).status === 'clean';

/** Written again for a new scan after `cutoff`, so its wait for a result starts over. */
const rewrittenSince = (row, stat, cutoff) => row.scanRewrites > 0 && Boolean(stat) &&
  new Date(stat.lastModified).getTime() > cutoff;

/** Reject one row past the timeout, unless its upload scanned clean or was just written again; those stay pending. */
async function timeOutRow(row, deps, summary, attention, cutoff) {
  try {
    const scan = await readScan(deps.blobs.quarantine(), row.id);
    if (isScannedClean(scan)) {
      attention.cleanWaiting.add(row.id);
      return;
    }
    if (rewrittenSince(row, scan.stat, cutoff)) return;
  } catch (err) {
    // Not rejected: the result that could not be read may be a clean one.
    summary.failed += 1;
    logger.error('[intake] could not read the scan of a pending upload past the timeout', {
      documentId: row.id, error: err.message, stack: err.stack
    });
    return;
  }
  await sweepRow(row, deps, summary);
}

/** One plain-text line per run: any number above 0 needs a person. */
function logAttention({ cleanWaiting, awaitingOverHour, refusedNotMalicious }, results, timeouts, late) {
  const failed = results.failed + timeouts.failed + late.failed;
  const refused = refusedNotMalicious + results.timedOut + timeouts.timedOut + late.quarantined;
  logger.info(`[intake] attention failed=${failed} cleanWaiting=${cleanWaiting.size} ` +
    `awaitingOverHour=${awaitingOverHour} refusedNotMalicious=${refused}`);
}

/** Quarantine a file that landed after its row was rejected as no-upload. The row stays rejected. */
async function quarantineLateUploads({ store, blobs }, now) {
  const since = new Date(now - LATE_UPLOAD_WINDOW_MS).toISOString();
  const summary = { checked: 0, quarantined: 0, failed: 0 };
  for (const row of await store.listNoUploadSince(since)) {
    summary.checked += 1;
    try {
      if (!(await moveToQuarantine(blobs.quarantine(), row.id))) continue;
      summary.quarantined += 1;
      logger.warn('intake quarantined', { documentId: row.id, result: null, reason: NO_UPLOAD, moved: true });
    } catch (err) {
      summary.failed += 1;
      logger.error('[intake] could not quarantine a late upload', {
        documentId: row.id, error: err.message, stack: err.stack
      });
    }
  }
  return summary;
}

/** Read one pending row's scan result and apply it. Anything that throws leaves the row pending. */
async function pollRow(row, deps, summary, attention, now) {
  const age = now - Date.parse(row.createdAt);
  // An unparsable createdAt waits for the timeout pass rather than rejecting early.
  const linkExpired = age >= UPLOAD_GRACE_MS;
  const awaiting = () => {
    summary.awaiting += 1;
    if (age > HOUR_MS) attention.awaitingOverHour += 1;
  };
  let clean = false;
  try {
    // The quarantine identity: the app identity cannot even stat a blob not yet tagged clean.
    const scan = await readScan(deps.blobs.quarantine(), row.id);
    if (scan.state === 'missing') {
      if (linkExpired) await sweepRow(row, deps, summary);
      else summary.notUploaded += 1;
      return;
    }
    if (scan.state === 'too-large') {
      const outcome = await rejectUnscannable(row, 'too-large', deps);
      summary[outcome] += 1;
      if (outcome === 'rejected') attention.refusedNotMalicious += 1;
      return;
    }
    if (scan.state === 'awaiting') {
      awaiting();
      return;
    }
    if (!resultKeyLogged) {
      resultKeyLogged = true;
      // Names only, never values: shows the exact keys Defender writes, which its docs do not give.
      logger.info('[intake] scan result tag key', { key: scan.result.key, keys: Object.keys(scan.tags) });
    }
    if (scan.state === 'stale') {
      awaiting();
      logger.warn(scan.unreadable ? '[intake] scan time unreadable' : '[intake] scan older than blob', {
        documentId: row.id, scanTime: scan.scanTime, lastModified: scan.stat.lastModified || null
      });
      return;
    }

    clean = isScannedClean(scan);
    const { reason } = decide(scan.result.value);
    // A failed scan is run again by writing the upload again, which must not race the client's own write.
    if (reason === 'scan-error' && !linkExpired) {
      awaiting();
      return;
    }
    const outcome = await applyScanResult(row, {
      result: scan.result.value, scannedAt: new Date(now).toISOString(), eTag: scan.stat.etag, malwareNames: [], tags: scan.tags
    }, deps);
    summary[outcome] += 1;
    if (outcome === 'rejected' && reason !== 'malicious') attention.refusedNotMalicious += 1;
  } catch (err) {
    summary.failed += 1;
    if (clean) attention.cleanWaiting.add(row.id);
    logger.error('[intake] could not apply a scan result', {
      documentId: row.id, error: err.message, stack: err.stack
    });
  }
}

/**
 * Poll pending rows oldest first, up to MAX_ROWS or RESULT_BUDGET_MS, whichever comes first; the
 * rest wait for the next tick. Never throws, so the timeout pass always runs.
 */
async function resultPass(deps, attention, now, clock) {
  const started = clock();
  const summary = {
    polled: 0, clean: 0, rejected: 0, raced: 0, missing: 0, stale: 0, rewritten: 0,
    notUploaded: 0, noUpload: 0, timedOut: 0, awaiting: 0, failed: 0
  };
  const limit = () => {
    if (summary.polled >= MAX_ROWS) return 'row cap';
    return clock() - started >= RESULT_BUDGET_MS ? 'time budget' : null;
  };
  try {
    let token;
    let last = null;
    let stop = null;
    do {
      const page = await deps.store.listPending({ pageSize: PAGE_SIZE, continuationToken: token });
      token = page.continuationToken;
      for (const row of page.items) {
        stop = limit();
        if (stop) break;
        summary.polled += 1;
        last = row;
        await pollRow(row, deps, summary, attention, now);
      }
      if (!stop && token) stop = limit();
    } while (!stop && token);

    if (stop) {
      // '' sorts below every timestamp, so nothing polled counts every pending row.
      const rowsLeft = await deps.store.countPendingAfter(last ? last.createdAt : '');
      logger.warn('[intake] result pass stopped early', { reason: stop, polled: summary.polled, rowsLeft });
    }
  } catch (err) {
    summary.failed += 1;
    logger.error('[intake] result pass failed', { error: err.message, stack: err.stack });
  }
  logger.info('intake results', summary);
  return summary;
}

/**
 * @param {number} [now] the tick time; scan results are stamped with it
 * @param {() => number} [clock] reads elapsed time for the result pass budget
 * @returns {Promise<object|null>} the summary, or null when intake is not configured
 */
async function sweep(deps, now = Date.now(), clock = Date.now) {
  if (!config.intake.storageAccount) {
    logger.info('[intake] INTAKE_STORAGE_ACCOUNT is unset, sweep skipped');
    return null;
  }
  const resolved = deps || defaultDeps();
  const attention = newAttention();
  const results = await resultPass(resolved, attention, now, clock);
  const cutoffMs = now - config.intake.pendingTimeoutHours * HOUR_MS;
  const cutoff = new Date(cutoffMs).toISOString();
  const rows = await resolved.store.listStalePending(cutoff);
  const summary = { stale: rows.length, timedOut: 0, noUpload: 0, failed: 0 };
  for (const row of rows) await timeOutRow(row, resolved, summary, attention, cutoffMs);
  logger.info('intake sweep', { cutoff, ...summary });
  await logMonthToDate(resolved.store, now);
  const late = await quarantineLateUploads(resolved, now);
  logAttention(attention, results, summary, late);
  return { results, ...summary, late };
}

module.exports = { sweep, abandon };
