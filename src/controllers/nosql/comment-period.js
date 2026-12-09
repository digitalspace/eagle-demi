'use strict';

// The Eagle echo path for `CommentPeriod`. A period never out-ranks its project
// (`constrainToProject` keeps the lower level), so an unpublished project hides its periods.

// A `ProjectNotification` parent has no ACL to out-rank: the period keeps its own `read[]` minus
// compliance, partitioned under the notification id. `helpers/parent-admit` tells the parents apart.

// Comments are gated on their own stored `read[]`, never on the period's, so every level change
// here is re-derived onto them.

// Eagle sends a hard delete as a push with `isDeleted: true`; DEMI flags it and narrows to level 2.
// Only a later push of the same id clears the flag: Mongo never reuses an ObjectId.

// A row ENGAGE or DEMI owns takes only the Eagle id, raw copy and staff fields its owner does not
// write (`KEPT_FROM_ECHO`): an Eagle push is often the echo of what DEMI sent.

// A period DEMI took over but has not sent also takes Eagle's publish, unpublish and delete: until
// DEMI sends, eagle-admin still writes it in Eagle and nothing else would carry those to DEMI.

const commentPeriods = require('../../repositories/comment-periods');
const comments = require('../../repositories/comments');
// The widest a deleted period may be stored at, and the ceiling the cascade later re-derives it
// under: one value, so the two cannot drift apart.
const { constrainToProject, DELETED_CEILING } = require('../../repositories/documents');
const { admitParent, refusalCode } = require('../../helpers/parent-admit');
const { eagleBaseAcl, eagleReadUnder } = require('../../seed/transform');
const { systemAccess, sameAccess } = require('../../helpers/access-sql');
const { mirrorError } = require('../../helpers/duplicate-id');
const { nextSyncVersion } = require('../../sync-out/kinds');
const { logger } = require('../../utils/logger');
const { auditEvent } = require('../../utils/audit');
const { eaglePush, mismatchedPush, ignoreStalePush, pushConflict } = require('./eagle-mirror');
const {
  upsertWithRetry, closeUnderClosedParent, readSettled, finishWrite
} = require('../../domain/eagle-push');

/** Staff fields an Eagle echo leaves alone, by the `sourceSystem` that writes them. */
const KEPT_FROM_ECHO = Object.freeze({
  engage: ['metURLAdmin'],
  demi: ['metURLAdmin', 'commentIdCount', 'milestone', 'dateUpdated']
});
const ownedElsewhere = (row) => Boolean(row) && Object.hasOwn(KEPT_FROM_ECHO, row.sourceSystem);

/** Eagle's staff-side period fields. */
function staffFields(doc) {
  const list = (v) => (Array.isArray(v) ? v : []);
  return {
    ceaaAdditionalText: doc.ceaaAdditionalText || '',
    ceaaInformationLabel: doc.ceaaInformationLabel || '',
    ceaaRelatedDocuments: doc.ceaaRelatedDocuments || '',
    classificationRoles: list(doc.classificationRoles),
    classifiedPercent: doc.classifiedPercent ?? null,
    commenterRoles: list(doc.commenterRoles),
    commentIdCount: doc.commentIdCount ?? null,
    dateCompletedEst: doc.dateCompletedEst || null,
    dateStartedEst: doc.dateStartedEst || null,
    dateUpdated: doc.dateUpdated || null,
    downloadRoles: list(doc.downloadRoles),
    isClassified: doc.isClassified ?? null,
    isResolved: doc.isResolved ?? null,
    isVetted: doc.isVetted || '',
    metURLAdmin: doc.metURLAdmin || '',
    milestone: doc.milestone ? String(doc.milestone) : null,
    periodType: doc.periodType || '',
    phase: doc.phase || '',
    phaseName: doc.phaseName || '',
    publishedPercent: doc.publishedPercent ?? null,
    rangeOption: doc.rangeOption || '',
    rangeType: doc.rangeType || '',
    resolvedPercent: doc.resolvedPercent ?? null,
    userCan: doc.userCan || '',
    vettedPercent: doc.vettedPercent ?? null,
    vettingRoles: list(doc.vettingRoles)
  };
}

/** The mirror row: the fields eagle-public renders, plus the raw Eagle record behind them. */
function mirrorItem(eagleId, doc, projectId, read, existing) {
  return {
    id: eagleId,
    eagleId,
    // DEMI project id (or a notification parent's own id), as `documents` partitions, so both
    // containers answer a scoped caller on the value eagle-public sends as `project`.
    projectId: String(projectId),
    sourceSystem: 'eagle',

    dateStarted: doc.dateStarted || null,
    dateCompleted: doc.dateCompleted || null,
    dateAdded: doc.dateAdded || null,
    isMet: doc.isMet === true,
    metURL: doc.metURL || '',
    // The Engage banner the project overview renders beside `metURL`. Without it the callout has
    // no image at all.
    metBannerImageUrl: doc.metBannerImageUrl || '',
    informationLabel: doc.informationLabel || '',
    instructions: doc.instructions || '',
    // What eagle-public's comment period card and comments page render as the period's blurb.
    additionalText: doc.additionalText || '',
    openHouses: Array.isArray(doc.openHouses) ? doc.openHouses : [],
    relatedDocuments: Array.isArray(doc.relatedDocuments) ? doc.relatedDocuments : [],
    commentTip: doc.commentTip || '',
    ...staffFields(doc),

    // Flag, never remove: staff and reconcile still see what Eagle dropped. `helpers/acl-cascade`
    // checks this flag, not the raw copy, because the Eagle copy still says public.
    isDeleted: doc.isDeleted === true,

    // read[] is authoritative and isPublished mirrors it (ADR-004), as every other mirror does.
    isPublished: read.includes('public'),
    read,
    sources: { ...(existing && existing.sources), eagle: doc }
  };
}

/** A DEMI period whose Eagle id sync-out neither minted nor has sent to: taken over from Eagle, not yet sent. */
function takenOverUnsent(row) {
  const entry = (row.syncOut && row.syncOut.eagle) || {};
  return row.sourceSystem === 'demi' && !Number.isInteger(entry.sentVersion) && entry.mintedId !== String(row.eagleId);
}

/** The Eagle echo applied to a row ENGAGE or DEMI owns; `read` is the mirror's, under the parent and delete ceilings. */
function eagleOwnedOnto(current, eagleId, doc, read) {
  // Delete of an old Eagle id that sync-out dropped to recreate the period under a new project:
  // the row stays tied to its new id.
  if (doc.isDeleted === true && current.eagleId !== eagleId) return current;
  const staff = staffFields(doc);
  for (const field of KEPT_FROM_ECHO[current.sourceSystem]) delete staff[field];
  const row = { ...current, ...staff, eagleId, sources: { ...current.sources, eagle: doc } };
  // Eagle may still number comments on any DEMI period; DEMI never reuses a number an echo showed.
  if (current.sourceSystem === 'demi') row.commentIdCount = higherCount(current.commentIdCount, doc.commentIdCount);
  const stored = takenOverUnsent(current) && echoedRead(current, doc, read);
  if (!stored) return row;
  return {
    ...row,
    read: stored,
    isPublished: stored.includes('public'),
    isDeleted: current.isDeleted === true || doc.isDeleted === true,
    sources: { ...row.sources, demi: { read: eagleBaseAcl(doc.read) } },
    // Raised so a send already in flight records an older version and this state is sent after it.
    syncVersion: nextSyncVersion(current)
  };
}

/** The read an unsent taken-over row stores from Eagle's delete, unpublish or publish; null when it keeps its own. */
function echoedRead(current, doc, read) {
  if (doc.isDeleted === true) return constrainToProject(read, current.read);
  // Only a level change Eagle just made: an unrelated Eagle edit never undoes a DEMI publish or unpublish.
  const isPublic = acl => eagleBaseAcl(acl).includes('public');
  const was = isPublic(current.sources.eagle && current.sources.eagle.read);
  const now = isPublic(doc.read);
  if (was && !now) return constrainToProject(read, current.read);
  return !was && now && current.isDeleted !== true ? read : null;
}

/** The higher of two comment counts, ignoring one that is not a count. */
function higherCount(stored, echoed) {
  const counts = [stored, echoed].filter(Number.isInteger);
  return counts.length ? Math.max(...counts) : stored;
}

/**
 * Row for this push: by Eagle id, else an ENGAGE or DEMI row tied to it in any partition, else an
 * unclaimed ENGAGE row on the same URL. A delete never claims a row by URL. `onRemoved` as for `readSettled`.
 */
function readTarget(eagleId, doc, projectId, onRemoved) {
  return readSettled(commentPeriods, eagleId, projectId, {
    onRemoved,
    fallback: async () => await commentPeriods.readForWriteByEagleId(eagleId, projectId)
      || (doc.isDeleted !== true && await commentPeriods.readForWriteEngageByMetUrl(doc.metURL, projectId))
  });
}

/**
 * `parent` as stored now; one that is gone, or whose ref now names another parent, allows staff. Called after each read
 * of the stored period: a parent that closes later patches that period, so the write gets a 412.
 */
async function parentNow(ref, childId, parent) {
  const now = await admitParent(ref, { childId });
  return now && now.id === String(parent.id) ? now : { id: parent.id, read: DELETED_CEILING };
}

/** The read Eagle's period takes under `parent`. A notification has no ACL to out-rank; a deleted period allows staff. */
function readUnder(doc, parent) {
  const read = parent.kind === 'notification' ? eagleBaseAcl(doc.read) : eagleReadUnder(doc.read, parent.read);
  return doc.isDeleted === true ? constrainToProject(read, DELETED_CEILING) : read;
}

/**
 * Mirror one raw Eagle `CommentPeriod` for the push handler or src/scripts/seed-public-reads.js; null
 * when the parent is missing (push answers 404, backfill counts it). `ignored` (stale, dropped-by-sync-out) wrote nothing.
 * @param {object} [parentRow] the admitted parent from `helpers/parent-admit`; no `kind` = project
 * @returns {Promise<{saved, existing, cascadeError}|{ignored, existing}|null>}
 */
async function mirrorFromEagle(eagleId, doc, parentRow, { pushedAt = null } = {}) {
  const parent = parentRow || await admitParent(doc.project, { childId: eagleId });
  if (!parent) return null;

  // A copy a pending move leaves may admit comments, so its removal re-derives them even with no read change.
  let removedCopy = false;
  const onRemoved = () => { removedCopy = true; };

  // An unknown delete is tombstoned, so a create that arrives after it lands staff-only, not live. The
  // one exception is the echo of sync-out deleting the old Eagle period of an ENGAGE project move.
  if (doc.isDeleted === true && !await readTarget(eagleId, doc, parent.id, onRemoved)) {
    const mover = await commentPeriods.readForWriteEngageByDroppedEagleId(eagleId);
    if (mover) {
      logger.info('[Comment Period Controller] eagle delete of a period sync-out dropped in a project move, ignored',
        { eagleId, projectId: parent.id, rowId: mover.id });
      return { ignored: 'dropped-by-sync-out', existing: null };
    }
    logger.info('[Comment Period Controller] eagle delete for a period DEMI does not hold, tombstoned',
      { eagleId, projectId: parent.id });
  }

  const build = async (current) => {
    const read = readUnder(doc, parentRow || await parentNow(doc.project, eagleId, parent));
    return ownedElsewhere(current)
      ? eagleOwnedOnto(current, eagleId, doc, read)
      : mirrorItem(eagleId, doc, parent.id, read, current);
  };
  const written = await upsertWithRetry(commentPeriods, build, () => readTarget(eagleId, doc, parent.id, onRemoved), { pushedAt });
  // Nothing was written, so neither the close check nor the cascade has anything to answer for.
  if (written.status === 'conflict' || written.ignored) return written;
  const { saved, existing } = written;
  if (ownedElsewhere(existing)) {
    logger.info('[Comment Period Controller] eagle push kept to Eagle fields on a row it does not own',
      { eagleId, id: saved.id, projectId: saved.projectId, sourceSystem: existing.sourceSystem });
    if (saved.commentIdCount !== existing.commentIdCount && existing.sourceSystem === 'demi') {
      logger.info('[Comment Period Controller] echo raised commentIdCount',
        { id: saved.id, from: existing.commentIdCount ?? null, to: saved.commentIdCount });
    }
    if (!sameAccess(existing.read, saved.read)) {
      logger.info('[Comment Period Controller] echo changed the read of a period DEMI took over but has not sent',
        { id: saved.id, isDeleted: saved.isDeleted, read: saved.read });
    }
  }

  return finishWrite(commentPeriods, written, (first, { removed }) => closeAndCascade(first, existing,
    removed || removedCopy, () => closeUnderClosedParent(commentPeriods, build, first, { pushedAt })));
}

/** The close check `close()` for a period stored under a new parent, then the cascade onto its comments. */
async function closeAndCascade(first, existing, removedCopy, close) {
  const isNew = !existing || String(existing.projectId) !== first.projectId;
  const saved = isNew ? await close() : first;

  // Any read change, not only a delete: nothing re-reads the period at query time, so its
  // comments stay readable until re-derived here. `first` too: a comment may have opened under it.
  const changed = removedCopy || !existing || [first, saved].some(row => !sameAccess(existing.read, row.read));
  const cascadeError = changed ? await cascadeToComments(saved) : null;

  return { saved, existing, cascadeError };
}

/**
 * Re-derive one period's comments from its new ACL: the lower of each comment's own ACL and the
 * period's, so it narrows and restores but never widens a comment Eagle kept private.
 * @returns {Promise<string|null>} an error message the caller must 500 with, or null
 */
async function cascadeToComments(period) {
  const counts = { periodId: period.id, projectId: period.projectId };
  try {
    const cascade = await comments.setAclForPeriod(systemAccess(), period.id, period.read);
    if (cascade.failed > 0) {
      logger.error('[Comment Period Controller] comment ACL cascade partially failed',
        { ...counts, comments: cascade.succeeded, commentsFailed: cascade.failed });
      return 'Comment period mirrored, but its comments were not fully updated.';
    }
    logger.info('[Comment Period Controller] comment ACL cascade',
      { ...counts, comments: cascade.succeeded });
    return null;
  } catch (cascadeErr) {
    logger.error('[Comment Period Controller] comment ACL cascade failed',
      { ...counts, error: cascadeErr.message });
    return 'Comment period mirrored, but its comments were not updated.';
  }
}

exports.mirrorFromEagle = mirrorFromEagle;
exports.cascadeToComments = cascadeToComments;
exports.parentNow = parentNow;
exports.staffFields = staffFields;

exports.upsertFromEagle = async (req, res) => {
  try {
    const push = eaglePush(req);
    if (!push) return mismatchedPush(res);
    const { eagleId, doc, pushedAt } = push;

    const mirrored = await mirrorFromEagle(eagleId, doc, undefined, { pushedAt });
    if (!mirrored) {
      return res.status(404).json({
        error: 'Parent project or notification not found', code: refusalCode(doc.project)
      });
    }
    if (mirrored.status === 'conflict') {
      return pushConflict(res, { label: 'Comment Period Controller', eagleId });
    }
    const { saved, existing, cascadeError, ignored } = mirrored;
    if (ignored === 'dropped-by-sync-out') return res.json({ id: eagleId, action: 'ignored' });
    if (ignored) {
      return ignoreStalePush(req, res, {
        label: 'Comment Period Controller', action: 'commentPeriod.push',
        targetType: 'commentPeriod',
        current: existing, projectId: existing.projectId, pushedAt
      });
    }

    auditEvent(req, {
      action: saved.isDeleted ? 'commentPeriod.delete' : 'commentPeriod.push',
      targetType: 'commentPeriod',
      targetId: saved.id,
      projectId: saved.projectId,
      detail: {
        eagleId,
        isPublishedFrom: existing ? existing.isPublished : null,
        isPublishedTo: saved.isPublished
      }
    });

    // The row is already narrowed; what failed is the comments under it. eagle-api does not await
    // this push, so the 500 is for the log and the reconcile, not for a retry.
    if (cascadeError) return res.status(500).json({ error: cascadeError });

    return res.json({ id: saved.id, action: saved.isDeleted ? 'delete' : 'upsert' });
  } catch (err) {
    return mirrorError(res, err, 'comment period controller failed');
  }
};
