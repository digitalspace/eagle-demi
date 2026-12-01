'use strict';

// The seeder's document write for one project: rows built against what Cosmos holds, upserted guarded
// on the `_etag` read with each row, so a staff edit, push or extraction that lands meanwhile wins.

const { logger } = require('../utils/logger');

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
  let preserved = 0;
  for (const raw of rawDocs) {
    const existing = existingRows && existingRows.get(String(raw._id));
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
  return { docs, etags, reStamp, preserved };
}

function addCounts(into, counts) {
  for (const [code, n] of Object.entries(counts || {})) into[code] = (into[code] || 0) + n;
  return into;
}

/**
 * Upserts `batch`. A row written since the read (412, `skippedIds`) is re-read, rebuilt and sent once
 * more; a row lost again stays unwritten and comes back failed. `reStamp` and `retried` cover both passes.
 */
async function writeBatch(batch, { projectId, rawDocs, existingRows, transformOne, repos, access }) {
  const first = await repos.documents.bulkUpsertForProject(projectId, batch.docs, batch.etags);
  const raced = new Set((first.skippedIds || []).map(String));
  if (!raced.size) return { ...first, failedIds: first.failedIds || [], reStamp: batch.reStamp, retried: [] };

  logger.warn(`[seed] ${raced.size} documents changed after the seed read them; re-reading to retry once`,
    { projectId, ids: [...raced].slice(0, MAX_LOGGED_IDS) });
  for (const id of raced) existingRows.delete(id);
  for (const row of await repos.documents.extractionRowsForProject(access, projectId)) {
    if (raced.has(String(row.id))) existingRows.set(String(row.id), row);
  }
  const retry = buildBatch(rawDocs.filter(raw => raced.has(String(raw._id))), existingRows, transformOne, repos);
  const again = await repos.documents.bulkUpsertForProject(projectId, retry.docs, retry.etags);
  const lost = (again.skippedIds || []).map(String);
  if (lost.length) {
    logger.error(`[seed] ${lost.length} documents changed again before the retry; left unwritten, counted failed`,
      { projectId, ids: lost.slice(0, MAX_LOGGED_IDS) });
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
