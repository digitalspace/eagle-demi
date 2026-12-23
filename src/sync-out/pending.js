'use strict';

/**
 * Rows of one kind holding a version a consumer has not sent, lapsed send claims (`creating`) included; a
 * kind's reconcile hook. `{ repair: true }` re-queues them. It keeps no report, so `store` is ignored.
 */

const { kindOf, versionOf } = require('./kinds');
const syncOut = require('./index');
const { logger } = require('../utils/logger');

const TAG = '[sync-out pending]';

/** The repository, consumers and enqueue of `kind`, as the sync-out worker uses them. */
function depsFor(kind) {
  return { kind, repo: kindOf(kind).repo, consumers: syncOut.consumersOf(kind), enqueue: syncOut.enqueue };
}

const entryOf = (consumer, row) => (row.syncOut && row.syncOut[consumer.name]) || {};

// A stray row is one the consumer refuses; re-queuing it would fail into poison and re-alert every run.
const isStray = (consumer, row) => Object.hasOwn(entryOf(consumer, row), 'strayEagleId');

/** True when `consumer` wants `row`, has not sent its version, and no live delivery holds a send claim (`creating`) on it. */
function pendingFor(consumer, row) {
  const entry = entryOf(consumer, row);
  const sent = Number.isInteger(entry.sentVersion) && entry.sentVersion >= versionOf(row);
  return !sent && consumer.wants(row) && !(consumer.inFlight && consumer.inFlight(entry));
}

const owes = (consumer, row) => pendingFor(consumer, row) && !isStray(consumer, row);

/** The rows `ids` names, or every row when it is null; throws when `rows` lacks one, so a mistyped id queues nothing. */
function chosenFrom(rows, ids, kind) {
  if (!ids) return rows;
  const pendingIds = new Set(rows.map(row => String(row.id)));
  const unknown = ids.filter(id => !pendingIds.has(id));
  if (unknown.length) {
    throw new Error(`${TAG} ${kind}: not on the pending list, so nothing was queued: ${unknown.join(', ')}`);
  }
  return rows.filter(row => ids.includes(String(row.id)));
}

/**
 * List pending rows, re-queue each (or only `ids`) on `repair`; resolves to `{ kind, listed, queued, failed }` (row ids).
 * `./reconcile.js` registers it per kind as `(options) => reconcile(options, depsFor(kind))`; tests pass stub deps.
 */
async function reconcile({ repair = false, ids = null, log = logger } = {}, { kind, repo, consumers, enqueue }) {
  const all = await repo.listSyncPending();
  const rows = all.filter(row => consumers.some(c => owes(c, row)));
  const chosen = chosenFrom(rows, ids, kind);
  const stray = all.filter(row => !rows.includes(row) && consumers.some(c => pendingFor(c, row) && isStray(c, row))).length;
  const report = { kind, listed: rows.map(row => String(row.id)), queued: 0, failed: [] };
  if (repair && !consumers.some(c => c.enabled())) {
    // enqueue skips disabled consumers, so a repair run would queue nothing and still look clean.
    report.failed = chosen.map(row => String(row.id));
    const needed = consumers.map(c => c.enableSettings.join(' and ')).join(' or ');
    log.warn(`${TAG} ${kind}: needs ${needed} true: --repair queued nothing`,
      { kind, listed: report.listed.length });
  } else if (repair) {
    for (const row of chosen) {
      try {
        const queued = await enqueue(row, { repair: true, kind });
        if (queued && queued.length) {
          report.queued++;
        } else {
          // enqueue drops disabled consumers, so an empty result means none took this row.
          report.failed.push(String(row.id));
          log.warn(`${TAG} ${kind}: row ${row.id} not re-queued: no enabled consumer took it`, { kind, id: row.id });
        }
      } catch (err) {
        report.failed.push(String(row.id));
        log.warn(`${TAG} ${kind}: could not re-queue row ${row.id}`, { kind, id: row.id, error: err.message, stack: err.stack });
      }
    }
  }
  log.info(`${TAG} ${kind}: ${report.listed.length} pending, ${report.queued} queued, ${stray} stray`,
    { kind, listed: report.listed.length, queued: report.queued, stray, repair });
  return report;
}

module.exports = { depsFor, reconcile };
