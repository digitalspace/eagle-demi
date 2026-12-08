'use strict';

// Sync-out consumer: DEMI document rows, written to Eagle through eagle-api. A row with no Eagle id is
// created under a minted id once SYNC_OUT_EAGLE_NATIVE_ENABLED is on, pointing at DEMI's stored object.

const crypto = require('node:crypto');
const path = require('node:path');
const settings = require('../config').syncOut;
const { logger } = require('../utils/logger');
const documents = require('../repositories/documents');
const projects = require('../repositories/projects');
const notifications = require('../repositories/notifications');
const { ownedOutsideEagle } = require('../ownership/document');
const { isNativeProject, isMintedNative } = require('../merge/project');
const { resolveObjectKey } = require('../storage/objectKey');
const minio = require('../storage/minio');
const sync = require('../storage/store-sync');
const storeSync = require('../jobs/store-sync');
const { DOCUMENT } = require('./kinds');
const {
  requireSettings, call, failure, claimHeld, refreshClaim, endClaim, createMinted, refuseStray, setPublished, isPublic, refsFor
} = require('./eagle');

const NAME = 'eagle';

/** DEMI row field to the eagle-api PUT field it fills. */
const PUT_FIELDS = Object.freeze({
  displayName: 'displayName',
  description: 'description',
  typeId: 'type',
  milestoneId: 'milestone',
  projectPhaseId: 'projectPhase',
  documentAuthorTypeId: 'documentAuthorType',
  datePosted: 'datePosted',
  dateUploaded: 'dateUploaded',
  legislation: 'legislation',
  sortOrder: 'sortOrder'
});

/**
 * `eaoStatus` set by eagle-api's publish (true) and unpublish (false). Its PUT sets `read` on either,
 * opening a sysadmin-only record to staff on Rejected, so they ride only on those calls.
 */
const LEVEL_STATUS = Object.freeze({ Published: true, Rejected: false });

/** eagle-api's document PUT body. Visibility rides only on publish or unpublish, never here. */
function bodyFor(row) {
  const body = {};
  for (const [field, eagleField] of Object.entries(PUT_FIELDS)) {
    if (row[field] !== undefined && row[field] !== null) body[eagleField] = row[field];
  }
  if (row.eaoStatus && !Object.hasOwn(LEVEL_STATUS, row.eaoStatus)) body.eaoStatus = row.eaoStatus;
  return body;
}

/**
 * Fields cleared in DEMI that eagle-api's PUT skips, as it skips every falsy value, so Eagle keeps
 * its old one. Named only against Eagle's raw copy: without one, a never-set field is not a dropped clear.
 */
function unsendable(row) {
  const copy = row.sources && row.sources.eagle;
  if (!copy) return [];
  return Object.entries(PUT_FIELDS)
    .filter(([field, eagleField]) => Object.hasOwn(row, field) && !row[field] && Boolean(copy[eagleField]))
    .map(([field]) => field);
}

const owned = row => Boolean(row && ownedOutsideEagle(row) && documents.isScanCleared(row) &&
  row.syncOut?.eagle?.eagleDeleted !== true);

/** No Eagle id, or a minted one whose create never recorded a send: Eagle may hold nothing under it. */
const needsCreate = row => !row.eagleId || (isMintedNative(row) && !Number.isInteger(row.syncOut?.eagle?.sentVersion));

const isDeleted = row => row.isDeleted === true;

/** A deleted row is never created, but one holding a minted id may have a copy from a create that landed unrecorded. */
const narrowOnly = row => isDeleted(row) && needsCreate(row) && Boolean(row.eagleId);

/** A row DEMI owns that Eagle has not deleted; one Eagle may not hold yet is created only while the native switch is on, never deleted. */
const wants = row => owned(row) &&
  (!needsCreate(row) || narrowOnly(row) || (settings.eagle.nativeEnabled && !isDeleted(row)));

/**
 * The level and feature state Eagle's copy should hold: a deleted row is neither public nor featured.
 * `restamp` asks for the level call even when Eagle's level already matches, to carry `eaoStatus`.
 */
function targetOf(row) {
  // The document's own level: `read` is capped while its project is closed, and eagle-api hides the child itself.
  const published = !isDeleted(row) && isPublic(Array.isArray(row.ownRead) ? row.ownRead : row.read);
  return {
    published,
    // DEMI's featured limit counts no deleted row, so Eagle's must not either.
    featured: !isDeleted(row) && row.isFeatured === true,
    restamp: LEVEL_STATUS[row.eaoStatus] === published
  };
}

/**
 * Take the row's send claim: `{ claim, last }` with the state last sent, `{ missing: true }`,
 * or throws while another delivery holds one.
 */
async function claimSend(row, update) {
  const claim = crypto.randomUUID();
  let held = false;
  let last;
  const result = await update((current) => {
    const entry = current.syncOut && current.syncOut[NAME];
    held = claimHeld(entry, Date.now());
    if (held) return null;
    // Sync-out creates Eagle records unfeatured and records each feature it makes, so a send without one left none.
    if (typeof entry?.published === 'boolean') last = { published: entry.published, featured: entry.featured === true };
    // `creating` is the only status claimHeld and the engine's inFlight treat as a live claim.
    return {
      ...current,
      syncOut: { ...current.syncOut, [NAME]: { ...entry, status: 'creating', claim, claimedAt: new Date().toISOString() } }
    };
  });
  if (result.status === 'missing') return { missing: true };
  if (held) throw new Error(`another delivery is sending document ${row.id} to Eagle`);
  return { claim, last };
}

const NO_DOCUMENT = 'NO_EAGLE_DOCUMENT';
const noDocument = (row, eagleId = row.eagleId) =>
  Object.assign(new Error(`Eagle has no document ${eagleId} stored on row ${row.id}`), { code: NO_DOCUMENT });

const pathOf = eagleId => `/document/${encodeURIComponent(eagleId)}`;

/** An eagle-api document record as `{ published, featured }`; `isFeatured` defaults to false there. */
const stateOf = doc => ({ published: isPublic(doc.read), featured: doc.isFeatured === true });

/**
 * Eagle's copy as `{ published, featured }`, from the echo's raw copy, else `last` sent, else one GET.
 * Null when the GET, filtered by the staff-only client's roles, finds nothing: missing or unreadable.
 */
async function eagleState(s, eagleId, stored, last, logFields) {
  const copy = stored?.sources?.eagle;
  if (copy && Array.isArray(copy.read)) return stateOf(copy);
  if (last) return last;
  const target = `${pathOf(eagleId)}?fields=isFeatured`;
  const res = await call(s, 'GET', target, null, logFields);
  if (!res.ok) throw failure('GET', target, res);
  const [doc] = Array.isArray(res.body) ? res.body : [];
  return doc ? stateOf(doc) : null;
}

/** Feature or unfeature Eagle's copy. eagle-api answers 403 when its project already holds its featured limit. */
async function setFeatured(s, eagleId, featured, logFields) {
  const target = `${pathOf(eagleId)}/${featured ? 'feature' : 'unfeature'}`;
  const res = await call(s, 'PUT', target, null, logFields);
  if (featured && res.status === 403) {
    const limit = res.body?.limit;
    logger.error(`[sync-out eagle] Eagle did not feature document ${eagleId}: its project holds eagle-api's limit` +
      `${limit === undefined ? '' : ` of ${limit}`} featured documents`, { ...logFields, limit });
  }
  if (!res.ok) throw failure('PUT', target, res);
}

/** The state a send left, for the claim record. Unfeatured reads as absent, so false is written only over a true. */
const sentState = (target, last) =>
  ({ published: target.published, ...(target.featured || last?.featured ? { featured: target.featured } : {}) });

/** Move Eagle's level, then its feature state, to `target` where `before` differs or `target` asks a restamp. */
async function moveState(s, eagleId, before, target, logFields) {
  // eagle-api's unpublish marks the document Rejected, so it is called only when the level moved or the row is Rejected.
  // A Published row is published again for the same reason: publish is the only call that sets it.
  if (before.published !== target.published || target.restamp) {
    await setPublished(s, pathOf(eagleId), target.published, logFields);
  }
  // Asked again, eagle-api counts the document itself against the limit and answers 403.
  if (before.featured !== target.featured) await setFeatured(s, eagleId, target.featured, logFields);
}

/** PUT the row's fields: `null` when Eagle has no document under the id, else the record eagle-api saved. */
async function putFields(s, eagleId, row, logFields) {
  const res = await call(s, 'PUT', pathOf(eagleId), bodyFor(row), logFields);
  if (res.status === 404) return null;
  if (!res.ok) throw failure('PUT', pathOf(eagleId), res);
  return res.body ?? {};
}

const internalExtOf = row => String(row.fileExt || path.posix.extname(row.s3Key || '')).replace(/^\./, '').toLowerCase();

/** The create body for `/document/stored`. eagle-api's download needs both the file name and the type. */
const storedBodyFor = (row, project) => ({
  ...bodyFor(row),
  project,
  internalURL: resolveObjectKey(row.s3Key),
  documentFileName: row.documentFileName || row.displayName || path.posix.basename(row.s3Key),
  internalExt: internalExtOf(row),
  passedAVCheck: row.scanStatus === 'clean'
});

/**
 * The parent's Eagle id, once Eagle holds the parent. A missing parent, or a native one whose create has
 * not landed, is waited for; any other parent without an Eagle id never reaches Eagle through sync-out.
 */
async function readyParentEagleId(row, logFields) {
  const fields = { ...logFields, parentId: row.projectId };
  // A notification parent wins over a project, as on intake (parentOf), and resolves as an Update's does.
  const notification = await notifications.readForWrite(String(row.projectId));
  if (notification) {
    const { ref, waiting } = refsFor(DOCUMENT, row, fields);
    const eagleId = ref('notification', row.projectId, notification);
    const waits = waiting();
    if (waits.length) {
      logger.warn(`[sync-out eagle] document ${row.id} waits: ${waits.join('; ')}`, { ...fields, waiting: waits });
      throw new Error(`parent notification ${row.projectId} of document ${row.id} not yet in Eagle`);
    }
    return eagleId;
  }
  const parent = await projects.readForWrite(row.projectId);
  const out = parent?.syncOut?.eagle;
  if (parent && !parent.eagleId && !isNativeProject(parent)) {
    logger.error(`[sync-out eagle] project ${row.projectId} of row ${row.id} has no eagleId, nothing sent`, fields);
    throw new Error(`project ${row.projectId} of row ${row.id} has no eagleId`);
  }
  if (!parent || !parent.eagleId || (out?.mintedId === String(parent.eagleId) && !Number.isInteger(out.sentVersion))) {
    logger.warn(`[sync-out eagle] parent project ${row.projectId} not yet in Eagle; document ${row.id} waits`, fields);
    throw new Error(`parent project ${row.projectId} of document ${row.id} not yet in Eagle`);
  }
  return String(parent.eagleId);
}

/**
 * eagle-api's `/document/stored` answers 400 unless NRS holds the key, so a key only in Azure is
 * copied there first. A failed copy throws, and the message retries.
 */
async function ensureInNrs(key, logFields) {
  if (await sync.withTimeout(minio.statObject(key), sync.NRS_TIMEOUT_MS, 'NRS stat')) return;
  // NRS was just read as missing, so the sync can only copy to NRS or write nothing. Unconfigured, it
  // cannot run, and the error names the missing object rather than the missing settings.
  const { outcome } = storeSync.configured()
    ? await sync.syncKey(storeSync.contextFor(), key, { nrs: null })
    : { outcome: 'unconfigured' };
  if (outcome !== 'toNrs') {
    logger.error(`[sync-out eagle] ${key} is not in NRS and was not copied there: sync ended ${outcome}`, logFields);
    throw new Error(`${key} not in NRS: sync ended ${outcome}`);
  }
  logger.info(`[sync-out eagle] copied ${key} to NRS before the create`, logFields);
}

/** Move a just-created record to the row's level and feature state, from the echo, else Eagle's own answer. */
async function stateAfterCreate(s, row, eagleId, logFields) {
  const stored = await documents.readForWrite(row.id, row.projectId);
  const before = await eagleState(s, eagleId, stored, null, logFields);
  if (!before) throw noDocument(row, eagleId);
  await moveState(s, eagleId, before, targetOf(row), logFields);
}

/** POST a row Eagle does not hold yet under a minted id; eagle-api points the record at DEMI's stored object. */
async function create(s, row, update) {
  const logFields = { rowId: row.id, eagleId: row.eagleId || null, kind: DOCUMENT };
  // Held, not skipped: a skip records the version as sent, so the row would never go once the switch is on.
  if (!settings.eagle.nativeEnabled) return { status: 'held' };
  refuseStray(row);
  if (!row.s3Key || !internalExtOf(row)) {
    const reason = row.s3Key ? `no file type in fileExt or s3Key ${row.s3Key}` : 'no s3Key';
    logger.error(`[sync-out eagle] document ${row.id} has ${reason}, not created in Eagle`, logFields);
    throw new Error(`document ${row.id} has ${reason}`);
  }
  const body = storedBodyFor(row, await readyParentEagleId(row, logFields));
  await ensureInNrs(row.s3Key, logFields);
  return createMinted(s, row, body, update, logFields, {
    kind: DOCUMENT,
    path: '/document/stored',
    noun: 'document',
    put: async (eagleId, fields) => Boolean(await putFields(s, eagleId, row, fields)),
    mintedOnly: true,
    unknownId: () => ({
      line: 'Eagle stored the document under an unknown id; find it by project and file name',
      fields: { eagleProjectId: body.project, documentFileName: body.documentFileName }
    }),
    twinOf: async eagleId => Boolean(await documents.readForWrite(eagleId, row.projectId)),
    // A new record is staff-only, but after a 409 it holds whatever level an earlier attempt left.
    afterCreate: (eagleId, fields) => stateAfterCreate(s, row, eagleId, fields)
  });
}

/** Write the row's fields and level to its Eagle document. `update` is the engine's etag-guarded write of this row. */
async function send(row, { update }) {
  if (!owned(row)) return { status: 'skipped' };
  const s = requireSettings({ milestone: false });
  const narrowing = narrowOnly(row);
  if (needsCreate(row) && !narrowing) return isDeleted(row) ? { status: 'skipped' } : create(s, row, update);
  const eagleId = String(row.eagleId);
  const target = targetOf(row);
  const { published } = target;
  const logFields = { rowId: row.id, eagleId, kind: DOCUMENT };

  const claimed = await claimSend(row, update);
  if (claimed.missing) return { status: 'skipped' };
  const { claim } = claimed;
  let changed;
  try {
    let before = await eagleState(s, eagleId, row, claimed.last, logFields);
    if (!before) {
      logger.warn(`[sync-out eagle] document ${row.id}: Eagle GET returned no record the sync-out client can read; sending the PUT`,
        logFields);
    }
    // eagle-api's PUT finds the record with no read filter, so its 404 alone says Eagle holds nothing.
    const saved = await putFields(s, eagleId, row, logFields);
    if (!saved) {
      if (isMintedNative(row)) throw noDocument(row);
      logger.warn(`[sync-out eagle] document ${row.id}: Eagle has no ${eagleId}, not sent`, logFields);
      await endClaim(update, claim, 'skipped');
      return { status: 'skipped' };
    }
    before ||= stateOf(saved);
    changed = published !== before.published;
    // A PUT slower than the lease may have lost the claim; the new holder sends the newer state.
    await refreshClaim(row, update, claim);
    await moveState(s, eagleId, before, target, logFields);
    await endClaim(update, claim, 'sent', null, sentState(target, claimed.last));
  } catch (err) {
    if (narrowing && err.code === NO_DOCUMENT) {
      // Held, not skipped: a skip records the version as sent, and a row restored later would then never be created.
      logger.info(`[sync-out eagle] deleted document ${row.id}: Eagle holds nothing under ${eagleId}, nothing to narrow`, logFields);
      await endClaim(update, claim, 'held');
      return { status: 'held' };
    }
    logger.error(`[sync-out eagle] document ${row.id} not sent to Eagle ${eagleId}: ${err.message}`,
      { ...logFields, error: err.message });
    await endClaim(update, claim, 'failed').catch(releaseErr => logger.error('[sync-out eagle] claim not released',
      { ...logFields, error: releaseErr.message }));
    throw err;
  }
  const level = changed ? (published ? 'published' : 'unpublished') : 'level unchanged';
  logger.info(`[sync-out eagle] document ${row.id} sent to Eagle ${eagleId}, ${level}`, { ...logFields, published, changed });
  const cleared = unsendable(row);
  if (cleared.length) {
    logger.warn(`[sync-out eagle] document ${row.id}: eagle-api cannot clear ${cleared.join(', ')}, Eagle keeps its old values`,
      { ...logFields, fields: cleared });
  }
  return { status: 'sent', eagleId };
}

module.exports = {
  name: NAME,
  // The flag lives here, not in wants(): a message queued while it is off must stay queued, not be recorded as sent.
  enabled: () => settings.eagle.enabled && settings.eagle.documentEnabled,
  enableSettings: Object.freeze(['SYNC_OUT_EAGLE_ENABLED', 'SYNC_OUT_EAGLE_DOCUMENT_ENABLED']),
  wants,
  inFlight: entry => Boolean(claimHeld(entry, Date.now())),
  send,
  bodyFor
};
