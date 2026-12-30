'use strict';

// Rows DEMI owns whose Eagle copy shows the other level: a public row Eagle does not list, a closed one
// it still lists. Report only: neither list counts in `drift=`, which mails the prod alert when over 0.

const { isLive } = require('../repositories/updates');
const { ANONYMOUS_LEVEL } = require('../vis/level');

const isPublic = row => row.isDeleted !== true && Array.isArray(row.read) && row.read.includes('public');

/** A scheduled Update is stored public; Eagle, like DEMI, lists it only from its `publishDate`. */
const isPublicUpdate = row => isPublic(row) && isLive(row, { level: ANONYMOUS_LEVEL });

/** The id Eagle knows a row by: its copy's for a row DEMI made, else the row's own. */
const eagleIdOf = row => String(row.eagleId || row.id);

/** The opposite of `EAGLE_SYNC_PENDING` (repositories/_sql.js): an unsent change is expected to differ. */
function isSent({ syncVersion, syncOut }) {
  const sent = syncOut?.eagle?.sentVersion;
  return Number.isInteger(sent) && !(syncVersion > sent);
}

/**
 * The DEMI ids of both lists for one kind.
 *
 * @param {Set}      eagleIds  ids Eagle lists publicly
 * @param {function} shown     row -> would DEMI show it to the public
 */
function demiCopies(rows, eagleIds, shown = isPublic) {
  const sent = rows.filter(row => row.sourceSystem === 'demi' && row.eagleId && isSent(row));
  const inEagle = row => eagleIds.has(String(row.eagleId));
  const idsWhere = test => sent.filter(test).map(row => String(row.id));
  return {
    copyNotPublic: idsWhere(row => shown(row) && !inEagle(row)),
    copyStillPublic: idsWhere(row => !shown(row) && inEagle(row))
  };
}

/** `[text, ids]` for each non-empty list of one summary section. */
function copyLines({ copyNotPublic = [], copyStillPublic = [] }) {
  return [
    ['copyNotPublic (public in DEMI and sent, but the copy is deleted or not public in Eagle; not counted as drift)',
      copyNotPublic],
    ['copyStillPublic (not public in DEMI and sent, but the copy is still public in Eagle; not counted as drift)',
      copyStillPublic]
  ].filter(([, ids]) => ids.length);
}

module.exports = { demiCopies, copyLines, eagleIdOf, isPublicUpdate };
