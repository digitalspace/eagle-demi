'use strict';

/**
 * Off the request: the walk scales with the document (6k chunks is ~60 bulk calls) and eagle-api's
 * push allows 10 s. The body carries ids only, so a redelivery stamps the current values.
 */

const config = require('../config');
const { queueClientFor } = require('./queue-client');
const { settleChunks } = require('./settle-chunks');
const documents = require('../repositories/documents');
const chunks = require('../repositories/chunks');
const { systemAccess } = require('../helpers/access-sql');
const { logger } = require('../utils/logger');
const { queueBody } = require('../utils/queue-message');
const { mapLimit } = require('../utils/worker-pool');

/**
 * The name alone, as `api/index.js` guards the trigger: a name with no storage account behind it
 * fails the enqueue instead of falling back to the slow inline path.
 */
function enabled() {
  return Boolean(config.chunkRestampQueue);
}

function queueClient() {
  return queueClientFor({
    name: config.chunkRestampQueue,
    setting: 'CHUNK_RESTAMP_QUEUE',
    feature: 'chunk re-stamping'
  });
}

/** The `scope` of a message that stands for every flagged document of one project. */
const PROJECT_SCOPE = 'project';

/**
 * A retry is a new message whose `dequeueCount` restarts at 1, so `attempt` travels in the body.
 *
 * @param {object} [options] `sendMessage` options — `visibilityTimeout`, in seconds, for a retry.
 */
async function send(body, attempt = 1, options = undefined) {
  // `messageEncoding: "none"` (host.json) applies to every queue in this app, so the body is the
  // JSON text itself — base64 on this side would reach the trigger undecodable.
  await queueClient().sendMessage(JSON.stringify({ ...body, ...(attempt > 1 ? { attempt } : {}) }), options);
}

/** One document. `projectId` is the partition key, so the handler can point-read. */
async function enqueue({ documentId, projectId, attempt }, options) {
  await send({
    documentId: String(documentId),
    projectId: projectId === undefined || projectId === null ? null : String(projectId)
  }, attempt, options);
}

/** Every flagged document of one project, as one message: the cascade that owes it is on a request. */
async function enqueueProject({ projectId, attempt }, options) {
  await send({ scope: PROJECT_SCOPE, projectId: String(projectId) }, attempt, options);
}

/**
 * The Node worker JSON-parses a queue body before the handler sees it, so an object is normal.
 * Unreadable bodies throw so they reach the poison queue instead of vanishing.
 */
function parseMessage(message) {
  const body = queueBody(message, 'chunk restamp');
  if (body && body.scope === PROJECT_SCOPE) return parseProject(body);
  if (!body || typeof body !== 'object' || !body.documentId) {
    throw new Error('chunk restamp message carries no documentId');
  }
  return {
    documentId: String(body.documentId),
    // Presence, not value: `''` and `null` are both real partitions, so a falsy test or `??` turns
    // a pinned read into a cross-partition scan. Only an absent key means "unknown".
    projectId: 'projectId' in body ? body.projectId : undefined,
    attempt: Number(body.attempt) || 1
  };
}

/** Refuses a message with no usable id: the list it drives would then cover every project. */
function parseProject({ projectId, attempt }) {
  if (typeof projectId !== 'string' || projectId.trim() === '') {
    throw new Error('chunk restamp project message carries no projectId');
  }
  return { scope: PROJECT_SCOPE, projectId, attempt: Number(attempt) || 1 };
}

/**
 * Seconds, doubled per attempt. Retried here because host.json's `visibilityTimeout` is one hour for
 * every queue (sized for the zip worker), so letting the message reappear costs an hour per 429.
 */
const RETRY_VISIBILITY_SECONDS = 30;

/**
 * Never swallows: the write has finished, so a failure is retried and then poisoned.
 *
 * @param {object} [delivery] `attempt` is this message's `dequeueCount`, `maxAttempts` host.json's
 *                            `maxDequeueCount`; api/index.js reads both off the trigger.
 */
async function run(message, { attempt: dequeueCount = 1, maxAttempts = 1 } = {}) {
  const { attempt: carried, ...job } = parseMessage(message);
  const forProject = job.scope === PROJECT_SCOPE;
  const label = forProject ? `project ${job.projectId}` : job.documentId;
  // `carried` counts retries this job sent itself, `dequeueCount` redeliveries of THIS message.
  // Either reaching the ceiling is the last attempt.
  const attempt = Math.max(carried, dequeueCount);

  // A spent message is thrown straight back: only the queue can poison it, and only after
  // `maxDequeueCount` deliveries, so redoing the walk would spend the same minutes on a dead job.
  if (carried >= maxAttempts && dequeueCount > 1) {
    throw new Error(
      `chunk restamp for ${label} already failed its last attempt; this delivery ` +
      'is only spending the message into the poison queue');
  }

  try {
    return await (forProject ? queueFlagged(job.projectId) : restamp(job.documentId, job.projectId));
  } catch (err) {
    if (attempt < maxAttempts && await requeue(job, { label, attempt, maxAttempts, err })) {
      // Returning completes the ORIGINAL message: the retry is the new one on its short hide.
      return { ...job, retryQueued: attempt + 1 };
    }
    if (attempt >= maxAttempts) {
      // The literal string the poison alert matches (azure/modules/observability.bicep), logged
      // only on the delivery that will poison.
      logger.error(`[chunk restamp] job failed ${label}: ${err.message}`, {
        ...job, attempt, error: err.message, stack: err.stack
      });
    }
    throw err;
  }
}

/** Sends in flight while one project's documents are queued. */
const QUEUE_CONCURRENCY = 10;

/**
 * Queue the per-document message of each flagged document in a project. Throws when a send failed, so
 * the project message retries; a document queued twice only gets the same values again.
 */
async function queueFlagged(projectId) {
  const rows = await documents.listParentFieldsPending(systemAccess(), { projectId });
  const errors = [];
  await mapLimit(rows, QUEUE_CONCURRENCY, async (row) => {
    try {
      await enqueue({ documentId: row.id, projectId: row.projectId });
    } catch (err) {
      errors.push(err);
    }
  });

  const queued = rows.length - errors.length;
  logger.info(`[chunk restamp] project ${projectId}: ${queued} of ${rows.length} flagged documents queued`, {
    projectId, queued, failed: errors.length
  });
  if (errors.length > 0) {
    throw new Error(
      `${errors.length} of ${rows.length} flagged documents could not be queued: ${errors[0].message}`,
      { cause: errors[0] });
  }
  return { projectId, queued };
}

async function restamp(documentId, projectId) {
  const access = systemAccess();
  // Taken before the read, so it is the delivery instant: the walk serves values that are at least
  // this new, and a row carrying no pending token has nothing better to offer.
  const deliveredAt = new Date().toISOString();

  // Re-read rather than trust the message: this is what makes a redelivered or out-of-order
  // message stamp the CURRENT values instead of an older edit's.
  const document = await documents.getById(access, documentId, projectId);
  if (!document) {
    // Purged between the write and the pickup. Its chunks went with it, and a retry cannot bring
    // the row back, so this is a completed message rather than a failed one.
    logger.warn('[chunk restamp] document no longer exists, nothing to re-stamp', {
      documentId, projectId
    });
    return { documentId, patched: 0, failed: 0 };
  }

  // Every patch is guarded on the flag's token, so a chunk a newer walk or ingest already stamped
  // keeps its values and comes back as `skippedNewer` instead of getting superseded ones.
  const stampedAt = typeof document.parentFieldsPendingAt === 'string'
    ? document.parentFieldsPendingAt
    : deliveredAt;
  const result = await chunks.setParentFieldsForDocument(access, documentId, document, { stampedAt });
  // `skippedNewer` is an outcome, not a shortfall: `settleChunks` checks what those chunks hold.
  logger.info('[chunk restamp] chunks re-stamped', {
    documentId, projectId, stampedAt,
    patched: result.succeeded, failed: result.failed, skippedNewer: result.skippedNewer
  });

  if (result.failed > 0) {
    throw new Error(
      `chunk parent-field patch failed for ${result.failed} of ` +
      `${result.succeeded + result.failed} chunks of document ${documentId}`
    );
  }

  const settled = await settleChunks({ documents, chunks }, access, document);
  if (settled.reraised) {
    throw new Error(`${settled.mismatched} chunks do not match the document after the walk, it has to run again`);
  }

  return { documentId, patched: result.succeeded, failed: result.failed };
}

/** Send the same job back on a short hide. False when that failed, and the caller then throws so
 *  the host's own redelivery is what retries. */
async function requeue(job, { label, attempt, maxAttempts, err }) {
  const visibilityTimeout = RETRY_VISIBILITY_SECONDS * 2 ** (attempt - 1);
  const again = job.scope === PROJECT_SCOPE ? enqueueProject : enqueue;
  try {
    await again({ ...job, attempt: attempt + 1 }, { visibilityTimeout });
  } catch (sendErr) {
    logger.error('[chunk restamp] retry could not be queued', {
      ...job, attempt, error: sendErr.message, stack: sendErr.stack, cause: err.message
    });
    return false;
  }
  logger.warn(
    `[chunk restamp] attempt failed ${label} (${attempt}/${maxAttempts}): ${err.message}`,
    { ...job, attempt, visibilityTimeout, error: err.message, stack: err.stack }
  );
  return true;
}

module.exports = { enabled, enqueue, enqueueProject, parseMessage, run };
