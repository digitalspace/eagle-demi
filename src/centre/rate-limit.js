'use strict';

/**
 * Per-`sub` fixed windows for the centre routes. Each is per Function instance, so these are a ceiling
 * on one caller's loop rather than a quota; a gateway policy keyed on the token `sub` is still open.
 */

const WINDOW_MS = 60 * 1000;
const WINDOW_SECONDS = String(WINDOW_MS / 1000);

// The user list fans out to Keycloak once per subgroup. Search-as-you-type waits for 3 letters and a
// 300 ms pause, so a person stays well under this.
const LIST_LIMIT = 30;

// Shared by grant, revoke and enable/disable, so a loop cannot spread itself across the three. One
// admin action is one call, and a person working down a list manages a handful a minute.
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
  // Test seam: the instances are process-wide, so a suite starts each case from an empty window.
  over.reset = () => windows.clear();
  return over;
}

// One instance each: a per-controller instance would let a loop alternate between the controllers.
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
