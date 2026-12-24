'use strict';

// Queues documents Eagle is still owed: their queue message was lost, or every attempt to send them failed.

const { DOCUMENT } = require('../sync-out/kinds');
const pending = require('../sync-out/pending');
const { heldSealed } = require('../helpers/access-sql');
const { isMintedNative } = require('../merge/project');
const { logger } = require('../utils/logger');

const MINUTE_MS = 60 * 1000;
/** Longer than a send with all its retries, so a row still on its way is left alone. */
const QUIET_MS = 15 * MINUTE_MS;
const OVERDUE_MS = 60 * MINUTE_MS;
const MAX_PER_RUN = 100;

const entryOf = row => row.syncOut?.eagle || {};
/** The newest of `dates` in ms; 0 with none, which reads as long ago. */
const newest = (...dates) => Math.max(...dates.map(date => Date.parse(date) || 0));
const changedAt = row => newest(row.updatedAt, row.scannedAt);
const touchedAt = row => newest(row.updatedAt, row.scannedAt, entryOf(row).claimedAt, entryOf(row).failedAt);

/**
 * True for a row the consumer would only hold again: sealed before Eagle had it, or deleted with nothing in Eagle.
 * A row sealed after it was sent is not held: Eagle's copy still has to be narrowed.
 */
function isHeld(row) {
  const { status, sentVersion } = entryOf(row);
  const inEagle = row.eagleId && (!isMintedNative(row) || Number.isInteger(sentVersion));
  return (heldSealed(row) && !inEagle) || (row.isDeleted === true && status === 'held');
}

/** One run. Resolves to the counts it logs; `pending` includes held rows and leaves out stray ones. */
async function run() {
  const deps = pending.depsFor(DOCUMENT);
  const rows = await deps.repo.listSyncPending();
  // Both passes judge one read: a row sent between two reads would make the second refuse the whole batch.
  const reconcile = options => pending.reconcile(options, { ...deps, repo: { listSyncPending: async () => rows } });

  let stray = 0;
  const { listed } = await reconcile({ log: { info: (_line, meta) => { stray = meta.stray; } } });
  const owed = new Set(listed);
  const waiting = rows.filter(row => owed.has(String(row.id)));
  const sendable = waiting.filter(row => !isHeld(row));

  const now = Date.now();
  // Least recently tried first, so rows that keep failing cannot use up every run.
  const ids = sendable.filter(row => now - touchedAt(row) >= QUIET_MS)
    .sort((a, b) => touchedAt(a) - touchedAt(b))
    .slice(0, MAX_PER_RUN)
    .map(row => String(row.id));
  const queued = ids.length ? (await reconcile({ repair: true, ids })).queued : 0;

  const counts = {
    pending: waiting.length,
    // Counted from the last change, not the last try, or a row that keeps failing would never be overdue.
    overdue: sendable.filter(row => now - changedAt(row) > OVERDUE_MS).length,
    queued,
    stray,
    held: waiting.length - sendable.length
  };
  // The sync-out alert reads this text.
  logger.info(`[document-resend] ${Object.entries(counts).map(([name, n]) => `${name}=${n}`).join(' ')}`, counts);
  return counts;
}

module.exports = { run };
