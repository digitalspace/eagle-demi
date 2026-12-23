'use strict';

const { readForLevel } = require('./access-sql');

/**
 * The ACL a document's chunks carry: the live document's, never the request's. Throws on a row with
 * no `read`, so a projection that left the column out fails instead of reading as level 2.
 */
function chunkReadOf(document) {
  if (!Array.isArray(document?.read)) {
    throw new TypeError(`[chunks] document ${document?.id} has no read[] to copy onto its chunks`);
  }
  return document.read.length > 0 ? document.read : readForLevel(2);
}

/** The same roles in any order. A side with no list matches nothing, not even another missing one. */
function sameRead(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const [left, right] = [new Set(a), new Set(b)];
  return left.size === right.size && [...left].every(role => right.has(role));
}

/**
 * Whether an edit moved the ACL the chunks carry. False unless both rows hold a `read`: a stream
 * compares the document with a stamp that has none. To check stored chunks, use `sameRead`.
 */
function chunkReadMoved(before, after) {
  if (!Array.isArray(before?.read) || !Array.isArray(after?.read)) return false;
  return !sameRead(chunkReadOf(before), chunkReadOf(after));
}

module.exports = { chunkReadOf, sameRead, chunkReadMoved };
