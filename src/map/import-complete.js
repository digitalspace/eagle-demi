'use strict';

// `mapImportDone`: the import job's result for one import, found in its owner's partition. Only a
// `building` import takes it, so a repeat message for a finished import changes nothing.

const cosmos = require('../db/cosmos-nosql');
const userdata = require('../repositories/userdata');
const imports = require('./imports');
const settings = require('./settings');
const { logger } = require('../utils/logger');

const REASON = /^[a-z][a-z-]{0,63}$/;
const MAX_MESSAGE = 500;
const MAX_USER_ID = 256;

const isCount = value => Number.isInteger(value) && value >= 0;
const isBounds = value => Array.isArray(value) && value.length === 4 && value.every(Number.isFinite);

/** The done message as the fields to store, or null when it does not match the job's contract. */
function parseDone(body) {
  if (!body || typeof body !== 'object') return null;
  const { importId, userId, status, reason, message, counts, bounds } = body;
  if (typeof importId !== 'string' || !settings.IMPORT_ID.test(importId)) return null;
  if (typeof userId !== 'string' || userId === '' || userId.length > MAX_USER_ID) return null;
  if (status === 'ready') {
    const { features, dropped, repaired } = counts || {};
    if (![features, dropped, repaired].every(isCount) || !isBounds(bounds)) return null;
    return { importId, userId, fields: { status, reason: null, message: null, counts: { features, dropped, repaired }, bounds } };
  }
  if (status !== 'failed' || typeof reason !== 'string' || !REASON.test(reason)) return null;
  const text = typeof message === 'string' ? message.slice(0, MAX_MESSAGE) : null;
  return { importId, userId, fields: { status, reason, message: text, counts: null, bounds: null } };
}

/**
 * A message for an import that is not building. A repeat for a finished import changes nothing; for a
 * deleted one the job wrote after the delete, so its outputs go. An id another user owns is left alone.
 */
async function settleLate(record, done) {
  const current = await userdata.getItem(done.userId, record.id);
  if (current && current.status !== 'deleted') {
    logger.info('[map] import done message for a finished import ignored', { importId: done.importId });
    return 'ignored';
  }
  if (!current) {
    const elsewhere = await cosmos.queryValue(userdata.CONTAINER, {
      query: 'SELECT VALUE COUNT(1) FROM c WHERE c.id = @id',
      parameters: [{ name: '@id', value: record.id }]
    });
    if (elsewhere) {
      logger.error('[map] import done message names the wrong owner; nothing removed', { importId: done.importId });
      return 'ignored';
    }
  }
  await imports.removeOutputs(done.importId);
  logger.info('[map] outputs of a deleted import removed', { importId: done.importId });
  return 'removed';
}

/** Queue entry. A message off the contract is logged and dropped; a Cosmos failure throws so the queue redelivers. */
async function completeImport(message, now = Date.now()) {
  let body = message;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  const done = parseDone(body);
  if (!done) {
    logger.error('[map] import done message does not match the contract');
    return 'invalid';
  }
  const record = { id: imports.recordId(done.importId), userId: done.userId };
  if (!await imports.moveOn(record, 'building', { ...done.fields, finishedAt: new Date(now).toISOString() })) {
    return settleLate(record, done);
  }
  logger.info('[map] import finished', { importId: done.importId, status: done.fields.status, reason: done.fields.reason });
  return done.fields.status;
}

module.exports = { parseDone, completeImport };
