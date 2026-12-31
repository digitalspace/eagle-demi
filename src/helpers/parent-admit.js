'use strict';

/**
 * Eagle's `project` ref may name a `ProjectNotification`, not a project; a ref in neither is dropped.
 * On a push only a project parent caps its child's `read[]`; on intake (`parentOf`) either one does.
 */

const projects = require('../repositories/projects');
const notifications = require('../repositories/notifications');
const { canRead, systemAccess, levelOfRead, isDemiSeal } = require('./access-sql');
const { eagleBaseAcl } = require('../seed/transform');
const { logger } = require('../utils/logger');
// Dependency-free reference parser shared with every mirror, so a populated `{_id}` and a bare
// ObjectId resolve here exactly as they do there.
const { refId } = require('../seed/transform');

/**
 * A notification wins over a project row: a Track project's `epic_guid` can hold a notification id,
 * so a lookup by eagle id may answer with a project for a ref that names a notification.
 * @param {{id: string, read: string[]}|null} project       project row matched by eagle id
 * @param {{id: string, read: string[]}|null} notification  notification row of that same id
 * @returns {{id: string, read: string[], kind: 'project'|'notification'}|null}
 */
function pickParent(project, notification) {
  if (notification) {
    return { id: String(notification.id), read: notification.read, kind: 'notification' };
  }
  if (project) return { id: String(project.id), read: project.read, kind: 'project' };
  return null;
}

/**
 * The DEMI-id parent `access` may see, `pickParent`'s order. Notifications have no project axis, so
 * a scoped caller's scope must name the notification id itself.
 * @returns {Promise<{id: string, read: string[], kind: 'project'|'notification', region: string}|null>}
 */
async function parentOf(access, id) {
  const [project, notificationRow] = await Promise.all([
    projects.getById(access, id),
    notifications.getById(access, id)
  ]);
  const notification = notificationRow && canRead(notificationRow, access, 'id') ? notificationRow : null;
  const parent = pickParent(project, notification);
  return parent && { ...parent, region: (notification || project).region || '' };
}

/** Reason logged for a ref that is not an Eagle ObjectId; the raw value is never logged. */
const MALFORMED_REF = 'malformed-ref';
/** Reason logged when Eagle sent no parent at all (null, undefined, ''). */
const NO_REF = 'no-ref';

/** Why a ref that `eagleRef` rejected was rejected. */
function badRefReason(ref) {
  return refId(ref) ? MALFORMED_REF : NO_REF;
}

/**
 * How long `classify` waits to learn why before it answers `unknown`: eagle-api aborts a push at 10 s.
 */
const CLASSIFY_TIMEOUT_MS = 2000;

const TIMED_OUT = Symbol('timed out');

/** The ref's Eagle id if it is a 24-hex ObjectId, else null: nothing else reaches a read or log. */
function eagleRef(ref) {
  const id = refId(ref);
  return id && projects.EAGLE_OBJECT_ID.test(id) ? id : null;
}

/** 404 `code` for a well-formed ref DEMI holds no admissible parent for; a later push may land it. */
const PARENT_NOT_FOUND = 'PARENT_NOT_FOUND';
/** 404 `code` for a ref that is absent or not an Eagle ObjectId; no parent push can fix it. */
const PARENT_REF_INVALID = 'PARENT_REF_INVALID';

/** The 404 body `code` for a child refused on `ref`. */
function refusalCode(ref) {
  return eagleRef(ref) ? PARENT_NOT_FOUND : PARENT_REF_INVALID;
}

/**
 * A level-0 row an Eagle push sealed (no `sealedAt`) is judged at its Eagle read minus compliance,
 * the read its next push lands. Any other row is judged as stored.
 */
function asPushed(row) {
  if (!row || levelOfRead(row.read) !== 0 || isDemiSeal(row)) return row;
  const eagle = row.sources && row.sources.eagle;
  return { ...row, read: eagleBaseAcl(eagle && eagle.read) };
}

/** The row, at `asPushed`'s read, when the system caller reads it; else null. */
function admissible(row, partitionField) {
  const judged = asPushed(row);
  return judged && canRead(judged, systemAccess(), partitionField) ? judged : null;
}

/**
 * `eagle-sealed` heals when the parent is pushed again; `visible` means the row landed after the
 * admission read.
 * @returns {'missing'|'hidden'|'eagle-sealed'|'visible'}
 */
function missReason(row, scopeField) {
  if (!row) return 'missing';
  if (canRead(row, systemAccess(), scopeField)) return 'visible';
  return asPushed(row) === row ? 'hidden' : 'eagle-sealed';
}

/**
 * The refusal line. The 404 `code` does not tell "missing" from "hidden"; only this does.
 * `childId` is the refused child's Eagle id, so the lines can feed a targeted repush.
 *
 * @param {{eagleId?: string, childId: string|null}} ids  eagleId is absent for a malformed or missing ref
 * @param {Object<string, string>} reasons  one reason per container, keyed by container role
 */
function warnNotAdmitted(ids, reasons) {
  logger.warn('[parent-admit] parent not admitted', { ...ids, ...reasons });
}

/**
 * Name why a refused parent did not admit, from its unfiltered row. Awaited before the 404, since
 * Functions may drop work after the response; a failed or timed-out read is logged and answers `unknown`.
 */
async function classify(readRow, { eagleId, container, partitionField }) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, CLASSIFY_TIMEOUT_MS, TIMED_OUT);
  });
  try {
    const row = await Promise.race([readRow(), timeout]);
    if (row !== TIMED_OUT) return missReason(row, partitionField);
    logger.warn('[parent-admit] could not classify parent',
      { eagleId, container, error: `timed out after ${CLASSIFY_TIMEOUT_MS} ms` });
  } catch (err) {
    logger.error('[parent-admit] could not classify parent',
      { eagleId, container, error: err.message, stack: err.stack });
  } finally {
    clearTimeout(timer);
  }
  return 'unknown';
}

/**
 * A parent an Eagle push sealed is admitted at its Eagle read minus compliance, and logged.
 * @param {string|object|null} ref  Eagle's `doc.project`, populated or bare
 * @param {{childId?: string}} [child]  the pushed child's Eagle id, for the log
 * @returns {Promise<{id: string, read: string[], kind: 'project'|'notification'}|null>} null when DEMI holds no such parent
 */
async function admitParent(ref, { childId } = {}) {
  const child = { childId: eagleRef(childId) };
  const eagleId = eagleRef(ref);
  if (!eagleId) {
    const reason = badRefReason(ref);
    warnNotAdmitted(child, { project: reason, notification: reason });
    return null;
  }

  // Both reads always: the notification decides, so a project hit may not end the lookup early.
  // Unfiltered, else a hidden Track row leaves its `eagle-<id>` twin as the only row to pick.
  const [storedProject, notificationById] = await Promise.all([
    projects.readByEagleId(eagleId),
    notifications.readForWrite(eagleId)
  ]);
  const project = admissible(storedProject, projects.PARTITION_FIELD);
  const readableAsStored = project !== null && project === storedProject;
  // A DEMI-created notification is stored under its own id, so only its `eagleId` matches the ref.
  const notificationRow = notificationById || readableAsStored
    ? notificationById
    : await notifications.readForWriteByEagleId(eagleId);
  const notification = admissible(notificationRow, notifications.SCOPE_FIELD);

  let parent = pickParent(project, notification);
  if (!parent && storedProject) {
    // A refusal here would also refuse an unpublish or delete, leaving the copy under the twin public.
    parent = pickParent(await projects.getByEagleId(systemAccess(), eagleId), null);
    if (parent) {
      logger.warn('[parent-admit] hidden project passed its children to its twin',
        { eagleId, ...child, hiddenProjectId: String(storedProject.id), projectId: parent.id });
    }
  } else if (notification && notification !== notificationRow) {
    logger.warn('[parent-admit] notification stored sealed by an Eagle push, admitted at its Eagle read',
      { eagleId, ...child, notificationId: parent.id });
  } else if (parent && !notification && !readableAsStored) {
    logger.warn('[parent-admit] project stored sealed by an Eagle push, admitted at its Eagle read',
      { eagleId, ...child, projectId: parent.id });
  }
  if (!parent) {
    warnNotAdmitted({ eagleId, ...child }, {
      project: missReason(storedProject, projects.PARTITION_FIELD),
      notification: missReason(notificationRow, notifications.SCOPE_FIELD)
    });
  }
  if (parent && parent.kind === 'project' && notificationRow) {
    logger.warn('[parent-admit] hidden notification passed its children to a same-id project',
      { eagleId, ...child, projectId: parent.id });
  }
  return parent;
}

module.exports = {
  admitParent, pickParent, parentOf, eagleRef, badRefReason, classify, warnNotAdmitted, refusalCode,
  MALFORMED_REF, NO_REF, CLASSIFY_TIMEOUT_MS
};
