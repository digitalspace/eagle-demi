'use strict';

// Whether a document's parent row is in Eagle, or will be. The upload route's refusal and the document send both use it.

const settings = require('../config').syncOut;
const { isNativeProject, isMintedNative } = require('../merge/project');
const { DOCUMENT, NOTIFICATION, PROJECT } = require('./kinds');
const { refsFor } = require('./eagle');

const SENDERS = Object.freeze({
  [NOTIFICATION]: require('./eagle-notification'),
  [PROJECT]: require('./eagle-project')
});

/**
 * Where `parent`, the stored `kind` row of document `row`, stands: `eagleId` once Eagle holds it, else null. `native`
 * is true when DEMI created it, and `waiting()` (notification only) is `refsFor`'s.
 */
function parentInEagle({ kind, parent }, row, logFields) {
  if (kind === NOTIFICATION) {
    const { ref, waiting } = refsFor(DOCUMENT, row, logFields);
    return { eagleId: ref('notification', row.projectId, parent), native: parent.sourceSystem === 'demi', waiting };
  }
  const createPending = parent && isMintedNative(parent) && !Number.isInteger(parent.syncOut.eagle.sentVersion);
  return { eagleId: parent?.eagleId && !createPending ? String(parent.eagleId) : null, native: isNativeProject(parent) };
}

/** Whether Eagle holds the stored `kind` row `parent`, or sync-out will create it there. */
function reachesEagle({ kind, parent }) {
  const { eagleId, native } = parentInEagle({ kind, parent }, { projectId: parent?.id }, {});
  if (eagleId) return true;
  // Sync-out never sends a row again once Eagle stored it under another id (refuseStray).
  return native && parent.syncOut?.eagle?.strayEagleId === undefined &&
    settings.eagle.nativeEnabled && SENDERS[kind].enabled();
}

module.exports = { parentInEagle, reachesEagle };
