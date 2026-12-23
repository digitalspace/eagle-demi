'use strict';

/**
 * Per-`sub` fixed windows for the centre routes.
 *
 * Each window is per Function instance, so every added instance raises the real limit; these are a
 * ceiling on one caller's loop, not a quota. A gateway policy keyed on the token `sub` is the other
 * half of this and is not in place yet.
 */

const WINDOW_MS = 60 * 1000;
const WINDOW_SECONDS = String(WINDOW_MS / 1000);

// The user list fans out to Keycloak once per subgroup. Search-as-you-type waits for 3 letters and a
// 300 ms pause, so a person stays well under this.
const LIST_LIMIT = 30;

// Grant, revoke and enable/disable share one window per caller, so a loop cannot spread itself
// across the three. Each is one Keycloak write against a realm shared with every other EPIC app.
// One admin action is one call: an admin working down a prepared list of new starters manages a
// handful a minute, so this leaves several times the headroom a person needs while putting a
// ceiling on an automated loop well inside what a human reading the trail can follow.
const WRITE_LIMIT = 20;

// Above this many tracked callers, expired windows are swept before a new one is added.
const MAX_TRACKED = 1000;

/**
 * A fixed window of `limit` calls per `sub`. The returned function reports whether this call is over
 * the limit, and counts it either way.
 *
 * @param {number} limit     calls allowed in a window
 * @param {number} [windowMs] window length
 * @returns {(sub: string, now?: number) => boolean} true when the caller is over the limit
 */
function fixedWindow(limit, windowMs = WINDOW_MS) {
  const windows = new Map();
  const over = (sub, now = Date.now()) => {
    if (windows.size > MAX_TRACKED) {
      for (const [key, window] of windows) if (now - window.start >= windowMs) windows.delete(key);
    }
    const window = windows.get(sub);
    if (!window || now - window.start >= windowMs) {
      windows.set(sub, { start: now, count: 1 });
      return false;
    }
    window.count += 1;
    return window.count > limit;
  };
  // Test seam. These instances are process-wide, so a suite that drives many actions as one caller
  // starts each case from an empty window rather than inheriting the previous one's count.
  over.reset = () => windows.clear();
  return over;
}

// One instance each, shared by every route that uses them: a per-controller instance would give the
// writes a separate window per controller and let a loop alternate between them.
const overListLimit = fixedWindow(LIST_LIMIT);
const overWriteLimit = fixedWindow(WRITE_LIMIT);

module.exports = {
  fixedWindow,
  overListLimit,
  overWriteLimit,
  WINDOW_MS,
  WINDOW_SECONDS,
  LIST_LIMIT,
  WRITE_LIMIT
};
