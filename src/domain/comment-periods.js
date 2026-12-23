'use strict';

/** Comment period writes (rules in docs/eagle-api-port.md, Comment periods). */

const crypto = require('node:crypto');

const commentPeriods = require('../repositories/comment-periods');
const comments = require('../repositories/comments');
const projects = require('../repositories/projects');
const notifications = require('../repositories/notifications');
const { DELETED_CEILING, constrainToProject } = require('../repositories/documents');
const { systemAccess } = require('../helpers/access-sql');
const { eagleBaseAcl, eagleReadUnder } = require('../helpers/eagle-acl');
const { refusedWriteKeys } = require('../vis/redact');
const { check, without } = require('./_schema');
const { closeUnderClosedParent } = require('./eagle-push');
const { writeRow, queued, actorOf, auditFor, notWritable, STAFF_READ, PUBLIC_READ } = require('./_write');
const { COMMENT_PERIOD } = require('../sync-out/kinds');
const { logger } = require('../utils/logger');

const URL_FIELD = { type: 'string', max: 2000 };
const TEXT = { type: 'string', max: 10000 };
const DATE = { type: 'isoDate', nullable: true };

/** The fields eagle-api's PUT copies from the body (commentperiod.js:326-341), visibility aside. */
const UPDATE_SCHEMA = Object.freeze({
  commentTip: TEXT,
  dateCompleted: DATE,
  dateStarted: DATE,
  isMet: { type: 'boolean' },
  instructions: TEXT,
  informationLabel: TEXT,
  metURL: URL_FIELD,
  metBannerImageUrl: URL_FIELD,
  milestone: { type: 'id', nullable: true }
});

/** eagle-api's POST adds `metURLAdmin`, `project` and `isPublished` (commentperiod.js:270-293). */
const CREATE_SCHEMA = Object.freeze({
  ...UPDATE_SCHEMA,
  metURLAdmin: URL_FIELD,
  projectId: { type: 'string', max: 200, required: true },
  isPublished: { type: 'boolean' }
});

/** Lists `_schema` has no type for, checked here: eagle-api stores them as given. */
const LISTS = Object.freeze({
  openHouses: { max: 50, ok: (item) => item !== null && typeof item === 'object' && !Array.isArray(item)
    && Object.values(item).every(v => v === null || (typeof v === 'string' && v.length <= 10000)) },
  relatedDocuments: { max: 100, ok: (item) => typeof item === 'string' && item.length <= 2000 }
});

/** Visibility moves only through publish and unpublish, so a body's `read`, `isPublished` and derived `readLevel` are dropped. */
const IGNORED_ON_UPDATE = ['read', 'isPublished', 'readLevel'];

const ENGAGE_OWNED = 'This comment period is run in ENGAGE. Change it there.';
const ABOVE_PROJECT = 'Cannot publish a comment period above the level of its project.';
const NO_PROJECT = 'The comment period has no project.';

const readPeriod = (ctx, id) => commentPeriods.getById(ctx.access, id);
const auditOf = auditFor('commentPeriod');

/** `check` plus the two lists, every field error in one result. */
function checkBody(schema, input, options) {
  const listKeys = Object.keys(LISTS);
  const checked = check(schema, without(input, listKeys), options);
  if (checked.status !== 'ok' && checked.fields.body) return checked;

  const fields = checked.status === 'ok' ? {} : { ...checked.fields };
  const value = checked.status === 'ok' ? { ...checked.value } : {};
  for (const key of listKeys.filter(k => Object.hasOwn(input, k))) {
    const { max, ok } = LISTS[key];
    const given = input[key];
    if (Array.isArray(given) && given.length <= max && given.every(ok)) value[key] = given;
    else fields[key] = `must be an array of at most ${max} entries`;
  }
  return Object.keys(fields).length ? { status: 'invalid', fields } : { status: 'ok', value };
}

/**
 * The ceiling a period's read sits under: its project's read, or none for a period that hangs off
 * a `ProjectNotification` (see helpers/parent-admit). `undefined` when `access` reads neither parent.
 */
async function parentCap(projectId, access = systemAccess()) {
  const project = await projects.getById(access, projectId);
  if (project) return project.read;
  return await notifications.getById(access, projectId) ? null : undefined;
}

const readUnder = (own, cap) => (cap === null ? eagleBaseAcl(own) : eagleReadUnder(own, cap));

/** `row` owned by DEMI with `own` as its own read and `read` as its stored one. */
const ownedWith = (row, own, read) => ({
  ...row, sourceSystem: 'demi', read, isPublished: read.includes('public'), sources: { ...row.sources, demi: { read: own } }
});

/**
 * The row a DEMI write leaves, owned by DEMI so a later Eagle push keeps its fields and sync-out sends it.
 * A mirrored period's own read is Eagle's, under its parent as the mirror derives it.
 */
async function ownedByDemi(row) {
  if (row.sourceSystem === 'demi') return row;
  const own = eagleBaseAcl(row.sources && row.sources.eagle && row.sources.eagle.read);
  const cap = await parentCap(row.projectId);
  // A period whose parent is gone keeps its read, so a takeover never widens it.
  return ownedWith(row, own, cap === undefined ? row.read : readUnder(own, cap));
}

/** A DEMI-owned `row` at its own read under its parent as stored now; a parent that is gone allows staff. */
async function underStoredParent(row) {
  const { read: own } = row.sources.demi;
  const cap = await parentCap(row.projectId);
  return ownedWith(row, own, readUnder(own, cap === undefined ? DELETED_CEILING : cap));
}

/** One write's takeover log: `seen` marks the row each try builds on, so only the try that landed decides. */
function takeoverLog() {
  let tookOver = false;
  return {
    seen: (current) => { tookOver = current.sourceSystem !== 'demi'; return current; },
    noted: (written) => {
      if (written.status === 'ok' && tookOver && written.value.sourceSystem === 'demi') {
        logger.info('[CommentPeriod] DEMI write took over an Eagle period', { id: written.value.id, eagleId: written.value.eagleId });
      }
      return written;
    }
  };
}

/**
 * A comment follows its period's read only because this writes it down. Runs on every visibility
 * write, so a staff retry after a failed cascade repairs it.
 */
async function cascadeToComments(period, read) {
  const cascade = await comments.setAclForPeriod(systemAccess(), period.id, read);
  if (cascade.failed > 0) {
    logger.error('[CommentPeriod] comment ACL cascade partially failed',
      { periodId: period.id, comments: cascade.succeeded, commentsFailed: cascade.failed });
    throw new Error('comment period written, but its comments were not fully updated');
  }
  logger.info('[CommentPeriod] comment ACL cascade', { periodId: period.id, comments: cascade.succeeded });
}

/** A loaded period this caller may write, or the refusal. */
async function loadWritable(ctx, id) {
  const existing = await readPeriod(ctx, id);
  if (!existing) return { refusal: { status: 'not-found' } };
  if (existing.sourceSystem === 'engage') {
    logger.warn('[CommentPeriod] staff write refused on an ENGAGE period', { id });
    return { refusal: { status: 'conflict', error: ENGAGE_OWNED } };
  }
  return { existing };
}

/**
 * @param {{access: object, req: object}} ctx
 * @param {object} input the request body
 */
async function create(ctx, input) {
  const checked = checkBody(CREATE_SCHEMA, without(input, ['read']));
  if (checked.status !== 'ok') return checked;
  const { projectId, isPublished = false, ...fields } = checked.value;

  // The caller's access, so a parent they cannot read answers as one DEMI does not hold.
  const cap = await parentCap(projectId, ctx.access);
  if (cap === undefined) return { status: 'invalid', fields: { projectId: 'must name a project' } };
  const own = eagleBaseAcl(isPublished ? PUBLIC_READ : STAFF_READ);
  const read = readUnder(own, cap);
  if (isPublished && !read.includes('public')) return { status: 'conflict', error: ABOVE_PROJECT };

  const id = crypto.randomUUID();
  const actor = actorOf(ctx);
  const now = new Date().toISOString();
  const row = {
    id,
    eagleId: null,
    projectId: String(projectId),
    sourceSystem: 'demi',
    isMet: false,
    metURL: '',
    metURLAdmin: '',
    metBannerImageUrl: '',
    dateStarted: null,
    dateCompleted: null,
    instructions: '',
    informationLabel: '',
    commentTip: '',
    milestone: null,
    openHouses: [],
    relatedDocuments: [],
    ...fields,
    commentIdCount: 0,
    addedBy: actor,
    updatedBy: actor,
    dateAdded: now,
    dateUpdated: now,
    isDeleted: false,
    isPublished: read.includes('public'),
    read,
    sources: { demi: { read: own } }
  };

  // Queued before the check, which can throw after the period has landed.
  const written = await queued(await writeRow({
    ctx,
    repo: commentPeriods,
    existing: null,
    reread: () => commentPeriods.getById(ctx.access, id, projectId),
    build: () => row,
    audit: auditOf('commentPeriod.create', Object.keys(checked.value))
  }), COMMENT_PERIOD);
  if (written.status !== 'ok') return written;
  return { ...written, value: await closeUnderClosedParent(commentPeriods, underStoredParent, written.value) };
}

/**
 * @param {{access: object, req: object}} ctx
 * @param {string} id
 * @param {object} changes any subset of UPDATE_SCHEMA; `read`, `isPublished` and `readLevel` are ignored
 */
async function update(ctx, id, changes) {
  const checked = checkBody(UPDATE_SCHEMA, without(changes, IGNORED_ON_UPDATE), { partial: true });
  if (checked.status !== 'ok') return checked;
  const fields = Object.keys(checked.value);
  if (fields.length === 0) return { status: 'invalid', fields: { body: 'must name at least one field' } };

  const { existing, refusal } = await loadWritable(ctx, id);
  if (refusal) return refusal;

  const refused = refusedWriteKeys(commentPeriods.CONTAINER, checked.value, ctx.access, existing);
  if (refused.length) return notWritable(refused);

  const actor = actorOf(ctx);
  const takeover = takeoverLog();
  return queued(takeover.noted(await writeRow({
    ctx,
    repo: commentPeriods,
    existing,
    reread: () => readPeriod(ctx, id),
    build: async (current) => current && {
      ...await ownedByDemi(takeover.seen(current)), ...checked.value, updatedBy: actor, dateUpdated: new Date().toISOString()
    },
    audit: auditOf('commentPeriod.update', fields)
  })), COMMENT_PERIOD);
}

/**
 * Hard delete, as eagle-api's `findOneAndDelete` (commentperiod.js:376); its comments drop to staff first.
 * A period Eagle holds a copy of is kept as a DEMI-owned `isDeleted` row instead, so sync-out can delete that copy.
 */
async function remove(ctx, id) {
  const { existing, refusal } = await loadWritable(ctx, id);
  if (refusal) return refusal;

  // Comments before the period: a failure here leaves the period in place for the retry.
  await cascadeToComments(existing, DELETED_CEILING);
  const actor = actorOf(ctx);
  const takeover = takeoverLog();
  const written = takeover.noted(await writeRow({
    ctx,
    repo: {
      upsert: async (row, current) => {
        if (row.isDeleted) return commentPeriods.upsert(row, current);
        await commentPeriods.deleteById(row.id, row.projectId, row._etag);
        return row;
      }
    },
    existing,
    reread: () => readPeriod(ctx, id),
    // Decided on the stored row: a sync-out create claim may have stored an eagleId since the load.
    build: async (current) => {
      if (!current || !current.eagleId) return current;
      const owned = await ownedByDemi(takeover.seen(current));
      return {
        ...owned,
        isDeleted: true,
        isPublished: false,
        read: constrainToProject(owned.read, DELETED_CEILING),
        updatedBy: actor,
        dateUpdated: new Date().toISOString()
      };
    },
    audit: auditOf('commentPeriod.delete')
  }));
  if (written.status !== 'ok') return written;
  if (written.value.isDeleted) await queued(written, COMMENT_PERIOD);
  // Again: a project that opened before the period was written opened its comments too. Last, as it can throw.
  await cascadeToComments(existing, DELETED_CEILING);
  return written;
}

/** eagle-api `Actions.publish` and `unPublish` (actions.js:7,31): the period's own `read` and flag only. */
function setPublished(published) {
  const action = published ? 'commentPeriod.publish' : 'commentPeriod.unpublish';
  return async function (ctx, id) {
    const { existing, refusal } = await loadWritable(ctx, id);
    if (refusal) return refusal;

    const own = eagleBaseAcl(published ? PUBLIC_READ : STAFF_READ);
    const actor = actorOf(ctx);
    const takeover = takeoverLog();
    let conflict = null;
    // Queued before the cascade, which can throw after the period has landed.
    const written = await queued(takeover.noted(await writeRow({
      ctx,
      repo: commentPeriods,
      existing,
      reread: () => readPeriod(ctx, id),
      build: async (current) => {
        if (!current) return null;
        // After the period, on every try: a project that closes later patches the period, so this write loses its etag.
        const cap = await parentCap(current.projectId);
        const read = cap === undefined ? null : readUnder(own, cap);
        if (!read) conflict = NO_PROJECT;
        else if (published && !read.includes('public')) conflict = ABOVE_PROJECT;
        return conflict ? null : { ...ownedWith(takeover.seen(current), own, read), updatedBy: actor, dateUpdated: new Date().toISOString() };
      },
      audit: auditOf(action, ['isPublished'])
    })), COMMENT_PERIOD);
    if (conflict) return { status: 'conflict', error: conflict };
    if (written.status === 'ok') await cascadeToComments(written.value, written.value.read);
    return written;
  };
}

module.exports = {
  create,
  update,
  remove,
  publish: setPublished(true),
  unpublish: setPublished(false)
};
