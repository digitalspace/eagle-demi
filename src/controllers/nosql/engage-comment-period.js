'use strict';

/**
 * ENGAGE ingest for comment periods. ENGAGE owns the rows it pushes (`sourceSystem: 'engage'`);
 * the Eagle mirror writes only Eagle's own fields onto them, and sync-out writes them on to Eagle.
 */

const commentPeriods = require('../../repositories/comment-periods');
const { constrainToProject, DELETED_CEILING } = require('../../repositories/documents');
const { admitParent, refusalCode, eagleRef } = require('../../helpers/parent-admit');
const { eagleReadUnder } = require('../../seed/transform');
const { DUPLICATE_ID } = require('../../helpers/duplicate-id');
const { metUrlKey } = require('../../helpers/met-url');
const { serverError } = require('../../helpers/response');
const syncOut = require('../../sync-out');
const { COMMENT_PERIOD, nextSyncVersion } = require('../../sync-out/kinds');
const { logger } = require('../../utils/logger');
const { auditEvent } = require('../../utils/audit');
const { upsertWithRetry, closeUnderClosedParent } = require('../../domain/eagle-push');
const { cascadeToComments, parentNow } = require('./comment-period');
const { levelOfRead, systemAccess } = require('../../helpers/access-sql');

const LABEL = '[ENGAGE Comment Period Controller]';
const PUSHED_AT_FIELD = 'engagePushedAt';

// The read eagle-api stores on a published and an unpublished period, so the ACL cascade derives
// an ENGAGE row from `sources.engage.read` exactly as it derives an Eagle row from `sources.eagle.read`.
const PUBLISHED_READ = Object.freeze(['public', 'staff', 'sysadmin']);
const UNPUBLISHED_READ = Object.freeze(['staff', 'sysadmin']);

const TRACKING_ID_CLAIMED = 'TRACKING_ID_CLAIMED';

const engageRowId = (engagementId) => `engage-${engagementId}`;

// ENGAGE formats its dates as UTC wall time with no zone, 'YYYY-MM-DD HH:MM:SS'.
const ZONELESS = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
// ISO 8601: a date, or a date and time with an optional zone. Date.parse alone admits free text.
const ISO_8601 = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** ISO UTC with a `Z`, null for no date, undefined for anything else. A time with no zone is UTC. */
function utcIso(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  let iso;
  if (ZONELESS.test(text)) {
    iso = `${text.replace(' ', 'T')}Z`;
  } else {
    const match = ISO_8601.exec(text);
    if (!match) return undefined;
    iso = text.includes('T') && !match[1] ? `${text}Z` : text;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** `{ engagementId, engagement, pushedAt, trackingId, start, end }`, or `{ refusal: [code, message] }`. */
function engagePush(req) {
  const engagementId = String(req.params.engagementId);
  const body = req.body || {};
  const engagement = body.engagement;
  if (!engagement || typeof engagement !== 'object' || String(engagement.id ?? '') !== engagementId) {
    return { refusal: ['ENGAGEMENT_ID_MISMATCH', 'body.engagement.id must match the :engagementId in the path'] };
  }
  const pushedAt = typeof body.pushedAt === 'string' ? Date.parse(body.pushedAt) : NaN;
  if (!Number.isFinite(pushedAt)) {
    return { refusal: ['PUSHED_AT_INVALID', 'body.pushedAt must be an ISO 8601 time'] };
  }
  const trackingId = engagement.trackingId == null || engagement.trackingId === ''
    ? null
    : String(engagement.trackingId);
  // The tracking id becomes a row id and an Eagle URL segment, so it must be an Eagle ObjectId.
  if (trackingId && !eagleRef(trackingId)) {
    return { refusal: ['TRACKING_ID_INVALID', 'body.engagement.trackingId must be an Eagle comment period id'] };
  }
  const start = utcIso(engagement.start);
  const end = utcIso(engagement.end);
  if (start === undefined || end === undefined) {
    return { refusal: ['PUSHED_DATES_INVALID', 'body.engagement.start and end must be ISO 8601 or YYYY-MM-DD HH:MM:SS (UTC)'] };
  }
  // Without a URL the Eagle copy cannot be matched to this row, so only a draft or a delete may lack one.
  if (engagement.isPublished === true && engagement.isDeleted !== true && !engagement.metURL) {
    return { refusal: ['METURL_REQUIRED', 'body.engagement.metURL is required on a published engagement'] };
  }
  return { engagementId, engagement, pushedAt, trackingId, start, end };
}

/** A missing date parses to NaN and fails both comparisons, so an undated side never overlaps. */
function datesOverlap({ start, end }, row) {
  return Date.parse(start) <= Date.parse(row.dateCompleted) && Date.parse(end) >= Date.parse(row.dateStarted);
}

/**
 * The one unclaimed Eagle period of this project on a published engagement's URL path, hosts aside.
 * Never for a draft or delete, or with a tracking id: the id lookup already found any row it names.
 */
async function readByMetUrl(push, projectId) {
  const { engagementId, engagement, trackingId } = push;
  const key = metUrlKey(engagement.metURL);
  if (!key || trackingId || engagement.isPublished !== true || engagement.isDeleted === true) return null;
  const rows = (await commentPeriods.listEveryByProject(projectId, systemAccess())).filter(row =>
    row.sourceSystem === 'eagle' && !row.engagementId && row.isDeleted !== true
    && row.read?.includes('public')
    && metUrlKey(row.metURL) === key
    && datesOverlap(push, row));
  if (rows.length > 1) {
    logger.warn(`${LABEL} URL ambiguous, several Eagle periods share this engagement path, none joined`,
      { engagementId, projectId, path: key, ids: rows.map(row => row.id) });
  }
  return rows.length === 1 ? rows[0] : null;
}

/**
 * The row this engagement writes to: already tied to it (in any partition, so a project move finds
 * it), else the Eagle period it names, else its own, else the period on its URL path.
 */
async function readTarget(push, projectId) {
  const { engagementId, trackingId } = push;
  return await commentPeriods.readForWriteByEngagementId(engagementId, projectId)
    || (trackingId && await commentPeriods.readForWrite(trackingId, projectId))
    || await commentPeriods.readForWrite(engageRowId(engagementId), projectId)
    || await readByMetUrl(push, projectId);
}

/** Logged after the write, as a 412 retry reads the target again. Only the URL join reaches this row shape. */
function logUrlJoin({ engagementId, engagement, trackingId }, existing, saved) {
  if (trackingId || !existing || existing.sourceSystem !== 'eagle' || existing.engagementId) return;
  logger.info(`${LABEL} engage push joined an Eagle period by URL path`,
    { id: saved.id, engagementId, path: metUrlKey(engagement.metURL) });
}

/** The ENGAGE-owned fields written over `current`; everything Eagle owns rides through untouched. */
function engageItem({ engagementId, engagement, trackingId, start, end }, parent, current) {
  if (current && current.engagementId && String(current.engagementId) !== engagementId) {
    throw Object.assign(new Error('tracking id already tied to another engagement'),
      { refusal: TRACKING_ID_CLAIMED, claimedBy: String(current.engagementId), id: current.id });
  }
  const own = engagement.isPublished === true ? PUBLISHED_READ : UNPUBLISHED_READ;
  const capped = eagleReadUnder(own, parent.read);
  const isDeleted = engagement.isDeleted === true;
  const read = isDeleted ? constrainToProject(capped, DELETED_CEILING) : capped;
  const projectId = String(parent.id);
  const moved = Boolean(current) && String(current.projectId) !== projectId;

  return {
    ...current,
    id: current ? current.id : engageRowId(engagementId),
    projectId,
    // Names the partition a move leaves behind, so a failed delete there reads as a move, not a duplicate.
    ...(moved ? { movedFromProjectId: String(current.projectId) } : {}),
    // Every write raises it, even one that changes nothing sync-out sends: sync-out sends what it has not sent.
    syncVersion: nextSyncVersion(current),
    dateAdded: (current && current.dateAdded) || new Date().toISOString(),
    sourceSystem: 'engage',
    engagementId,
    eagleProjectId: String(engagement.projectId),
    eagleId: (current && current.eagleId) || trackingId,
    isMet: true,
    metURL: engagement.metURL || '',
    metURLAdmin: engagement.metURLAdmin || '',
    // The field eagle-public and the Eagle mirror render the banner from.
    metBannerImageUrl: engagement.bannerUrl || '',
    informationLabel: engagement.name || '',
    instructions: engagement.description || '',
    dateStarted: start,
    dateCompleted: end,
    isDeleted,
    isPublished: read.includes('public'),
    read,
    sources: { ...(current && current.sources), engage: { ...engagement, read: [...own] } }
  };
}

/**
 * Remove the copy a project move leaves in its old partition, this push's or one an earlier push failed to remove.
 * A failure is logged, not thrown: `movedFromProjectId` stays on the row, so the next push tries again.
 */
async function removeOldCopies(engagementId, existing, saved) {
  const partitions = new Set([saved.movedFromProjectId, existing.movedFromProjectId].filter(Boolean));
  // A move back writes the row where the older marker points.
  partitions.delete(saved.projectId);
  for (const from of partitions) {
    const fields = { id: saved.id, engagementId, from, to: saved.projectId };
    try {
      const removed = await commentPeriods.deleteById(saved.id, from);
      if (removed) logger.info(`${LABEL} old partition copy removed after a project move`, fields);
    } catch (err) {
      logger.error(`${LABEL} old partition copy not removed after a project move`, { ...fields, error: err.message, stack: err.stack });
    }
  }
}

/**
 * Check a row that is new in its project, then queue it, so sync-out normally reads the row as the check left it.
 * A check that throws queues the row too: the write has landed, and nothing says ENGAGE pushes again.
 */
async function checkAndQueue(build, first, { isNew, ...options }) {
  let saved = first;
  let queued;
  try {
    if (isNew) saved = await closeUnderClosedParent(commentPeriods, build, first, options);
  } finally {
    queued = await syncOut.enqueueQuietly(saved, { kind: COMMENT_PERIOD });
  }
  return { saved, queued };
}

function refuseStale(req, res, { engagementId, pushedAt, current }) {
  const { engagePushedAt } = current;
  logger.info(`${LABEL} engage push refused, a newer push already landed`,
    { id: current.id, engagementId, pushedAt, engagePushedAt });
  auditEvent(req, {
    action: 'commentPeriod.push',
    outcome: 'ignored',
    targetType: 'commentPeriod',
    targetId: current.id,
    projectId: current.projectId,
    detail: { ignored: 'stale', sourceSystem: 'engage', engagementId, pushedAt, engagePushedAt }
  });
  return res.status(409).json({
    error: 'A newer push for this engagement has already been written.',
    code: 'STALE_PUSH', id: current.id, engagePushedAt
  });
}

/** `PUT /engage/engagements/:engagementId`. */
async function upsertFromEngage(req, res) {
  try {
    const push = engagePush(req);
    if (push.refusal) {
      const [code, error] = push.refusal;
      return res.status(400).json({ error, code });
    }
    const { engagementId, engagement, pushedAt } = push;

    const parent = await admitParent(engagement.projectId, { childId: push.trackingId });
    if (!parent) {
      return res.status(404).json({
        error: 'Parent project or notification not found', code: refusalCode(engagement.projectId)
      });
    }
    // Engagements under a notification still go to Eagle from ENGAGE directly.
    if (parent.kind === 'notification') {
      return res.status(422).json({
        error: 'Engagements under a project notification are not taken yet.', code: 'PARENT_KIND_UNSUPPORTED'
      });
    }

    const build = async (current) =>
      engageItem(push, await parentNow(engagement.projectId, push.trackingId, parent), current);
    const options = { pushedAt, pushedAtField: PUSHED_AT_FIELD };
    let written;
    try {
      written = await upsertWithRetry(commentPeriods, build, () => readTarget(push, parent.id), options);
    } catch (err) {
      if (err.refusal !== TRACKING_ID_CLAIMED) throw err;
      logger.warn(`${LABEL} tracking id already tied to another engagement`,
        { engagementId, trackingId: push.trackingId, claimedBy: err.claimedBy, id: err.id });
      return res.status(422).json({
        error: 'body.engagement.trackingId names a period another engagement owns.',
        code: TRACKING_ID_CLAIMED
      });
    }

    if (written.status === 'conflict') {
      logger.warn(`${LABEL} engage push lost its etag race, asking for a retry`,
        { engagementId, projectId: parent.id });
      return res.status(503).json({ error: 'The record is being written by another request. Push it again.' });
    }
    if (written.ignored) return refuseStale(req, res, { engagementId, pushedAt, current: written.existing });

    const { saved: first, existing } = written;
    logUrlJoin(push, existing, first);
    // Before the check, which can throw: the old copy would stay public under the old project.
    if (existing && first.movedFromProjectId) await removeOldCopies(engagementId, existing, first);
    const isNew = !existing || String(existing.projectId) !== first.projectId;
    const { saved, queued } = await checkAndQueue(build, first, { isNew, ...options });
    // Comments carry their own `read[]`, so a period that changed level re-derives them, as the mirror does.
    const moved = existing && [first, saved].some(row => levelOfRead(existing.read) !== levelOfRead(row.read));
    const cascadeError = moved ? await cascadeToComments(saved) : null;

    auditEvent(req, {
      action: saved.isDeleted ? 'commentPeriod.delete' : 'commentPeriod.push',
      targetType: 'commentPeriod',
      targetId: saved.id,
      projectId: saved.projectId,
      detail: {
        sourceSystem: 'engage',
        engagementId,
        eagleId: saved.eagleId || null,
        adopted: Boolean(existing && existing.sourceSystem !== 'engage'),
        isPublishedFrom: existing ? existing.isPublished : null,
        isPublishedTo: saved.isPublished
      }
    });
    logger.info(`${LABEL} engage push written`,
      { id: saved.id, engagementId, projectId: saved.projectId, created: !existing, isDeleted: saved.isDeleted });

    // The row is written and queued; only the comments under it lag behind its level.
    if (cascadeError) return res.status(500).json({ error: cascadeError, id: saved.id, queued });
    return res.status(existing ? 200 : 201).json({
      id: saved.id,
      engagementId,
      eagleId: saved.eagleId || null,
      engagePushedAt: saved.engagePushedAt,
      queued
    });
  } catch (err) {
    // 500, not the mirror's 409: ENGAGE reads a 409 as "already current" and stops.
    if (err && err.code === DUPLICATE_ID) {
      return res.status(500).json({ error: 'This engagement is stored more than once. Nothing was written.', code: DUPLICATE_ID });
    }
    return serverError(res, err, 'engage comment period controller failed');
  }
}

module.exports = { upsertFromEngage };
