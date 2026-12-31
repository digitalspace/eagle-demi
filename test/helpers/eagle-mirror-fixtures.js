'use strict';

// Hand-written Eagle records shared by the push and catalog-completeness suites. One copy, so the
// suites cannot drift; never derived from the controllers, so it cannot grow along with them.

const commentPeriods = require('../../src/repositories/comment-periods');
const comments = require('../../src/repositories/comments');
const notifications = require('../../src/repositories/notifications');
const lists = require('../../src/repositories/lists');
const projects = require('../../src/repositories/projects');
const documents = require('../../src/repositories/documents');

const commentPeriodController = require('../../src/controllers/nosql/comment-period');
const commentController = require('../../src/controllers/nosql/comment');
const organizationController = require('../../src/controllers/nosql/organization');
const notificationController = require('../../src/controllers/nosql/notification');
const updateController = require('../../src/controllers/nosql/update');
const updates = require('../../src/repositories/updates');
const users = require('../../src/repositories/users');
const groups = require('../../src/repositories/groups');
const inspections = require('../../src/repositories/inspections');
const moved = require('../../src/repositories/_moved');
const userController = require('../../src/controllers/nosql/user');
const groupController = require('../../src/controllers/nosql/group');
const inspectionController = require('../../src/controllers/nosql/inspection');

const { resolveAccess, systemAccess } = require('../../src/helpers/access-sql');
const { mockRes } = require('./mock-res');

/** The two callers every mirror assertion is about: the visitor it must hide a row from, and the
 * staff caller it must keep it visible to. */
const anonymous = () => resolveAccess({});
const staff = () => resolveAccess({ user: { realm_access: { roles: ['staff'] } } });

const PROJECT_EAGLE_ID = '588511d0aaecd9001b825604';
const PERIOD_EAGLE_ID = '5b8bcf0d0f5e9c0019a7a1c1';
const COMMENT_EAGLE_ID = '5b8bcf0d0f5e9c0019a7a1c2';
const ORG_EAGLE_ID = '58850f69aaecd9001b8085cc';
const NOTIFICATION_EAGLE_ID = '5f0e4a0c3f4b1a0021a1b2c3';
const UPDATE_EAGLE_ID = '5f0e4a0c3f4b1a0021a1b2c4';
const USER_EAGLE_ID = '5c0e4a0c3f4b1a0021a1b2d1';
const GROUP_EAGLE_ID = '5c0e4a0c3f4b1a0021a1b2d2';
const INSPECTION_EAGLE_ID = '5c0e4a0c3f4b1a0021a1b2d3';
const ELEMENT_EAGLE_ID = '5c0e4a0c3f4b1a0021a1b2d4';
const ITEM_EAGLE_ID = '5c0e4a0c3f4b1a0021a1b2d5';

/** What Eagle writes on a new inspection and its children. */
const INSPECTOR_ACL = ['sysadmin', 'inspector'];

/**
 * Stamped by `POST /sealed` only. A level-0 row without it was sealed by an Eagle push carrying
 * `compliance`, and the next push heals it; a DEMI seal fixture needs it to stay sealed.
 */
const SEALED_AT = '2026-09-01T00:00:00.000Z';

/** Published, and taken down: what Eagle leaves on a record staff can still read. */
const PUBLIC_ACL = ['public', 'sysadmin', 'staff'];
const PRIVATE_ACL = ['sysadmin', 'staff'];

/** The DEMI project row the period mirror looks its parent up in. */
function storedProject(read = PUBLIC_ACL) {
  return { id: '207', eagleId: PROJECT_EAGLE_ID, name: 'Nicomen Wind Energy', read };
}

/** An Eagle project in the FLAT shape the public search endpoint returns, as the push sends it. */
function eagleProject(overrides = {}) {
  return {
    _id: PROJECT_EAGLE_ID,
    name: 'Nicomen Wind Energy',
    description: 'A wind farm near Nicomen',
    status: 'Under Construction',
    read: [...PUBLIC_ACL],
    centroid: [-120.4, 50.6],
    ...overrides
  };
}

/** The same project already in Cosmos: matched to Track, enriched by the wildfire sync. */
function storedEagleProject(overrides = {}) {
  return {
    id: '207',
    eagleId: PROJECT_EAGLE_ID,
    trackProjectId: 207,
    isPublished: true,
    read: [...PUBLIC_ACL],
    sources: {
      track: { track_project_id: 207, name: 'Nicomen Wind Energy', epic_guid: PROJECT_EAGLE_ID },
      eagle: { _id: PROJECT_EAGLE_ID, name: 'Nicomen Wind Energy' },
      wildfire: {
        activeCountWithin50km: 2,
        nearestDistanceKm: 12.4,
        firesOfNoteNearby: 1,
        lastCalculatedAt: '2026-08-23T00:00:00.000Z'
      }
    },
    ...overrides
  };
}

const DOCUMENT_EAGLE_ID = '58869abba4acd4014b81f55c';
const TYPE_ID = '5cf00c03a266b7e1877504db';
const MILESTONE_ID = '5cf00c03a266b7e1877504ef';

/** A raw Eagle document, as eagle-api stores it. */
function eagleDocument(overrides = {}) {
  return {
    _id: DOCUMENT_EAGLE_ID,
    project: PROJECT_EAGLE_ID,
    displayName: 'Application',
    documentFileName: 'application.pdf',
    internalURL: 'docs/application.pdf',
    internalExt: '.pdf',
    type: TYPE_ID,
    milestone: MILESTONE_ID,
    read: ['public', 'sysadmin'],
    ...overrides
  };
}

/**
 * A stored DEMI document row, as every chunk parent-field test reads it back: the ingest route
 * before chunking, the re-stamp handler, and the write paths that move a parent field.
 */
function storedDocument(overrides = {}) {
  return {
    id: DOCUMENT_EAGLE_ID,
    projectId: '207',
    read: ['staff', 'idir', 'public'],
    isPublished: true,
    typeId: TYPE_ID,
    milestoneId: MILESTONE_ID,
    projectPhaseId: null,
    documentAuthorTypeId: null,
    ...overrides
  };
}

/**
 * The staff-side Eagle fields each mirror promotes at level 2, every one set to a value the mirror
 * keeps as-is, so a row that drops or mangles one differs from these.
 */
const STAFF_PERIOD_FIELDS = Object.freeze({
  ceaaAdditionalText: 'Federal comment text.',
  ceaaInformationLabel: 'Federal label',
  ceaaRelatedDocuments: 'Federal documents',
  classificationRoles: ['staff'],
  classifiedPercent: 40,
  commenterRoles: ['public'],
  commentIdCount: 12,
  dateCompletedEst: '2026-08-29T00:00:00.000Z',
  dateStartedEst: '2026-07-31T00:00:00.000Z',
  dateUpdated: '2026-07-21T00:00:00.000Z',
  downloadRoles: ['sysadmin'],
  isClassified: true,
  isResolved: false,
  isVetted: 'Vetted',
  metURLAdmin: 'https://engage.gov.bc.ca/admin/1',
  milestone: MILESTONE_ID,
  periodType: 'Public',
  phase: '5cf00c03a266b7e187750010',
  phaseName: 'Application Review',
  publishedPercent: 30,
  rangeOption: '30',
  rangeType: 'days',
  resolvedPercent: 20,
  userCan: 'vet',
  vettedPercent: 50,
  vettingRoles: ['staff']
});

const STAFF_COMMENT_FIELDS = Object.freeze({
  datePosted: '2026-08-05T01:00:00.000Z',
  eaoNotes: 'Checked against the setback map.',
  proponentNotes: 'Setback meets the guideline.',
  proponentStatus: 'Responded',
  publishedNotes: 'Published unedited.',
  rejectedNotes: 'Held, then released.',
  rejectedReason: 'Personal information',
  valuedComponents: ['5cf00c03a266b7e187750004']
});

const STAFF_ORGANIZATION_FIELDS = Object.freeze({
  description: 'Wind energy proponent.',
  address2: 'Suite 200',
  company: 'Nicomen',
  companyLegal: 'Nicomen Energy Limited',
  parentCompany: '58850f69aaecd9001b8085cd',
  addedBy: 'idir\\jdoe',
  updatedBy: 'idir\\jdoe',
  dateAdded: '2026-01-02T00:00:00.000Z',
  dateUpdated: '2026-01-03T00:00:00.000Z'
});

/** The mirrored period a comment push reads its ceiling from — already project-constrained. */
function storedPeriod(read = ['staff', 'idir', 'public']) {
  return { id: PERIOD_EAGLE_ID, projectId: '207', read };
}

function eaglePeriod(overrides = {}) {
  return {
    _id: PERIOD_EAGLE_ID,
    project: PROJECT_EAGLE_ID,
    dateStarted: '2026-08-01T00:00:00.000Z',
    dateCompleted: '2026-08-30T00:00:00.000Z',
    dateAdded: '2026-07-20T00:00:00.000Z',
    isMet: false,
    metURL: '',
    metBannerImageUrl: 'https://engage.gov.bc.ca/banner.jpg',
    informationLabel: 'Read the application',
    instructions: 'Tell us what you think.',
    additionalText: 'Comment on the amendment application.',
    openHouses: [{ eventDate: '2026-08-10T00:00:00.000Z', description: 'Community hall' }],
    relatedDocuments: ['5cf00c03a266b7e187750002'],
    commentTip: 'Comments are public.',
    ...STAFF_PERIOD_FIELDS,
    read: PUBLIC_ACL,
    ...overrides
  };
}

function eagleComment(overrides = {}) {
  return {
    _id: COMMENT_EAGLE_ID,
    period: PERIOD_EAGLE_ID,
    author: 'Jane Public',
    comment: 'The turbine setback is too small.',
    dateAdded: '2026-08-05T00:00:00.000Z',
    dateUpdated: '2026-08-06T00:00:00.000Z',
    location: 'Nicomen Island',
    submittedCAC: true,
    isAnonymous: false,
    documents: ['5cf00c03a266b7e187750003'],
    commentId: 12,
    eaoStatus: 'Published',
    ...STAFF_COMMENT_FIELDS,
    read: PUBLIC_ACL,
    ...overrides
  };
}

function eagleUpdate(overrides = {}) {
  return {
    _id: UPDATE_EAGLE_ID,
    headline: 'Public comment period opens',
    content: '<p>The comment period opens on Monday.</p>',
    type: 'News',
    project: PROJECT_EAGLE_ID,
    active: true,
    pinned: false,
    dateAdded: '2026-08-01T00:00:00.000Z',
    dateUpdated: '2026-08-02T00:00:00.000Z',
    notificationName: 'Nicomen Wind Energy',
    contentUrl: 'https://projects.eao.gov.bc.ca/p/588511d0aaecd9001b825604/news',
    documentUrl: 'https://projects.eao.gov.bc.ca/api/document/5cf00c03a266b7e187750002/fetch',
    // Bare Mongo references: eagle-api populates these only inside its own aggregate, and the push
    // carries the raw record.
    pcp: PERIOD_EAGLE_ID,
    projectNotification: { _id: NOTIFICATION_EAGLE_ID },
    read: PUBLIC_ACL,
    ...overrides
  };
}

/** An Eagle `RecentActivity` with no `read` field at all, as eagle-api sends a legacy row. */
function eagleUpdateWithoutRead(overrides = {}) {
  const { read: _read, ...doc } = eagleUpdate(overrides);
  return doc;
}

function eagleOrganization(overrides = {}) {
  return {
    _id: ORG_EAGLE_ID,
    name: 'Nicomen Energy Ltd',
    companyType: 'Proponent',
    province: 'BC',
    country: 'Canada',
    address1: '100 Wind Way',
    city: 'Merritt',
    postal: 'V1K 1B8',
    website: 'https://example.invalid',
    ...STAFF_ORGANIZATION_FIELDS,
    read: PUBLIC_ACL,
    ...overrides
  };
}

function eagleNotification(overrides = {}) {
  return {
    _id: NOTIFICATION_EAGLE_ID,
    name: 'Sunny Ridge Quarry',
    type: 'Mines',
    subType: 'Sand and Gravel',
    proponent: 'Nicomen Energy Ltd',
    nature: 'New Construction',
    region: 'Thompson-Nicola',
    location: 'Near Merritt',
    decision: 'In Progress',
    decisionDate: null,
    notificationReceivedDate: '2026-06-01T00:00:00.000Z',
    trigger: 'Threshold',
    description: 'A new quarry was notified to the EAO.',
    centroid: [-120.8, 50.1],
    associatedProjectId: null,
    associatedProjectName: null,
    pcp: 'none',
    isMet: false,
    metURL: '',
    dateStarted: null,
    dateCompleted: null,
    notificationThresholdValue: 250000,
    notificationThresholdUnits: 'tonnes/year',
    read: PUBLIC_ACL,
    ...overrides
  };
}

/** An Eagle `User` as eagle-api pushes it: `password` and `salt` already dropped. */
function eagleUser(overrides = {}) {
  return {
    _id: USER_EAGLE_ID,
    firstName: 'Robin',
    middleName: null,
    lastName: 'Inspector',
    displayName: 'Robin Inspector',
    salutation: 'Ms.',
    title: 'Senior Inspector',
    department: 'Compliance',
    org: ORG_EAGLE_ID,
    orgName: 'Nicomen Energy Ltd',
    email: 'robin.inspector@example.invalid',
    phoneNumber: '250 555 0110',
    cellPhoneNumber: '250 555 0111',
    faxNumber: '250 555 0112',
    address1: '1 Main St',
    address2: 'Suite 2',
    city: 'Victoria',
    province: 'BC',
    country: 'Canada',
    postalCode: 'V8W 1A1',
    notes: 'Prefers phone.',
    read: ['sysadmin'],
    ...overrides
  };
}

function eagleGroup(overrides = {}) {
  return {
    _id: GROUP_EAGLE_ID,
    name: 'Working Group',
    project: PROJECT_EAGLE_ID,
    members: [USER_EAGLE_ID],
    links: [{ title: 'Terms of reference' }],
    read: ['sysadmin'],
    ...overrides
  };
}

const EAGLE_AUDIT_COLUMNS = Object.freeze({
  _createdDate: '2026-08-01T00:00:00.000Z',
  _updatedDate: '2026-08-02T00:00:00.000Z',
  _addedBy: 'idir\\inspector',
  _updatedBy: 'idir\\inspector'
});

function eagleInspection(overrides = {}) {
  return {
    _id: INSPECTION_EAGLE_ID,
    _schemaName: 'Inspection',
    ...EAGLE_AUDIT_COLUMNS,
    name: 'Site visit',
    label: 'Nicomen 2026-08',
    case: 'IR-2026-001',
    email: 'robin.inspector@example.invalid',
    startDate: '2026-08-01T00:00:00.000Z',
    endDate: '2026-08-01T00:00:00.000Z',
    elements: [ELEMENT_EAGLE_ID],
    customProjectName: '',
    project: PROJECT_EAGLE_ID,
    inspectionId: 'client-insp-1',
    read: INSPECTOR_ACL,
    ...overrides
  };
}

function eagleInspectionElement(overrides = {}) {
  return {
    _id: ELEMENT_EAGLE_ID,
    _schemaName: 'InspectionElement',
    ...EAGLE_AUDIT_COLUMNS,
    title: 'Erosion control',
    requirement: 'Condition 12',
    description: 'Silt fence intact.',
    timestamp: '2026-08-01T10:00:00.000Z',
    items: [ITEM_EAGLE_ID],
    elementId: 'client-elem-1',
    read: INSPECTOR_ACL,
    ...overrides
  };
}

function eagleInspectionItem(overrides = {}) {
  return {
    _id: ITEM_EAGLE_ID,
    _schemaName: 'InspectionItem',
    ...EAGLE_AUDIT_COLUMNS,
    type: 'photo',
    uri: 'photo-1.jpg',
    geo: { type: 'Point', coordinates: [-120.8, 50.1] },
    caption: 'North fence line',
    timestamp: '2026-08-01T10:05:00.000Z',
    internalURL: 'inspections/photo-1.jpg',
    internalExt: 'jpg',
    internalSize: '1024',
    internalMime: 'image/jpeg',
    itemId: 'client-item-1',
    read: INSPECTOR_ACL,
    ...overrides
  };
}

/** The stored inspection an element push finds as its parent. */
function storedInspection(read = ['sysadmin', 'inspector', 'staff']) {
  return { id: INSPECTION_EAGLE_ID, kind: 'Inspection', inspection: INSPECTION_EAGLE_ID, projectId: '207', read };
}

/** The stored element an item push finds as its parent. */
function storedElement(read = ['sysadmin', 'inspector', 'staff']) {
  return { id: ELEMENT_EAGLE_ID, kind: 'InspectionElement', inspection: INSPECTION_EAGLE_ID, projectId: '207', read };
}

/** One inspection kind's push handler, under the name every mirror's handler has. */
const pushOf = (handler) => ({ upsertFromEagle: handler });

/** entity name in src/vis/catalog -> everything a test needs to drive that mirror. */
const MIRRORS = {
  commentPeriods: {
    controller: commentPeriodController, repo: commentPeriods,
    eagleId: PERIOD_EAGLE_ID, fixture: eaglePeriod
  },
  comments: {
    controller: commentController, repo: comments,
    eagleId: COMMENT_EAGLE_ID, fixture: eagleComment
  },
  lists: {
    controller: organizationController, repo: lists,
    eagleId: ORG_EAGLE_ID, fixture: eagleOrganization
  },
  updates: {
    controller: updateController, repo: updates,
    eagleId: UPDATE_EAGLE_ID, fixture: eagleUpdate
  },
  notifications: {
    controller: notificationController, repo: notifications,
    eagleId: NOTIFICATION_EAGLE_ID, fixture: eagleNotification
  },
  users: {
    controller: userController, repo: users,
    eagleId: USER_EAGLE_ID, fixture: eagleUser
  },
  groups: {
    controller: groupController, repo: groups,
    eagleId: GROUP_EAGLE_ID, fixture: eagleGroup
  },
  inspections: {
    controller: pushOf(inspectionController.upsertInspectionFromEagle), repo: inspections,
    eagleId: INSPECTION_EAGLE_ID, fixture: eagleInspection
  },
  inspectionElements: {
    controller: pushOf(inspectionController.upsertElementFromEagle), repo: inspections,
    eagleId: ELEMENT_EAGLE_ID, fixture: eagleInspectionElement, parent: storedInspection
  },
  inspectionItems: {
    controller: pushOf(inspectionController.upsertItemFromEagle), repo: inspections,
    eagleId: ITEM_EAGLE_ID, fixture: eagleInspectionItem, parent: storedElement
  }
};

const STAFF = { sub: 'kc-sub-1', preferred_username: 'push', realm_access: { roles: ['sysadmin'] } };

/**
 * Serve the push's unfiltered existence read from whatever a case mocked on the gated read, so the
 * stored row is staged in one place. What sets the two reads apart is tested in the write-race files.
 */
function projectReadForWriteFromGet(t) {
  t.mock.method(projects, 'readForWriteByEagleId',
    (eagleId) => projects.getByEagleId(systemAccess(), eagleId));
}

function documentReadForWriteFromGet(t) {
  t.mock.method(documents, 'readForWrite',
    (id, projectId) => documents.getById(systemAccess(), id, projectId));
}

/**
 * The push's look at the stored row answers `existing`: through `readForWrite`, or every copy of the id for the
 * mirrors that settle moves. An Error as `existing` is what the read throws, e.g. a duplicated id.
 */
function storedRowIs(t, repo, existing) {
  const stored = async () => {
    if (existing instanceof Error) throw existing;
    return existing;
  };
  t.mock.method(repo, 'readForWrite', stored);
  t.mock.method(moved, 'copiesById', async () => ((await stored()) ? [existing] : []));
}

// Returns `{ res, row }`; `row` is what the controller handed the repository, not a copy of it.
// The mocks hang off the caller's `t`; `t.mock.restoreAll()` undoes them.
async function captureMirror(t, entity, doc, {
  existing = null, project, period, parent, pushedAt, losses = 0
} = {}) {
  const { controller, repo, eagleId } = MIRRORS[entity];

  t.mock.method(projects, 'readByEagleId', async () => (project === undefined ? storedProject() : project));
  t.mock.method(commentPeriods, 'getById', async () => (period === undefined ? storedPeriod() : period));
  const defaultParent = MIRRORS[entity].parent || (() => null);
  t.mock.method(inspections, 'findParent', async () => (parent === undefined ? defaultParent() : parent));
  // The cascade under a re-levelled inspection is its own suite's concern; this one returns the row.
  const cascades = [];
  const cascaded = (name) => async (...args) => { cascades.push([name, ...args]); return { succeeded: 0, failed: 0 }; };
  t.mock.method(inspections, 'setAclForInspection', cascaded('inspection'));
  t.mock.method(inspections, 'setAclForElement', cascaded('element'));
  storedRowIs(t, repo, existing);

  let row;
  // `losses` 412s the first N writes, so a case can drive the mirror's retry bound.
  let writes = 0;
  t.mock.method(repo, 'upsert', async (item) => {
    writes++;
    if (writes <= losses) throw Object.assign(new Error('lost its etag race'), { code: 412 });
    row = item;
    return item;
  });

  const res = mockRes();
  await controller.upsertFromEagle(
    {
      params: { eagleId }, query: {}, user: STAFF,
      body: { doc: doc || MIRRORS[entity].fixture(), pushedAt }
    },
    res
  );
  return { res, row, writes: () => writes, cascades };
}

/** The stored mirror row a push is ordered against — only the stamp and the ids matter to it. */
function storedStamped(entity, eaglePushedAt) {
  return {
    id: MIRRORS[entity].eagleId,
    // Its own partition key, whichever of the two the mirror uses — a row that looks moved would
    // send the controller into a cleanup this case is not about.
    projectId: '207',
    periodId: PERIOD_EAGLE_ID,
    inspection: INSPECTION_EAGLE_ID,
    read: [...PUBLIC_ACL],
    eaglePushedAt
  };
}

module.exports = {
  projectReadForWriteFromGet,
  documentReadForWriteFromGet,
  PROJECT_EAGLE_ID,
  PERIOD_EAGLE_ID,
  COMMENT_EAGLE_ID,
  ORG_EAGLE_ID,
  NOTIFICATION_EAGLE_ID,
  UPDATE_EAGLE_ID,
  USER_EAGLE_ID,
  GROUP_EAGLE_ID,
  INSPECTION_EAGLE_ID,
  ELEMENT_EAGLE_ID,
  ITEM_EAGLE_ID,
  INSPECTOR_ACL,
  eagleUser,
  eagleGroup,
  eagleInspection,
  eagleInspectionElement,
  eagleInspectionItem,
  storedInspection,
  storedElement,
  DOCUMENT_EAGLE_ID,
  TYPE_ID,
  MILESTONE_ID,
  STAFF_PERIOD_FIELDS,
  STAFF_COMMENT_FIELDS,
  STAFF_ORGANIZATION_FIELDS,
  PUBLIC_ACL,
  SEALED_AT,
  PRIVATE_ACL,
  MIRRORS,
  storedProject,
  storedEagleProject,
  eagleProject,
  storedPeriod,
  storedDocument,
  eagleDocument,
  eaglePeriod,
  eagleComment,
  eagleOrganization,
  eagleNotification,
  eagleUpdate,
  eagleUpdateWithoutRead,
  mockRes,
  STAFF,
  anonymous,
  staff,
  captureMirror,
  storedRowIs,
  storedStamped
};
