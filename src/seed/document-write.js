'use strict';

// The seeder's document write for one project: rows built against what Cosmos holds, upserted guarded
// on the `_etag` read with each row, so a staff edit, push or extraction that lands meanwhile wins.

const { logger } = require('../utils/logger');
const { ownedOutsideEagle } = require('../ownership/document');

const MAX_LOGGED_IDS = 20;

/**
 * Rows for `rawDocs`, each built by `transformOne(raw, existing)`. `etags` holds every existing row's
 * `_etag`; the seeder strips it from rows read under a former partition, where the upsert does not land.
 */
function buildBatch(rawDocs, existingRows, transformOne, repos) {
  const docs = [];
  const etags = new Map();
  // Chunks keep their own copy of these refs (`chunks.CHUNK_PARENT_FIELDS`); patched only after the
  // write lands, so a row that failed to save never triggers a re-stamp.
  const reStamp = [];
  const ownedIds = [];
  let preserved = 0;
  for (const raw of rawDocs) {
    const existing = existingRows && existingRows.get(String(raw._id));
    // Rebuilding it would set `sourceSystem: 'eagle'` and drop the staff saves DEMI holds.
    if (ownedOutsideEagle(existing)) {
      ownedIds.push(String(raw._id));
      continue;
    }
    if (existing) preserved++;
    if (existing && existing._etag) etags.set(String(raw._id), existing._etag);
    const transformed = transformOne(raw, existing);
    // Only against a row DEMI already had: a document being written for the first time has no
    // chunks yet, and the ingest that creates them stamps the fields itself.
    let row = transformed;
    if (existing && repos.chunks.parentFieldsChanged(existing, transformed)) {
      // Flag rides the same upsert as the change (`domain/documents.js stampParentFieldsPending`), so a killed
      // run stays visible to the reconcile.
      row = { ...transformed, ...repos.documents.pendingRaiseOps(existing.parentFieldsPendingAt) };
      reStamp.push(row);
    }
    docs.push(row);
  }
  if (ownedIds.length) {
    logger.info(`[seed] ${ownedIds.length} documents owned by DEMI kept; Eagle copy not written`,
      { ids: ownedIds.slice(0, MAX_LOGGED_IDS) });
  }
  return { docs, etags, reStamp, preserved, owned: ownedIds.length };
}

function addCounts(into, counts) {
  for (const [code, n] of Object.entries(counts || {})) into[code] = (into[code] || 0) + n;
  return into;
}

/**
 * Upserts the last copy of each id, as Cosmos kept the last of a repeat: an earlier copy would land first
 * and make the guarded later one a 412. Each dropped copy is reported with its kept copy's outcome.
 */
async function upsertLatest(repos, projectId, docs, etags) {
  const latest = new Map(docs.map(row => [String(row.id), row]));
  const r = await repos.documents.bulkUpsertForProject(projectId, [...latest.values()], etags);
  const dropped = docs.filter(row => latest.get(String(row.id)) !== row).map(row => String(row.id));
  if (!dropped.length) return r;
  const failed = new Set((r.failedIds || []).map(String));
  const skipped = new Set((r.skippedIds || []).map(String));
  const failedCopies = dropped.filter(id => failed.has(id));
  const skippedCopies = dropped.filter(id => skipped.has(id));
  return {
    ...r,
    succeeded: r.succeeded + dropped.length - failedCopies.length - skippedCopies.length,
    failed: r.failed + failedCopies.length,
    failedIds: [...(r.failedIds || []), ...failedCopies],
    skippedIds: [...(r.skippedIds || []), ...skippedCopies]
  };
}

/**
 * Upserts `batch`. A row written since the read (412, `skippedIds`) is re-read, rebuilt and sent once
 * more; a row lost again stays unwritten and comes back failed. `reStamp` and `retried` cover both passes.
 */
async function writeBatch(batch, { projectId, rawDocs, existingRows, transformOne, repos, access }) {
  const first = await upsertLatest(repos, projectId, batch.docs, batch.etags);
  const raced = new Set((first.skippedIds || []).map(String));
  if (!raced.size) return { ...first, failedIds: first.failedIds || [], reStamp: batch.reStamp, retried: [] };

  logger.warn(`[seed] ${raced.size} documents changed after the seed read them; re-reading to retry once`,
    { projectId, ids: [...raced].slice(0, MAX_LOGGED_IDS) });
  for (const id of raced) existingRows.delete(id);
  for (const row of await repos.documents.extractionRowsForProject(access, projectId)) {
    if (raced.has(String(row.id))) existingRows.set(String(row.id), row);
  }
  const retry = buildBatch(rawDocs.filter(raw => raced.has(String(raw._id))), existingRows, transformOne, repos);
  const again = await upsertLatest(repos, projectId, retry.docs, retry.etags);
  const lost = (again.skippedIds || []).map(String);
  const lostIds = [...new Set(lost)];
  if (lostIds.length) {
    logger.error(`[seed] ${lostIds.length} documents changed again before the retry; left unwritten, counted failed`,
      { projectId, ids: lostIds.slice(0, MAX_LOGGED_IDS) });
  }
  return {
    succeeded: first.succeeded + again.succeeded,
    failed: first.failed + again.failed + lost.length,
    failedIds: [...(first.failedIds || []), ...(again.failedIds || []), ...lost],
    statusCounts: addCounts(addCounts({}, first.statusCounts), again.statusCounts),
    reStamp: [...batch.reStamp.filter(row => !raced.has(String(row.id))), ...retry.reStamp],
    retried: retry.docs
  };
}

module.exports = { buildBatch, writeBatch };
