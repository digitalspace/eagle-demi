'use strict';

// What a re-seed puts back on a rebuilt project from its stored row: the upsert replaces the item, and
// neither feed sends the other legislation years, the Track phases and works, or DEMI's own fields.

const {
  mergeTrackProject, mergeEagleOnlyProject, carryEagleOnlyFields, carryDemiOnlyFields, carryDelete, hasValue
} = require('../merge/project');
const {
  EAGLE_REFERENCE_FIELDS, EAGLE_TOP_LEVEL_FIELDS, LEGISLATION_INDEX_FIELDS, LEGISLATION_KEY, CAC_FIELDS
} = require('../ownership/project');
const { isRegistryYear } = require('../domain/project-legislation');
const { logger } = require('../utils/logger');

const PROPONENT_PAIR = ['proponentId', 'proponentName'];

const blockKeysOf = (record) => Object.keys(record).filter(key => LEGISLATION_KEY.test(key));

/** The feed's flat record as a `legislation_<year>` block; `stored` fills only what the feed never sends. */
function currentBlock(eagle, stored) {
  const block = Object.fromEntries(Object.entries(eagle)
    .filter(([field]) => !EAGLE_TOP_LEVEL_FIELDS.includes(field) && !LEGISLATION_KEY.test(field)));
  const gaps = hasValue(block.applicableRegulation) ? [] : ['applicableRegulation'];
  // The pair moves whole: one organization's id must never sit beside another's name.
  if (!['proponent', ...PROPONENT_PAIR].some(field => hasValue(block[field]))) gaps.push(...PROPONENT_PAIR);
  for (const field of gaps) {
    if (hasValue(stored[field])) block[field] = stored[field];
  }
  // The feed sends the whole organization; the catalog publishes this key as a bare id, as a push stores it.
  block.proponent = block.proponentId ?? null;
  return block;
}

/**
 * The feed's Eagle record with the stored copy's other years beside it, in the shape a push sends.
 * Null when nothing carries; blocks lost for a gap in the feed are logged and counted in `blocksSkipped`.
 */
function eagleWithStoredBlocks(project, existing, counts) {
  const eagle = project.sources.eagle;
  const stored = existing.sources && existing.sources.eagle;
  const eagleId = eagle ? eagle._id : project.eagleId;
  if (!stored || !hasValue(stored._id) || String(eagleId) !== String(stored._id)) return null;
  const blockKeys = blockKeysOf(stored);
  if (!blockKeys.length && !LEGISLATION_INDEX_FIELDS.some(field => hasValue(stored[field]))) return null;

  const year = Number(eagle && eagle.legislationYear);
  if (!isRegistryYear(year)) {
    counts.blocksSkipped++;
    logger.warn(`[seed] stored legislation blocks not carried: the Eagle feed ${
      eagle ? 'names no known legislation year' : 'has no record of the project'}`, { projectId: project.id });
    return null;
  }

  counts.blocksCarried++;
  const key = `legislation_${year}`;
  const listed = Array.isArray(stored.legislationYearList) ? stored.legislationYearList.map(Number) : [];
  return {
    ...eagle,
    ...Object.fromEntries(blockKeys.map(blockKey => [blockKey, stored[blockKey]])),
    [key]: currentBlock(eagle, stored[key] || {}),
    currentLegislationYear: key,
    legislationYearList: [...new Set([...listed, year])].filter(Number.isInteger).sort((a, b) => a - b)
  };
}

/** Merge the row again with the stored blocks, phases and works, in place; its identity and level stand. */
function restoreFeedGaps(project, existing, counts) {
  const { track, eagle } = project.sources;
  const withBlocks = eagleWithStoredBlocks(project, existing, counts);
  const lists = track ? { phases: existing.phases, works: existing.works } : {};
  if (!withBlocks && !Object.values(lists).some(hasValue)) return;

  const { id, eagleId, read, isPublished, updatedAt: now } = project;
  const merged = track
    ? mergeTrackProject(track, withBlocks || eagle, { now, ...lists })
    : mergeEagleOnlyProject(withBlocks, { now });
  Object.assign(project, merged, { id, eagleId, read, isPublished });
}

/**
 * Carry the stored row onto the project a re-seed rebuilt, in place.
 * @param {object} counts  the stage summary, whose `blocksCarried` and `blocksSkipped` move here
 */
function carryStoredProject(project, existing, counts) {
  restoreFeedGaps(project, existing, counts);
  project.sources = { ...existing.sources, ...project.sources };
  // A row that lost its Eagle id drops that project's Eagle data and its CAC, whose members sit
  // under the old id in eagle-notify; it keeps the other DEMI-only fields, Eagle-seeded ones included.
  const unlinked = !project.eagleId && hasValue(existing.eagleId);
  if (unlinked) delete project.sources.eagle;
  // The public search lacks applicableRegulation, featuredDocuments and the push bookkeeping; carried
  // over so a re-seed neither blanks them nor lets an applied push land again.
  if (!unlinked) carryEagleOnlyFields(project, existing);
  carryDemiOnlyFields(project, existing, undefined,
    unlinked ? { drop: [...EAGLE_REFERENCE_FIELDS, ...LEGISLATION_INDEX_FIELDS, ...blockKeysOf(existing)] } : {});
  if (unlinked) for (const field of CAC_FIELDS) delete project[field];
  // The public feed never says a project was deleted, so a rebuilt row would republish it.
  carryDelete(project, existing);
}

module.exports = { carryStoredProject };
