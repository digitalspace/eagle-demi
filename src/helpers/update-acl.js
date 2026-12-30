'use strict';

// A project's Updates' ACLs by the push's own rule (`update-parent:updateRead`). Not `cascadeAcl`:
// its ladder-token rewrite would widen an Update, and it patches one partition; `updates` is on `/id`.

const cosmos = require('../db/cosmos-nosql');
const updates = require('../repositories/updates');
const notifications = require('../repositories/notifications');
const projects = require('../repositories/projects');
const updateParent = require('./update-parent');
const { patchInPasses } = require('./acl-cascade');
const images = require('../domain/update-images');
const { heldSealed } = require('./access-sql');
const { logger } = require('../utils/logger');

const NOTHING = Object.freeze({ succeeded: 0, failed: 0, failedIds: [], rows: [] });

/** The Updates filed under one project id, as the cascade derives from them. */
async function readRows(parentId) {
  const { items } = await cosmos.query(updates.CONTAINER, {
    // `status` and `active` too: a row with no read (`update-parent:inheritsParentRead`) follows the project.
    query: 'SELECT c.id, c._etag, c.read, c.sealedAt, c.sources.eagle.read AS eagleRead, ' +
      'c.sources.eagle.status AS eagleStatus, c.sources.eagle.active AS eagleActive, ' +
      'c.sourceSystem, c.sources.demi.read AS demiRead, c.sources.demi.status AS demiStatus, ' +
      'c.featuredImage, c.images ' +
      'FROM c WHERE c.projectId = @projectId',
    parameters: [{ name: '@projectId', value: parentId }]
  }, {});
  // A row DEMI sealed keeps its seal, as a push does (`domain/eagle-push:keepSeal`); one an Eagle push
  // sealed is re-derived like any other.
  return items.filter(row => !heldSealed(row));
}

/** One row's ACL under the project, with what `publishOpenedImages` needs from the same read. */
function deriveRow(row, projectRead) {
  // A row DEMI created has no Eagle copy; its own read and status are in `sources.demi` (domain/updates.js).
  const source = row.sourceSystem === 'demi'
    ? { read: row.demiRead, status: row.demiStatus }
    : { read: row.eagleRead, status: row.eagleStatus, active: row.eagleActive };
  const read = updateParent.updateRead(source, { read: projectRead });
  return {
    id: String(row.id), read, isPublished: read.includes('public'),
    sourceSystem: row.sourceSystem, featuredImage: row.featuredImage, images: row.images
  };
}

/**
 * `updates.projectId` holds either id of the project (`updates.SCOPE_FIELD`), so both are cascaded.
 * @param {string}   [projectEagleId]
 * @param {string[]} projectRead  the project's new ACL
 * @param {string}   [projectId]  the project's DEMI id
 * @returns {Promise<{succeeded: number, failed: number, failedIds: string[], rows: Array}>} as `patchInPasses`
 */
async function setAclForProject(projectEagleId, projectRead, projectId) {
  if (!Array.isArray(projectRead) || projectRead.length === 0) {
    throw new TypeError('[update-acl] requires a non-empty read[] ACL');
  }
  const parentIds = [projectEagleId, projectId].filter(Boolean).map(String);
  if (parentIds.length === 0) return NOTHING;
  // The parent gate's cached rows hold this project's old read.
  updates.forgetParents();

  const results = [];
  for (const parentId of parentIds) results.push(await cascadeUnder(parentId, projectRead));
  return {
    succeeded: results.reduce((sum, r) => sum + r.succeeded, 0),
    failed: results.reduce((sum, r) => sum + r.failed, 0),
    failedIds: results.flatMap(r => r.failedIds),
    rows: results.flatMap(r => r.rows)
  };
}

async function cascadeUnder(parentId, projectRead) {
  // A notification wins an id a Track project shares (`parent-admit:pickParent`); its Updates do
  // not follow the project. Unfiltered: a sealed notification still holds its id.
  if (await notifications.readForWrite(parentId)) return NOTHING;

  const result = await patchInPasses(updates.CONTAINER, {
    readRows: () => readRows(parentId),
    derive: row => deriveRow(row, projectRead),
    patchOf: ({ id, read, isPublished }) => ({
      partitionKey: id,
      operations: [
        { op: 'set', path: '/read', value: read },
        { op: 'set', path: '/isPublished', value: isPublished },
        // The parent moved, so an announce the parent gate skipped is due again (`notifySkippedAt`).
        { op: 'set', path: '/notifySkippedAt', value: null },
        { op: 'set', path: '/notifySkipReason', value: null }
      ]
    }),
    scope: { parentId }
  });

  logger.debug('[update-acl] updates re-derived under project', {
    parentId, succeeded: result.succeeded, failed: result.failed
  });
  await publishOpenedImages(parentId, result);
  return result;
}

/**
 * A DEMI update the cascade left public shows its uploads, as publishing would; never throws.
 * The reverse needs nothing here: `documents.setAclForProject` caps them.
 */
async function publishOpenedImages(parentId, { rows, failedIds }) {
  const opened = rows.filter(row => row.sourceSystem === 'demi' && row.isPublished && !failedIds.includes(row.id) &&
    images.imageIds(row).length > 0);
  if (opened.length === 0) return;
  let parent;
  try {
    parent = await updateParent.readParent(parentId);
  } catch (err) {
    logger.error('[update-acl] images of an opened update not published', { parentId, error: err.message, stack: err.stack });
    return;
  }
  for (const row of opened) await publishImages(parentId, row, parent);
}

async function publishImages(parentId, row, parent) {
  const ctx = { req: null };
  const { id } = row;
  // Both may have closed since they were read; `publishFor` asks after its image read.
  const stillOpen = async () => {
    const project = parent && await projects.readForWrite(parent.id);
    if (!updateParent.isPublicParent(project)) return false;
    const showing = await updates.listShowingDocuments(images.imageIds(row));
    if (showing.some(update => String(update.id) === id)) return true;
    logger.info('[update-acl] update no longer published, its images left as they are', { parentId, id });
    return false;
  };
  // Every image until `publishFor` names the ones it moved: when it throws, any of them may be public.
  let written = images.imageIds(row);
  try {
    written = (await images.publishFor(ctx, row, parent && parent.id, stillOpen)).map(doc => String(doc.id));
  } catch (err) {
    // publishFor already logged the stack.
    logger.error('[update-acl] images of an opened update not published', { parentId, id, error: err.message });
  }
  // An archive after `stillOpen` found these still private and left them, so their etags could not stop the publish.
  await images.release(ctx, written, id);
}

module.exports = { setAclForProject };
