'use strict';

// Who owns each project field: Track, Eagle, DEMI or the eagle-api push. A field has one owner
// (test/ownership/ownership.test.js); the merge rules that apply these lists are in src/merge/project.js.

const { SYNC_STATE_FIELDS } = require('./sync-out');

/**
 * `[targetField, trackField, eagleField]`; eagleField null means Eagle has no equivalent.
 * `SOURCE_FIRST` names the source that wins; the other fills only a field the first has no value for.
 */
const TRACK_PRECEDENCE = [
  ['name', 'name', 'name'],
  ['description', 'description', 'description'],
  ['projectType', 'type_name', 'type'],
  ['projectSubType', 'sub_type_name', null],
  // The Eagle slot keeps an Eagle-only project, which has no Track row, from a blank proponent.
  ['proponentName', 'proponent_name', 'proponentName'],
  ['projectState', 'project_state_name', 'status'],
  ['abbreviation', 'abbreviation', 'shortName'],
  ['address', 'address', 'location'],
  ['isActive', 'is_active', 'activeStatus'],
  // Stored verbatim: the column holds certificate state as well as certificate numbers.
  ['eaCertificate', 'ea_certificate', null],
  // `eacExpires` is also the substantial-start deadline.
  ['eacSigned', 'eac_signed', null],
  ['eacExpires', 'eac_expires', null],
  ['environmentalRegion', 'region_env_name', null]
];

/** Which source wins each `TRACK_PRECEDENCE` field both feed: Eagle for the phase name, Track for the rest. */
const SOURCE_FIRST = Object.freeze(Object.fromEntries(
  TRACK_PRECEDENCE.map(([target]) => [target, target === 'projectState' ? 'eagle' : 'track'])));

/** Per field, when staff last saved it (`PUT /projects/:id`); a stamped field holds over both feeds. */
const STAFF_EDITED_AT = 'staffEditedAt';

/** The fields a staff save stamps. The phase pair stays Eagle's: a stamp holds it on rows DEMI does not own. */
const STAFF_HELD_FIELDS = Object.freeze([...TRACK_PRECEDENCE.map(([target]) => target), 'centroid', 'currentPhaseName', 'phaseHistory']);

/**
 * Eagle-only fields eagle-api's project GET returns (its `tagList`), catalog level 2 except the
 * public `substantially` pair. `dispute` and `disputeDate` come from eagle-admin's search instead.
 */
const EAGLE_STAFF_FIELDS = [
  'CELead', 'CELeadEmail', 'CELeadPhone', 'projectLeadId', 'responsibleEPDId', 'projLead',
  'addedBy', 'intake', 'dateCommentsOpen', 'dateCommentsClosed', 'duration', 'isTermsAgreed',
  'primaryContact', 'proMember', 'eaStatusDate', 'projectStatusDate', 'activeDate',
  'substantially', 'substantiallyDate', 'hasMetCommentPeriods', 'dispute', 'disputeDate'
];

/**
 * Fields only Eagle has. `applicableRegulation`, `featuredDocuments` and `proponentId` are Mongo
 * ObjectIds, so they must reach DEMI resolved (`normalizeEagleSlot` in src/merge/project.js).
 */
const EAGLE_ONLY_FIELDS = [
  'eaStatus', 'eacDecision', 'decisionDate', 'currentPhaseName', 'phaseHistory',
  'legislation', 'legislationYear', 'review180Start', 'review45Start',
  'substitution', 'CEAAInvolvement',
  'CEAALink', 'applicableRegulation', 'build', 'dateAdded', 'dateUpdated',
  'projectLead', 'projectLeadEmail', 'projectLeadPhone',
  'responsibleEPD', 'responsibleEPDEmail', 'responsibleEPDPhone',
  'complianceLead', 'execProjectDirector', 'eaoMember',
  'sector', 'commodity', 'region', 'fedElecDist', 'provElecDist',
  'proponentId', 'featuredDocuments',
  'overallProgress', 'code', 'nameSearchTerms',
  ...EAGLE_STAFF_FIELDS
];

/** Which `legislation_<year>` block is current, and the years held. */
const LEGISLATION_INDEX_FIELDS = ['currentLegislationYear', 'legislationYearList'];

// Open pattern, not a list: a new Act needs no change here.
const LEGISLATION_KEY = /^legislation_\d{4}$/;

/**
 * Fields that live only at the top level of a Mongo project; the rest is legislation-block content.
 * A shape list, not an owner list: `read` here is the Mongo ACL the merge resolves.
 */
const EAGLE_TOP_LEVEL_FIELDS = [
  '_id', 'read', 'write', 'delete', 'pins', 'pinsRead', 'pinsHistory', 'links',
  'featuredDocuments', 'projectCAC', 'cacMembers', 'cacEmail', 'projectCACPublished',
  '_schemaName', ...LEGISLATION_INDEX_FIELDS,
  '_updatedBy', '_addedBy', '_deletedBy', 'isDeleted', '__v'
];

/** Track's ordering stamp on a project row, its commit clock in epoch ms. */
const TRACK_PUSHED_AT = 'trackPushedAt';

/**
 * The stamps later Eagle and Track pushes are ordered against, and the cascade still owed. Blanking
 * them lets an applied push land again or loses the cascade.
 */
const PUSH_BOOKKEEPING_FIELDS = ['eaglePushedAt', TRACK_PUSHED_AT, 'cascadePendingAt'];

/**
 * A carry rule, not an owner: a re-merge takes these back off the stored row because the seed feed
 * never sends them. Feed fields are not carried, or an EAO clear could never apply.
 */
const PUSH_ONLY_FIELDS = [
  'proponentId', 'proponentName', 'applicableRegulation', 'featuredDocuments',
  ...PUSH_BOOKKEEPING_FIELDS
];

/** The extension lists: DEMI holds them once, project-wide, at the top level, never in a block. */
const EXTENSION_LIST_FIELDS = Object.freeze(['reviewExtensions', 'reviewSuspensions']);

/** The CAC fields, top-level in Mongo and in DEMI; the CAC routes (src/domain/cac.js) write them. */
const CAC_FIELDS = Object.freeze(['projectCAC', 'projectCACPublished', 'cacEmail']);

/**
 * When DEMI took the project over from Eagle (`isDemiOwnedProject` in src/merge/project.js). Its
 * own field: `sourceSystem` already says which system the project came from.
 */
const DEMI_OWNED_AT = 'demiOwnedAt';

/** Staff-only history lists on a project row; src/domain/project-staff-fields.js holds their rules. */
const STAFF_ROLE_FIELDS = Object.freeze(['externalIds', 'staffAssignments', 'capitalInvestments', 'staffNotes']);

/**
 * Only DEMI writes these (PUT, `/level`, the extension and CAC routes, the dating pass, sync-out),
 * so no re-merge can rebuild them.
 */
const DEMI_ONLY_FIELDS = [
  'tags', 'levelHeldAt', DEMI_OWNED_AT, STAFF_EDITED_AT, 'documentPhases', 'pins', 'pinsRead', 'pinsHistory',
  ...EXTENSION_LIST_FIELDS, ...CAC_FIELDS, ...SYNC_STATE_FIELDS, ...STAFF_ROLE_FIELDS
];

/** What a Track row takes from its `eagle-<id>` twin: not the sync-out state, as the Track row was never sent. */
const TWIN_CARRY_FIELDS = DEMI_ONLY_FIELDS.filter(field => !SYNC_STATE_FIELDS.includes(field));

/** Eagle-only fields that point into one Eagle project, so a row unlinked from it drops them. */
const EAGLE_REFERENCE_FIELDS = ['code', 'featuredDocuments', 'proponentId', 'applicableRegulation', 'phaseHistory'];

/** Each field's one owner. `legislation_<year>` blocks are Eagle's too (`LEGISLATION_KEY`). */
const OWNERS = Object.freeze({
  track: TRACK_PRECEDENCE.map(([target]) => target),
  eagle: [...EAGLE_ONLY_FIELDS, ...LEGISLATION_INDEX_FIELDS],
  push: PUSH_BOOKKEEPING_FIELDS,
  demi: DEMI_ONLY_FIELDS
});

/** Body keys `PUT /projects/:id` drops, plus `legislation_<year>` keys. */
const PUT_IGNORED_FIELDS = [
  // The partition key: changing it in Cosmos is a delete-and-reinsert, not an update.
  'id', 'trackProjectId',
  // PUT does not move a level; widening is `PUT /projects/:id/level`. `readLevel` is derived on
  // the response, so an echoed GET body carries it.
  'read', 'isPublished', 'readLevel',
  // Only DELETE /projects/:id and the Eagle push move it, together with `read`.
  'isDeleted',
  // Moved only by the CAC routes: `projectCACPublished` publishes cacEmail (/demi/access/attribute-level-access/
  // "Catalog"), and a CAC delete ends its members in eagle-notify first.
  ...CAC_FIELDS,
  // Applied by `pinChanges` (src/domain/project-pins.js), which checks them; `pinsPublished` is
  // stored as `pinsRead`, so neither is spread from the body.
  'pins', 'pinsPublished',
  // Moved only by the extension routes (src/domain/extensions.js), which check and id each item.
  ...EXTENSION_LIST_FIELDS,
  // The current year moves only through `/level`.
  ...LEGISLATION_INDEX_FIELDS,
  // Set by the writes that take the project over; a PUT clearing it would hand the row back to Eagle.
  DEMI_OWNED_AT,
  // Stamped by the PUT itself from what moved; a body copy would fake or drop a hold.
  STAFF_EDITED_AT,
  // Catalogued at vis 2, so staff can send them back and break push ordering or the cascade.
  ...PUSH_BOOKKEEPING_FIELDS,
  // The code has a link record behind it, so only `PUT /projects/:id/short-code` moves it.
  'shortCode', 'shortCodeSource', 'legacyShortCodes', 'shortLinkUrl',
  // A GET-then-PUT sends Cosmos keys back; catalogued at maxVis 0 (or 2), they would 400 the edit.
  '_rid', '_self', '_attachments', '_ts', '_etag', 'sources'
];

/** A copy of `row` whose `legislation_<year>` blocks lack both extension lists. */
function withoutBlockLists(row) {
  const out = { ...row };
  for (const [key, block] of Object.entries(row)) {
    if (!LEGISLATION_KEY.test(key) || !block || typeof block !== 'object') continue;
    out[key] = Object.fromEntries(Object.entries(block).filter(([field]) => !EXTENSION_LIST_FIELDS.includes(field)));
  }
  return out;
}

module.exports = {
  TRACK_PRECEDENCE,
  SOURCE_FIRST,
  STAFF_EDITED_AT,
  STAFF_HELD_FIELDS,
  EAGLE_STAFF_FIELDS,
  EAGLE_ONLY_FIELDS,
  LEGISLATION_INDEX_FIELDS,
  LEGISLATION_KEY,
  EAGLE_TOP_LEVEL_FIELDS,
  TRACK_PUSHED_AT,
  PUSH_BOOKKEEPING_FIELDS,
  PUSH_ONLY_FIELDS,
  EXTENSION_LIST_FIELDS,
  CAC_FIELDS,
  DEMI_OWNED_AT,
  STAFF_ROLE_FIELDS,
  DEMI_ONLY_FIELDS,
  TWIN_CARRY_FIELDS,
  EAGLE_REFERENCE_FIELDS,
  OWNERS,
  PUT_IGNORED_FIELDS,
  withoutBlockLists
};
