'use strict';

// What eagle-api's controllers store from each body sync-out sends, replayed over Eagle's live record, and the
// difference as the first-send list prints it. The rules are eagle-api's `api/controllers/*.js`.

const { COMMENT, COMMENT_PERIOD, DOCUMENT, NOTIFICATION, ORGANIZATION, PROJECT, UPDATE } = require('../sync-out/kinds');
const { FIELDS: NOTIFICATION_FIELDS } = require('../domain/notification-fields');
const { SCHEMA: ORGANIZATION_SCHEMA } = require('../domain/organization-fields');
const { LEGISLATIONS } = require('../domain/project-legislation');
const { EAO_STATUSES } = require('../repositories/comments');
const { EAGLE_OBJECT_ID } = require('../repositories/projects');

const STAFF = ['staff', 'sysadmin'];
const PUBLISHED = 'published';
const PN_PCP_TYPE = 'Project Notification Public Comment Period';
/** Stands for eagle-api's own clock in a new value. */
const SEND_TIME = 'the time of the send';

const isBlank = value => value === undefined || value === null || String(value).trim() === '';
const roles = (read, published) => [...(Array.isArray(read) ? read : []).filter(role => role !== 'public'), ...(published ? ['public'] : [])];
const given = (fields, body) => Object.fromEntries(fields.filter(field => body[field] !== undefined).map(field => [field, body[field]]));

/** The fields the PUT copies; it clears each one the body leaves out. */
const PROJECT_FIELDS = [
  'type', 'build', 'sector', 'description', 'location', 'region', 'eaStatus', 'name', 'substantiallyDate', 'eaStatusDate',
  'substantially', 'dispute', 'disputeDate', 'centroid', 'projectLeadId', 'responsibleEPDId', 'CEAAInvolvement', 'CEAALink',
  'eacDecision', 'decisionDate', 'proponent', 'currentPhaseName'
];
/** A cleared contact id also clears the stored name. */
const CONTACT_NAMES = { projectLeadId: 'projectLead', responsibleEPDId: 'responsibleEPD' };

/** The PUT adds the phase when the last one listed is another, even when the phase itself did not move. */
function phaseHistoryAfter(history, phase) {
  if (history === null) return null;
  if (!Array.isArray(history)) return [phase];
  return JSON.stringify(history.at(-1)) === JSON.stringify(phase) ? history : [...history, phase];
}

function putProject(body, record, { year, phaseName }) {
  const cleared = Object.entries(CONTACT_NAMES).filter(([idField]) => !body[idField]).map(([, nameField]) => [nameField, null]);
  return {
    ...Object.fromEntries(PROJECT_FIELDS.map(field => [field, body[field] ?? null])),
    ...Object.fromEntries(cleared),
    // The PUT replaces the whole `intake` object with these two.
    intake: { investment: body.intake?.investment, investmentNotes: body.intake?.notes },
    status: phaseName,
    legislation: LEGISLATIONS[year]?.label,
    legislationYear: year,
    phaseHistory: phaseHistoryAfter(record.phaseHistory, body.currentPhaseName)
  };
}

function postProject({ _id, ...body }, _record, { phaseName }) {
  const year = Number(body.legislationYear) || 2002;
  return { ...body, status: phaseName, legislation: LEGISLATIONS[year]?.label, legislationYear: year, read: STAFF };
}

/** eagle-api's `updateRules.applyStatus` over the body: status, `active`, `publishDate` and `read` follow each other. */
function writeUpdate(body, stored, creating) {
  const { _id, ...sent } = body;
  sent.active = body.active === true;
  if (sent.type !== PN_PCP_TYPE) sent.notificationName = null;
  if (!creating && isBlank(sent.publishDate)) delete sent.publishDate;
  const keepsStatus = sent.status !== undefined || stored.status === 'archived';
  const merged = { ...stored, ...(keepsStatus ? {} : { status: null }), ...sent };
  const statusOf = row => (isBlank(row.status) ? (row.active === true ? PUBLISHED : 'draft') : row.status);
  const status = statusOf(merged);
  const published = status === PUBLISHED;
  const wasLive = !creating && statusOf(stored) === PUBLISHED && (isBlank(stored.publishDate) || Date.parse(stored.publishDate) <= Date.now());
  const stamped = published && (isBlank(merged.publishDate) || (isBlank(sent.publishDate) && !wasLive));
  return {
    ...sent,
    status,
    active: published,
    ...(stamped ? { publishDate: SEND_TIME } : {}),
    read: roles(merged.read?.length ? merged.read : STAFF, published),
    ...(creating ? { pinned: false } : {})
  };
}

const REVIEW_FIELDS = [
  'isAnonymous', 'datePosted', 'eaoNotes', 'eaoStatus', 'submittedCAC', 'proponentNotes', 'proponentStatus', 'publishedNotes',
  'rejectedNotes', 'rejectedReason'
];
const COMMENT_CREATE_FIELDS = [
  ...REVIEW_FIELDS.filter(field => field !== 'submittedCAC'), 'author', 'comment', 'dateAdded', 'documents', 'location', 'period', 'valuedComponents'
];
// A status eagle-api does not know leaves `read` as it is.
const commentLevel = body => (EAO_STATUSES.includes(body.eaoStatus) ? { read: roles(STAFF, body.eaoStatus === 'Published') } : {});

const PERIOD_FIELDS = [
  'commentTip', 'dateCompleted', 'dateStarted', 'isMet', 'instructions', 'informationLabel', 'metURL', 'metBannerImageUrl',
  'milestone', 'openHouses', 'relatedDocuments', 'isPublished'
];
const writePeriod = fields => body => ({ ...given(fields, body), read: roles(STAFF, body.isPublished) });

const DOCUMENT_IDS = ['milestone', 'type', 'documentAuthorType', 'projectPhase'];
const DOCUMENT_PUT_FIELDS = [
  ...DOCUMENT_IDS, 'displayName', 'dateUploaded', 'datePosted', 'description', 'legislation', 'sortOrder', 'eaoStatus'
];
const DOCUMENT_CREATE_FIELDS = [
  ...DOCUMENT_IDS, 'displayName', 'description', 'documentAuthor', 'datePosted', 'dateUploaded', 'sortOrder', 'legislation', 'project',
  'documentFileName', 'internalURL', 'internalExt', 'passedAVCheck'
];

/** Per kind, the fields eagle-api stores from a POST and from a PUT: `(body, record, facts) => fields`. */
const WRITES = Object.freeze({
  [PROJECT]: { post: postProject, put: putProject },
  [ORGANIZATION]: {
    post: body => ({ ...given(Object.keys(ORGANIZATION_SCHEMA), body), read: roles(STAFF, true) }),
    // The controller builds a defaulted copy and then stores the body itself, so an omitted field keeps its value.
    put: body => given(Object.keys(ORGANIZATION_SCHEMA), body)
  },
  [NOTIFICATION]: {
    post: (body, _record, { published }) => ({ ...given(NOTIFICATION_FIELDS, body), read: roles(STAFF, published) }),
    put: (body, record, { published }) => ({
      ...Object.fromEntries(NOTIFICATION_FIELDS.map(field => [field, body[field] || null])),
      isMet: body.isMet ?? false,
      read: roles(record.read, published)
    })
  },
  [UPDATE]: { post: body => writeUpdate(body, {}, true), put: (body, record) => writeUpdate(body, record, false) },
  [COMMENT]: {
    post: body => ({
      ...given(COMMENT_CREATE_FIELDS, body), ...(body.eaoStatus === 'Published' ? {} : { datePosted: null }), ...commentLevel(body)
    }),
    put: body => ({ ...given(REVIEW_FIELDS, body), ...commentLevel(body) })
  },
  [COMMENT_PERIOD]: { post: writePeriod([...PERIOD_FIELDS, 'metURLAdmin', 'project']), put: writePeriod(PERIOD_FIELDS) },
  [DOCUMENT]: {
    post: (body, _record, { documentSource }) => ({
      datePosted: SEND_TIME, dateUploaded: SEND_TIME, ...given(DOCUMENT_CREATE_FIELDS, body), documentSource, read: STAFF
    }),
    put: body => given(DOCUMENT_PUT_FIELDS.filter(field => body[field]), body)
  }
});

const ACTIONS = Object.freeze({
  publish: (kind, record) => ({ read: roles(record.read, true), ...(kind === DOCUMENT ? { eaoStatus: 'Published' } : {}) }),
  unpublish: (kind, record) => ({ read: roles(record.read, false), ...(kind === DOCUMENT ? { eaoStatus: 'Rejected' } : {}) }),
  feature: () => ({ isFeatured: true }),
  unfeature: () => ({ isFeatured: false })
});

/** The stored fields that must be Eagle ids: eagle-api refuses the request, or fails to save it, on any other value. */
const ID_FIELDS = Object.freeze({
  [PROJECT]: ['projectLeadId', 'responsibleEPDId', 'CEAAInvolvement', 'eacDecision', 'proponent', 'currentPhaseName'],
  [ORGANIZATION]: ['parentCompany'],
  [NOTIFICATION]: [],
  [UPDATE]: ['project', 'pcp', 'projectNotification', 'attachments'],
  [COMMENT]: ['period', 'documents', 'valuedComponents'],
  [COMMENT_PERIOD]: ['project', 'milestone'],
  [DOCUMENT]: ['project', ...DOCUMENT_IDS]
});
const badIdsIn = (kind, fields) => ID_FIELDS[kind].filter(field =>
  [fields[field]].flat().some(id => !isBlank(id) && !EAGLE_OBJECT_ID.test(String(id))));

/** The part of a record a body is written over: a project's current Act block, else the record. */
function viewOf(kind, record) {
  if (!record) return {};
  return kind === PROJECT ? { ...record[record.currentLegislationYear], read: record.read } : record;
}

/**
 * `calls` replayed over `record` (null when Eagle showed none): the record before and after, the fields written, what
 * the bodies asked for, and the fields holding something other than an Eagle id.
 */
function replay(kind, record, calls, facts) {
  const before = viewOf(kind, record);
  const year = Number(/^legislation_(\d+)$/.exec(record?.currentLegislationYear)?.[1]) || undefined;
  const state = { before, after: { ...before }, written: new Set(), asked: {}, badIds: [], deleted: false };
  for (const { method, path, body } of calls) {
    const url = new URL(path, 'http://eagle.invalid');
    const action = ACTIONS[url.pathname.split('/')[3]];
    if (method === 'DELETE') {
      state.deleted = true;
      continue;
    }
    const write = WRITES[kind][method.toLowerCase()];
    const fields = action ? action(kind, state.after)
      : write(body, state.after, { year, ...facts, published: url.searchParams.get('publish') === 'true' });
    if (!action) Object.assign(state.asked, body);
    state.badIds.push(...badIdsIn(kind, fields));
    Object.assign(state.after, fields);
    Object.keys(fields).forEach(field => state.written.add(field));
  }
  return state;
}

/** One comparable text per value, null for every empty one; a date field as ISO UTC. */
function normal(value, field = '') {
  if (isBlank(value)) return null;
  if (Array.isArray(value)) {
    // Eagle holds a map point as text or numbers.
    if (field === 'centroid') return JSON.stringify(value.map(n => (isBlank(n) || Number.isNaN(Number(n)) ? n : Number(n))));
    const items = value.map(item => normal(item));
    return JSON.stringify(field === 'read' ? items.sort() : items);
  }
  if (typeof value === 'object') {
    const entries = Object.keys(value).sort().map(key => [key, normal(value[key])]).filter(([, text]) => text !== null);
    return entries.length ? JSON.stringify(Object.fromEntries(entries)) : null;
  }
  const time = /date/i.test(field) ? Date.parse(value) : NaN;
  return Number.isNaN(time) ? String(value) : new Date(time).toISOString();
}

const SHOWN_CHARS = 200;
/** Never cut: half an id names no record, and the sealed-id filter would miss it. */
const ID_LISTS = new Set(['attachments', 'documents', 'featuredImage', 'images', 'phaseHistory', 'valuedComponents']);
const cut = (text, field) => (text === null || text.length <= SHOWN_CHARS || ID_LISTS.has(field) ? text
  : `${text.slice(0, SHOWN_CHARS)}... (${text.length} characters)`);

/** DEMI stores a map point at four decimals, so a point this near is the same one. */
const ROUNDING = 0.00005 + 1e-9;
function noteOn(field, from, to) {
  if (from === null || to === null) return null;
  if (from.trim() === to.trim()) return 'spaces only';
  if (field !== 'centroid') return null;
  const [old, next] = [JSON.parse(from), JSON.parse(to)];
  return old.length === next.length && old.every((n, i) => Math.abs(n - next[i]) <= ROUNDING) ? 'rounding' : null;
}

/** On a comment or its attachment only these are printed: status, dates, flags and ids. */
const PRINTED_WHEN_PRIVATE = new Set([
  'eaoStatus', 'proponentStatus', 'datePosted', 'dateAdded', 'dateUploaded', 'isAnonymous', 'submittedCAC', 'isFeatured', 'passedAVCheck',
  'period', 'documents', 'valuedComponents', 'project', ...DOCUMENT_IDS, 'legislation', 'documentSource', 'read'
]);
/** Staff names and notes on a project: their change is listed, not their text. */
const NEVER_PRINTED = new Set([...Object.values(CONTACT_NAMES), 'intake']);
const isPrinted = (field, isPrivate) => !NEVER_PRINTED.has(field) && (!isPrivate || PRINTED_WHEN_PRIVATE.has(field));

/** `{ field: { from, to } }` for every stored field that moves; `{ changed: true }` where the text is not printed. */
function changesIn({ before, after, written }, isPrivate) {
  const changes = {};
  for (const field of written) {
    const [from, to] = [normal(before[field], field), normal(after[field], field)];
    if (from === to) continue;
    const note = noteOn(field, from, to);
    changes[field] = {
      ...(isPrinted(field, isPrivate) ? { from: cut(from, field), to: cut(to, field) } : { changed: true, ...(to === null ? { cleared: true } : {}) }),
      ...(note ? { note } : {})
    };
  }
  // Built from the name, so the list names it rather than printing every search term.
  if (changes.name && written.has('phaseHistory')) changes.nameSearchTerms = { changed: true };
  return changes;
}

const isOff = text => text === null || text === 'false';

/**
 * `{ field: { eagle, demi } }` for each value eagle-api does not take, so Eagle ends with another one than DEMI holds.
 * `empty` names the fields DEMI holds empty and its body leaves out.
 */
function keptIn({ before, after, asked }, isPrivate, empty = []) {
  const wanted = { ...Object.fromEntries(empty.map(field => [field, null])), ...asked };
  const kept = {};
  for (const [field, value] of Object.entries(wanted)) {
    const [eagle, demi] = [normal(after[field], field), normal(value, field)];
    // The PUT stores `intake` under other names, and Eagle's read leaves out the author of an anonymous comment.
    const unknown = field === '_id' || field === 'intake' || (field === 'author' && before.isAnonymous !== false);
    if (unknown || eagle === demi || (isOff(eagle) && isOff(demi))) continue;
    kept[field] = isPrinted(field, isPrivate) ? { eagle: cut(eagle, field), demi: cut(demi, field) } : { differs: true };
  }
  return kept;
}

module.exports = { replay, changesIn, keptIn, PUBLISHED };
