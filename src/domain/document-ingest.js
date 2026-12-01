'use strict';

const documents = require('../repositories/documents');
const chunks = require('../repositories/chunks');
const { systemAccess, readForLevel } = require('../helpers/access-sql');
const aiSearch = require('../search/ai-search');
const { logger } = require('../utils/logger');
const { auditEvent } = require('../utils/audit');
const config = require('../config');

/** Paths the router can take. Anything else is recorded as 'unknown' rather than trusted. */
const EXTRACTION_PATHS = ['ocr', 'text'];

/**
 * The extraction host's optional provenance, allow-listed and length-capped: it comes from an
 * external process and is served back verbatim. Null when nothing is usable.
 */
function sanitizeExtraction(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const str = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

  const out = {
    // An unrecognised path is 'unknown', NOT dropped: knowing the host claimed something we do not
    // understand is worth more than silently recording nothing.
    path: EXTRACTION_PATHS.includes(raw.path) ? raw.path : 'unknown',
    engine: str(raw.engine, 60),
    doclingVersion: str(raw.doclingVersion, 40),
    // Free-form knobs, but bounded. JSON.stringify so a nested object cannot smuggle in depth.
    options: raw.options === undefined ? undefined : String(JSON.stringify(raw.options)).slice(0, 500),
    at: str(raw.at, 40) || new Date().toISOString()
  };

  for (const key of Object.keys(out)) {
    if (out[key] === undefined) delete out[key];
  }
  return out;
}

// Alerts match these two strings; keep them verbatim.
const CAP_REJECTED = 'chunk ingest rejected: chunk cap exceeded';
const REPEATED_REJECTED = 'chunk ingest rejected: repeated failures';

const INDEX_DELETE_INCOMPLETE = 'chunk ingest incomplete: search index delete failed, retry';
// Fixed text: the stored error is served back, and the bad line is host content.
const STREAM_REFUSED_AFTER_WRITE = 'chunk ingest incomplete: stream refused after a batch was written';
// purge-extraction matches these prefixes to requeue the row without deleting the chunks it kept.
const EMPTY_RESULT_REFUSED = 'chunk ingest refused: extraction produced no chunks';
// The extraction job posts this as its `error`; a test reads it out of extraction-host/job.py.
const OVER_TIME_BUDGET = 'extraction stopped: over the time budget';

// A successful ingest also clears a failed purge's stamp: the chunks it described were replaced.
const INGEST_FAILURES_CLEARED = { chunkIngestFailures: 0, chunkIngestFailedAt: null, chunkPurgeFailedAt: null };

function capExceededMessage() {
  return `${CAP_REJECTED} (limit ${config.maxChunksPerDocument} chunks per document)`;
}

/** Consecutive chunk-ingest failures still inside the window; 0 once the last one has aged out. */
function recentIngestFailures(document) {
  const age = Date.now() - Date.parse(document.chunkIngestFailedAt);
  return age < config.chunkIngestFailureWindowMs ? (document.chunkIngestFailures || 0) : 0;
}

/**
 * Record a failed ingest on the document and count it toward the repeated-failure guard. Never
 * throws: a failure that cannot be recorded must not change the answer the caller gets.
 */
async function tryRecordIngestFailure(document, message, fields = {}) {
  try {
    // Read-then-write: overlapping failed requests can undercount, which only delays the lockout.
    await documents.patchExtraction(document.id, document.projectId, {
      ...fields,
      contentExtractionError: message.slice(0, 500),
      chunkIngestFailures: recentIngestFailures(document) + 1,
      chunkIngestFailedAt: new Date().toISOString()
    });
  } catch (err) {
    logger.warn('[Document Controller] chunk ingest failure not recorded', {
      documentId: document.id, error: err.message, stack: err.stack
    });
  }
}

/** Logged, never thrown: the ingest-failure alert matches this line. */
function logIngestFailure(document, message) {
  logger.error(`[Document Controller] Chunk ingest failed: ${message}`, { documentId: document.id });
}

/** `req.is` is checked first: a bare TypeError here would 500 as if the database failed. */
function ingestStreamed(req) {
  return Boolean(typeof req.is === 'function' && req.is('application/x-ndjson'));
}

/**
 * The one audit row of an ingest the route took up and did not finish. A fixed class, never the
 * message: rows are kept seven years, and a thrown message can carry SDK response text.
 */
function auditIngestFailure(req, document, errorClass, status, err) {
  if (!document) return;
  const detail = { errorClass, status, streamed: ingestStreamed(req) };
  if (errorClass === 'internal') {
    detail.errorName = err && typeof err.name === 'string' ? err.name.slice(0, 60) : 'unknown';
  }
  auditEvent(req, {
    action: 'document.ingest',
    outcome: 'failure',
    targetType: 'document',
    targetId: document.id,
    projectId: document.projectId,
    detail
  });
}

/**
 * The 413 both ingest doors answer with once a document has more chunks than the cap. `stored` is
 * appended to the recorded error only, and `fields` rides the same patch.
 */
async function recordOverCap(req, document, detail, { stored = '', fields = {} } = {}) {
  logger.warn(`[Document Controller] ${CAP_REJECTED}`, {
    documentId: document.id, limit: config.maxChunksPerDocument, ...detail
  });
  const message = capExceededMessage();
  await tryRecordIngestFailure(document, stored ? `${message}; ${stored}` : message, fields);
  auditIngestFailure(req, document, 'cap-exceeded', 413);
  return message;
}

/** A 500 the host will retry: logged for the ingest-failure alert and counted by the guard. */
async function recordWriteIncomplete(req, document, message) {
  logIngestFailure(document, message);
  await tryRecordIngestFailure(document, message);
  auditIngestFailure(req, document, 'write-incomplete', 500);
}

/**
 * A 400 after the ingest was taken up. Once a stream has written a batch, the document holds new
 * chunks over the old extraction, so it is recorded and counted like a write shortfall.
 */
async function recordBadRequest(req, document, message, flushedBatches) {
  if (!(flushedBatches > 0)) return auditIngestFailure(req, document, 'bad-request', 400);
  logIngestFailure(document, `${STREAM_REFUSED_AFTER_WRITE} (${message}; ${flushedBatches} batches written)`);
  await tryRecordIngestFailure(document, STREAM_REFUSED_AFTER_WRITE);
  auditIngestFailure(req, document, 'bad-request-partial', 400);
}

/**
 * A 503 for chunks the search index kept, when Cosmos wrote everything else. Not counted by the
 * guard: an index outage says nothing about the document, and must not lock it out.
 */
function recordIndexDeleteIncomplete(req, document, detail) {
  const message = `${INDEX_DELETE_INCOMPLETE} (${JSON.stringify(detail)})`;
  logIngestFailure(document, message);
  auditIngestFailure(req, document, 'index-delete-incomplete', 503);
  return message;
}

/** The ACL a new chunk carries: the live document's, never the request's. */
function chunkReadOf(document) {
  return Array.isArray(document.read) && document.read.length > 0 ? document.read : readForLevel(2);
}

/** Chunks the row still holds, as its last good ingest counted them. */
function storedChunkCount(document) {
  return Number(document.contentPageCount) || 0;
}

/**
 * Marks the row extracted with an error and writes no chunk. Not counted by the guard. The page
 * fields stay when the row still has chunks, because they describe those chunks.
 */
async function recordNoChunks(ingest, document, message, provenance, keptChunks) {
  await documents.patchExtraction(document.id, document.projectId, {
    contentExtracted: true,
    contentExtractedAt: new Date().toISOString(),
    contentExtractionError: message.slice(0, 500),
    extractionMethod: 'docling',
    ...(keptChunks > 0 ? {} : { contentPageCount: 0, ...(provenance ? { extraction: provenance } : {}) })
  });
  ingest.recorded = true;
}

/**
 * A host-reported `error`. On a row with no chunks its provenance is recorded too, so --retry-failed
 * can see which path failed.
 */
async function recordReportedError(req, ingest, document, error, provenance) {
  await recordNoChunks(ingest, document, String(error), provenance, storedChunkCount(document));
  // Audited: it answers 200 and marks the document extracted with no new text. `outcome` is the
  // reported extraction's, not the request's.
  auditEvent(req, {
    action: 'document.ingest',
    outcome: 'failure',
    targetType: 'document',
    targetId: document.id,
    projectId: document.projectId,
    detail: { chunks: 0, recordedError: true, streamed: false }
  });
}

/** A markdown post that chunked to nothing, without `?force=true`: no chunk is written or deleted. */
async function recordEmptyResult(req, ingest, document, provenance) {
  const keptChunks = storedChunkCount(document);
  const engine = (provenance && provenance.engine) || 'unknown';
  await recordNoChunks(ingest, document, `${EMPTY_RESULT_REFUSED} (engine ${engine})`, provenance, keptChunks);
  logger.warn('[chunk-ingest] empty result refused', { documentId: document.id, keptChunks });
  auditIngestFailure(req, document, 'empty-result-refused', 200);
}

/**
 * The success patch as two, since Cosmos caps a patch at ten operations. The done half goes last, so
 * a failed second patch leaves the document on the work list.
 */
async function recordIngested(ingest, document, found, done) {
  await documents.patchExtraction(document.id, document.projectId, found);
  await documents.patchExtraction(document.id, document.projectId, {
    contentExtracted: true,
    contentExtractedAt: new Date().toISOString(),
    contentExtractionError: null,
    ...INGEST_FAILURES_CLEARED,
    ...done
  });
  ingest.recorded = true;
}

/**
 * Undo an over-cap stream's batches, index rows first so a short index delete keeps the Cosmos
 * chunks for the retry to find (`{ indexIncomplete }`). Else returns the patch and any shortfall.
 */
async function removeOverCapChunks(document) {
  try {
    await aiSearch.deleteChunksForDocument(document.id, { strict: true });
  } catch (err) {
    logger.warn('[Document Controller] over-cap index delete incomplete', {
      documentId: document.id, error: err.message, stack: err.stack
    });
    return { indexIncomplete: err.message };
  }
  const shortfall = [];
  try {
    const removed = await chunks.removeForDocument(systemAccess(), document.id);
    if (removed && removed.failed) {
      logger.warn('[Document Controller] over-cap chunks not fully removed', {
        documentId: document.id, failed: removed.failed, statusCounts: removed.statusCounts
      });
      shortfall.push(`${removed.failed} chunks not removed`);
    }
  } catch (err) {
    logger.warn('[Document Controller] over-cap chunk removal failed', {
      documentId: document.id, error: err.message, stack: err.stack
    });
    shortfall.push('chunk removal failed');
  }
  return {
    stored: shortfall.join('; '),
    fields: { contentExtracted: false, contentPageCount: 0 }
  };
}

/**
 * The token a NEW chunk's parent values carry, so a walk running behind this ingest cannot overwrite
 * them: the row's pending token when it has one, else the ingest's start.
 */
function parentStampedAt(document, startedAt) {
  const token = document && document.parentFieldsPendingAt;
  return typeof token === 'string' ? token : startedAt;
}

module.exports = {
  sanitizeExtraction,
  CAP_REJECTED,
  REPEATED_REJECTED,
  STREAM_REFUSED_AFTER_WRITE,
  EMPTY_RESULT_REFUSED,
  OVER_TIME_BUDGET,
  capExceededMessage,
  recentIngestFailures,
  tryRecordIngestFailure,
  ingestStreamed,
  auditIngestFailure,
  recordOverCap,
  recordWriteIncomplete,
  recordBadRequest,
  recordIndexDeleteIncomplete,
  recordIngested,
  chunkReadOf,
  recordReportedError,
  recordEmptyResult,
  removeOverCapChunks,
  parentStampedAt
};
