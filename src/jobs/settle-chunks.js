'use strict';

const { sameRead } = require('../helpers/chunk-acl');
const { logger } = require('../utils/logger');

/**
 * Run after any write of a document's chunk `read`: clears the mark when the chunks agree with the stored row, else raises
 * it again (`conflict` with `reraised`). A `conflict` without `reraised` is a newer change's mark, with its own re-stamp.
 *
 * @param {{documents: object, chunks: object}} repositories passed in, so a script settles through its own
 * @param {object} walked the row the walk copied from: `id`, `projectId` and its `parentFieldsPendingAt`
 * @returns {Promise<{status: 'cleared'|'unflagged'|'conflict'|'missing', reraised?: true, mismatched?: number, row?: object, pendingAt?: string|null, reason?: string}>}
 */
async function settleChunks({ documents, chunks }, access, walked) {
  const { id } = walked;
  // The row first: whoever moves it after this read writes the chunks too, and settles them itself.
  const row = await documents.getById(access, id, walked.projectId);
  if (!row) return gone(walked, 'lookup');

  const fields = chunks.walkFieldsOf(row);
  const mismatched = (await chunks.parentFieldRowsForDocument(access, id))
    .filter(chunk => !chunks.chunkMatchesParent(chunk, fields) || !sameRead(chunk.read, fields.read)).length;
  if (mismatched > 0) return raiseAgain(documents, row, mismatched);

  const token = typeof walked.parentFieldsPendingAt === 'string' ? walked.parentFieldsPendingAt : null;
  if (!token && row.parentFieldsPending !== true) return { status: 'unflagged' };
  // A mark raised during the walk is not this walk's to clear.
  if (!token && typeof row.parentFieldsPendingAt === 'string') return ownedByNewer(row, row.parentFieldsPendingAt);

  // On the token, not the etag, so an unrelated write cannot block the clear. A mark stored with no
  // token has nothing to guard on.
  const result = await documents.setParentFieldsPending(
    id, row.projectId, false, token ? { pendingAt: token } : undefined);
  if (result.status === 'conflict') return ownedByNewer(row, token);
  if (result.status === 'missing') return gone(row, result.reason);
  return result;
}

async function raiseAgain(documents, row, mismatched) {
  const raised = await documents.setParentFieldsPending(row.id, row.projectId, true);
  if (raised.status === 'missing') return gone(row, raised.reason);
  const { pendingAt } = raised;
  logger.warn(`[chunk restamp] document ${row.id}: ${mismatched} chunks do not match the row, mark raised again`, {
    documentId: row.id, projectId: row.projectId, mismatched, pendingAt
  });
  return {
    status: 'conflict', reraised: true, mismatched, pendingAt,
    row: { ...row, parentFieldsPending: true, parentFieldsPendingAt: pendingAt }
  };
}

/** Info, not warn: the newer change has a re-stamp of its own, which clears the mark. */
function ownedByNewer({ id, projectId }, pendingAt) {
  logger.info('[chunk restamp] a newer parent-field change owns the flag, left raised', {
    documentId: id, projectId, pendingAt
  });
  return { status: 'conflict', pendingAt };
}

/** The row went after the walk, and its chunks go with it. */
function gone({ id, projectId }, reason) {
  logger.warn('[chunk restamp] document gone before the pending flag could be cleared', {
    documentId: id, projectId, reason
  });
  return { status: 'missing', reason };
}

module.exports = { settleChunks };
