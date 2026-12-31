'use strict';

// Field visibility for a stored project: `defaultVis` is the base level, `maxVis` the most a dial
// may raise it to; an uncatalogued field never leaves the API (/demi/access/attribute-level-access/ "Catalog").

const { LEGISLATIONS } = require('../../domain/project-legislation');

const catalog = {
  // Structural / identity.
  id: { defaultVis: 4, maxVis: 4 },
  trackProjectId: { defaultVis: 4, maxVis: 4 },
  eagleId: { defaultVis: 4, maxVis: 4 },
  sourceSystem: { defaultVis: 4, maxVis: 4 },
  isPublished: { defaultVis: 4, maxVis: 4 },
  // Staff only: `read` already hides a deleted row; this says why.
  isDeleted: { defaultVis: 2, maxVis: 2 },
  createdAt: { defaultVis: 4, maxVis: 4 },
  updatedAt: { defaultVis: 4, maxVis: 4 },
  centroid: { defaultVis: 4, maxVis: 4 },

  // Track-precedence targets.
  name: { defaultVis: 4, maxVis: 4 },
  description: { defaultVis: 4, maxVis: 4 },
  projectType: { defaultVis: 4, maxVis: 4 },
  projectSubType: { defaultVis: 4, maxVis: 4 },
  proponentName: { defaultVis: 4, maxVis: 4 },
  // The Organization ObjectId behind the name, public as eagle-public's URLs carry it. A match on it
  // names the proponent, so the name's dial gates queries too (`queryDialOf`, dial.js); rows keep it.
  proponentId: { defaultVis: 4, maxVis: 4, queryDialOf: 'proponentName' },
  projectState: { defaultVis: 4, maxVis: 4 },
  abbreviation: { defaultVis: 4, maxVis: 4 },
  address: { defaultVis: 4, maxVis: 4 },
  isActive: { defaultVis: 4, maxVis: 4 },
  // Certificate number or state — both are published on the EAO's own certificate pages.
  eaCertificate: { defaultVis: 4, maxVis: 4 },
  // Track's assessment phases, dates only — the progress rail eagle-public draws. No staff, no
  // notes: seed/sources.js maps the fields listed here and drops the rest of the Track row.
  phases: { defaultVis: 4, maxVis: 4 },
  // Track works, the same way: seed/sources.js builds each row from an allow-list with no notes,
  // staff refs or hidden events, and the redactor copies the array whole.
  works: { defaultVis: 4, maxVis: 4 },
  eacSigned: { defaultVis: 4, maxVis: 4 },
  eacExpires: { defaultVis: 4, maxVis: 4 },
  // Track's `region_env` name. Staff only: Eagle's `region` is the public one.
  environmentalRegion: { defaultVis: 2, maxVis: 2 },
  // Derived by the merge from `legislationYearList` and a Track milestone date.
  legislationTransitions: { defaultVis: 4, maxVis: 4 },
  // Built from the anonymous view of this row (merge/assessments.js), so they hold only public data.
  assessments: { defaultVis: 4, maxVis: 4 },
  phaseIds: { defaultVis: 4, maxVis: 4 },
  activeWork: { defaultVis: 4, maxVis: 4 },
  // The dating pass's input to `assessments`; staff only, as the public sees it through them.
  documentPhases: { defaultVis: 2, maxVis: 2 },
  // The project's own short link code. The public page it points at is public, so the code is.
  shortCode: { defaultVis: 4, maxVis: 4 },
  // Earlier codes: printed somewhere, still resolving, so as public as the current one.
  legacyShortCodes: { defaultVis: 4, maxVis: 4 },
  // 'name' | 'random' | 'staff' — which writer set the code. Bookkeeping for the sync, staff only.
  shortCodeSource: { defaultVis: 2, maxVis: 2 },

  // Eagle-only EA process record.
  eaStatus: { defaultVis: 4, maxVis: 4 },
  eacDecision: { defaultVis: 4, maxVis: 4 },
  // `eacDecision.name`, copied for the decision sort (`repositories/projects.js` SORTABLE); hidden under its dial too.
  eacDecisionSort: { defaultVis: 4, maxVis: 4, dialOf: 'eacDecision' },
  decisionDate: { defaultVis: 4, maxVis: 4 },
  currentPhaseName: { defaultVis: 4, maxVis: 4 },
  phaseHistory: { defaultVis: 4, maxVis: 4 },
  legislation: { defaultVis: 4, maxVis: 4 },
  legislationYear: { defaultVis: 4, maxVis: 4 },
  // Which `legislation_<year>` block is current, and the years the project has one for.
  currentLegislationYear: { defaultVis: 4, maxVis: 4 },
  legislationYearList: { defaultVis: 4, maxVis: 4 },
  review180Start: { defaultVis: 4, maxVis: 4 },
  review45Start: { defaultVis: 4, maxVis: 4 },
  reviewExtensions: { defaultVis: 4, maxVis: 4 },
  reviewSuspensions: { defaultVis: 4, maxVis: 4 },
  substitution: { defaultVis: 4, maxVis: 4 },
  CEAAInvolvement: { defaultVis: 4, maxVis: 4 },
  // The federal registry link that goes with CEAAInvolvement, and the regulation the project is
  // assessed under as `{_id, name, item}` — `item` is the public BC Laws URL the label links to.
  CEAALink: { defaultVis: 4, maxVis: 4 },
  applicableRegulation: { defaultVis: 4, maxVis: 4 },
  // Already on the public project page. `dateUpdated` is Eagle's edit date ("Last updated"), not
  // `updatedAt`, DEMI's sync stamp that moves on every re-merge.
  dateAdded: { defaultVis: 4, maxVis: 4 },
  dateUpdated: { defaultVis: 4, maxVis: 4 },
  build: { defaultVis: 4, maxVis: 4 },
  sector: { defaultVis: 4, maxVis: 4 },
  commodity: { defaultVis: 4, maxVis: 4 },
  region: { defaultVis: 4, maxVis: 4 },
  fedElecDist: { defaultVis: 4, maxVis: 4 },
  provElecDist: { defaultVis: 4, maxVis: 4 },
  projectCAC: { defaultVis: 4, maxVis: 4 },
  projectCACPublished: { defaultVis: 4, maxVis: 4 },
  overallProgress: { defaultVis: 4, maxVis: 4 },
  code: { defaultVis: 4, maxVis: 4 },
  nameSearchTerms: { defaultVis: 4, maxVis: 4 },
  // Former and alternate names, set in DEMI only; the keyword search matches them.
  tags: { defaultVis: 4, maxVis: 4 },
  // Substantial start. eagle-api's public project read returns both (its `tagList`).
  substantially: { defaultVis: 4, maxVis: 4 },
  substantiallyDate: { defaultVis: 4, maxVis: 4 },

  // The lead, EPD and EAO member contacts and the contact history `staffAssignments`: level 3 (any
  // IDIR login) and capped there, so no dial can publish them.
  projectLead: { defaultVis: 3, maxVis: 3 },
  responsibleEPD: { defaultVis: 3, maxVis: 3 },
  eaoMember: { defaultVis: 3, maxVis: 3 },
  projectLeadEmail: { defaultVis: 3, maxVis: 3 },
  responsibleEPDEmail: { defaultVis: 3, maxVis: 3 },
  projectLeadPhone: { defaultVis: 3, maxVis: 3 },
  responsibleEPDPhone: { defaultVis: 3, maxVis: 3 },
  staffAssignments: { defaultVis: 3, maxVis: 3 },

  // Public only while the CAC is, which is what the predicate reads.
  cacEmail: { defaultVis: 2, maxVis: 4, when: 'cacPublished' },

  // Not in eagle-public's request list, so restricting them costs nothing public.
  complianceLead: { defaultVis: 2, maxVis: 4 },
  execProjectDirector: { defaultVis: 2, maxVis: 4 },

  // Fields eagle-api's project GET returns that DEMI dropped until it carried them for staff
  // parity. Level 2 and capped there: none is on a public page, and raising one is a policy call.
  CELead: { defaultVis: 2, maxVis: 2 },
  CELeadEmail: { defaultVis: 2, maxVis: 2 },
  CELeadPhone: { defaultVis: 2, maxVis: 2 },
  projectLeadId: { defaultVis: 2, maxVis: 2 },
  responsibleEPDId: { defaultVis: 2, maxVis: 2 },
  projLead: { defaultVis: 2, maxVis: 2 },
  addedBy: { defaultVis: 2, maxVis: 2 },
  intake: { defaultVis: 2, maxVis: 2 },
  dateCommentsOpen: { defaultVis: 2, maxVis: 2 },
  dateCommentsClosed: { defaultVis: 2, maxVis: 2 },
  duration: { defaultVis: 2, maxVis: 2 },
  isTermsAgreed: { defaultVis: 2, maxVis: 2 },
  primaryContact: { defaultVis: 2, maxVis: 2 },
  proMember: { defaultVis: 2, maxVis: 2 },
  eaStatusDate: { defaultVis: 2, maxVis: 2 },
  projectStatusDate: { defaultVis: 2, maxVis: 2 },
  activeDate: { defaultVis: 2, maxVis: 2 },
  hasMetCommentPeriods: { defaultVis: 2, maxVis: 2 },
  // Dispute resolution, from the legislation block like `substantially`.
  dispute: { defaultVis: 2, maxVis: 2 },
  disputeDate: { defaultVis: 2, maxVis: 2 },

  // DEMI's staff history (domain/project-staff-fields.js): the register number is private, and
  // investment and notes are internal. Staff and service keys only, never raised.
  externalIds: { defaultVis: 2, maxVis: 2 },
  capitalInvestments: { defaultVis: 2, maxVis: 2 },
  staffNotes: { defaultVis: 2, maxVis: 2 },

  // eagle-api publishes the pinned-proponent list by `pinsRead[]` alone (controllers/pins.js), so
  // `pins` is public only through its predicate, never through the project ACL.
  pins: { defaultVis: 2, maxVis: 4, when: 'pinsPublished' },
  // Not stored: the redactor derives it from `pinsRead`, so staff see the publish state, not the ACL.
  pinsPublished: { defaultVis: 2, maxVis: 2 },
  // Not stored: a keyword list's marked-up `name` and `description` (`highlight=true`). It cannot
  // outrank its sources, and the redactor keeps only the parts whose field the row still holds.
  highlighted: { defaultVis: 4, maxVis: 4 },
  featuredDocuments: { defaultVis: 4, maxVis: 4 },

  // Written by the boundary, wildfire and NRPTI jobs, not by the merge.
  regionalDistrict: { defaultVis: 4, maxVis: 4 },
  municipality: { defaultVis: 4, maxVis: 4 },
  electoralDistrict: { defaultVis: 4, maxVis: 4 },
  'sources.wildfire': { defaultVis: 4, maxVis: 4 },
  'sources.nrpti': { defaultVis: 4, maxVis: 4 },

  // Never public. `sources` is the raw upstream payload; only the dotted children above publish.
  // `vis` does not exist yet — catalogued so a dial map can never leak which fields are restricted.
  read: { defaultVis: 0, maxVis: 0 },
  // Derived from `read` per response and never stored (vis/redact.js); maxVis 3 keeps it off
  // anonymous responses whatever the dial.
  readLevel: { defaultVis: 3, maxVis: 3 },
  // The pins ACL. Stored because `pinsPublished` reads it, and withheld like every other ACL.
  pinsRead: { defaultVis: 0, maxVis: 0 },
  sources: { defaultVis: 0, maxVis: 0 },
  vis: { defaultVis: 0, maxVis: 0 },

  // Cosmos system fields.
  _rid: { defaultVis: 0, maxVis: 0 },
  _self: { defaultVis: 0, maxVis: 0 },
  _attachments: { defaultVis: 0, maxVis: 0 },
  _ts: { defaultVis: 0, maxVis: 0 },

  // Writer-visible only, like `_etag`: the eagle-api push clock this mirror orders pushes by, not
  // a property of the record.
  eaglePushedAt: { defaultVis: 2, maxVis: 2 },
  // Same, for the Track push clock.
  trackPushedAt: { defaultVis: 2, maxVis: 2 },
  // Tells staff which fields the Track and Eagle feeds leave alone.
  staffEditedAt: { defaultVis: 2, maxVis: 2 },
  // Same: the marker saying this project still owes a visibility cascade, which the next push
  // looks for. Bookkeeping, not content.
  cascadePendingAt: { defaultVis: 2, maxVis: 2 },

  // Writers need it back for optimistic concurrency; every WRITE_ROLES holder is level 2 or lower.
  _etag: { defaultVis: 2, maxVis: 2 }
};

/** Block fields Eagle names differently from the top-level field they fill (merge TRACK_PRECEDENCE). */
const EAGLE_BLOCK_NAMES = Object.freeze({
  type: 'projectType', status: 'projectState', location: 'address', shortName: 'abbreviation',
  activeStatus: 'isActive', proponent: 'proponentId'
});

// Each `legislation_<year>` block is withheld whole and published field by field, each child at its
// top-level field's level and under its dial (`dialOf`, redact.js); a field with no counterpart never leaves the API.
const topLevel = Object.entries(catalog).filter(([key]) => !key.includes('.'));
for (const year of Object.keys(LEGISLATIONS)) {
  const block = `legislation_${year}`;
  catalog[block] = { defaultVis: 0, maxVis: 0 };
  for (const [field, entry] of topLevel) catalog[`${block}.${field}`] = { ...entry, dialOf: field };
  for (const [eagleName, field] of Object.entries(EAGLE_BLOCK_NAMES)) {
    catalog[`${block}.${eagleName}`] = { ...catalog[field], dialOf: field };
  }
}

module.exports = catalog;
