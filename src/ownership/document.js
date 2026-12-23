'use strict';

// Document fields DEMI owns, and the hold rules over them. Kept out of domain/ so repositories may import it (test/domain/layering.test.js).

const { levelOfRead, capRead, readForLevel, noLadderToken } = require('../helpers/access-sql');
const { unplacedRead } = require('../helpers/eagle-acl');
const { SYNC_OUT_FIELDS } = require('./sync-out');

/** Extraction state, which belongs to DEMI and has no upstream counterpart. */
const EXTRACTION_FIELDS = [
  'contentExtracted', 'contentExtractedAt', 'contentPageCount', 'contentExtractionError',
  // Page provenance: a re-seed replaces the row, and a dropped flag renders "Passage N" over paged chunks.
  'pageNumbered', 'pageCount',
  // Dropping the failure count lets a document that keeps failing re-enter the GPU queue on every push.
  'extraction', 'extractionMethod', 'chunkIngestFailures', 'chunkIngestFailedAt',
  // The catch-up run's 7-day wait; dropped, the next run of src/scripts/extraction-backlog.js sends the row again.
  'extractionQueuedAt'
];

/**
 * What a rebuild must carry forward. `pdfTitle` is the PDF's only original title; `levelHeldAt` marks a
 * takedown no push may republish. The hold fields stay out of the vis catalog, so no PUT sets them.
 */
const DEMI_OWNED_FIELDS = [
  ...EXTRACTION_FIELDS, 'pdfTitle', 'levelHeldAt', 'levelHeldReason', 'levelThreeReleasedAt', ...SYNC_OUT_FIELDS
];

const OWNERS = Object.freeze({ demi: DEMI_OWNED_FIELDS });

/** A row DEMI owns: sync-out sends it to Eagle, and Eagle's echo writes only its raw copy. */
const ownedOutsideEagle = row => Boolean(row) && row.sourceSystem === 'demi';

/** The reasons eagle-admin's unpublish (`document.service.ts`) and comment reject (`comment.service.ts`) send. */
const EAGLE_ADMIN_HOLD_REASONS = Object.freeze(['Unpublished in eagle-admin', 'Comment attachment rejected']);

/**
 * `levelHeldAt` after a DEMI level move: a stamp on a narrow, `null` once a widen reaches level 4 or
 * Eagle's level (null = unknown), else `undefined` (keep). While held, an Eagle push may only lower.
 */
function levelHoldAfter(row, to, eagleLevel) {
  const from = levelOfRead(row && row.read);
  if (to < from) return new Date().toISOString();
  if (!row || !row.levelHeldAt || to === from) return undefined;
  return to === 4 || (eagleLevel !== null && to >= eagleLevel) ? null : undefined;
}

/**
 * `levelHeldReason` beside the hold `levelHoldAfter` gave; `undefined` keeps the stored one. An
 * eagle-admin reason never replaces another reason on a row already held.
 */
function levelHeldReasonAfter(stored, levelHeldAt, reason) {
  if (levelHeldAt === null) return null;
  const given = typeof reason === 'string' ? reason.trim() : '';
  const held = Boolean(stored && stored.levelHeldAt);
  const fromEagleAdmin = EAGLE_ADMIN_HOLD_REASONS.includes(given);
  if (levelHeldAt === undefined) return held && given && !fromEagleAdmin ? given : undefined;
  if (held && fromEagleAdmin && given !== stored.levelHeldReason) return stored.levelHeldReason || null;
  return given || null;
}

/** The hold fields a level write sets. Clearing the hold drops its reason; it and a take-over drop the level-3 marker. */
function holdFieldsAfter(levelHeldAt, levelHeldReason, takeOver) {
  const fields = takeOver ? { sourceSystem: 'demi', levelThreeReleasedAt: null } : {};
  if (levelHeldAt === null) return { ...fields, levelHeldAt: null, levelHeldReason: null, levelThreeReleasedAt: null };
  if (levelHeldAt !== undefined) return { ...fields, levelHeldAt, levelHeldReason: levelHeldReason ?? null };
  return levelHeldReason === undefined ? fields : { ...fields, levelHeldReason };
}

/**
 * An Eagle push's document row, capped at the stored level while DEMI holds it. Lower wins, except on
 * a row released back to Eagle at level 3, which Eagle cannot hold: it keeps level 3 under its project.
 */
function holdLevel(row, stored, projectRead) {
  if (!row || !row.levelHeldAt || !stored) return row;
  const storedOwn = Array.isArray(stored.ownRead) && stored.ownRead.length > 0 ? stored.ownRead : null;
  const own = storedOwn || stored.read;
  // Eagle's unpublish keeps old project roles, a read with no level; under a hold it counts as Eagle's
  // level 2. Only over a stored ladder level, so a row already narrowed off the ladder stays there.
  if (storedOwn && !noLadderToken(storedOwn) && unplacedRead(row.ownRead)) {
    row.ownRead = readForLevel(2);
    row.read = projectRead ? capRead(row.ownRead, projectRead) : readForLevel(2);
  }
  if (row.levelThreeReleasedAt && levelOfRead(own) === 3 && levelOfRead(row.ownRead) === 2) {
    row.ownRead = [...own];
    row.read = projectRead ? capRead(own, projectRead) : [...own];
  } else {
    row.read = capRead(row.read, stored.read);
    // Every project cascade re-derives `read` from `ownRead`, so an uncapped one republishes the row.
    if (storedOwn) row.ownRead = capRead(row.ownRead, storedOwn);
  }
  row.isPublished = row.read.includes('public');
  return row;
}

module.exports = {
  EXTRACTION_FIELDS, DEMI_OWNED_FIELDS, OWNERS, ownedOutsideEagle,
  EAGLE_ADMIN_HOLD_REASONS, levelHoldAfter, levelHeldReasonAfter, holdFieldsAfter, holdLevel
};
