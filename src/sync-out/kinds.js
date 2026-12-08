'use strict';

// A kind is `{ repo, consumers }`: the repository the worker re-reads and etag-writes a row through, and consumer
// names in `./index.js`. Each kind's reconcile hook lives in `./reconcile.js`.

const commentPeriods = require('../repositories/comment-periods');
const comments = require('../repositories/comments');
const documents = require('../repositories/documents');
const lists = require('../repositories/lists');
const notifications = require('../repositories/notifications');
const projects = require('../repositories/projects');
const updates = require('../repositories/updates');

const COMMENT = 'comment';
const COMMENT_PERIOD = 'commentPeriod';
const DOCUMENT = 'document';
const NOTIFICATION = 'notification';
const ORGANIZATION = 'organization';
const PROJECT = 'project';
const UPDATE = 'update';

// No pins kind: no client still reads pins from eagle-api (docs/eagle-api-port.md, Pins, Sync-out).
const KINDS = Object.freeze({
  // Eagle's POST numbers a comment from the period's `commentIdCount` and the echo copies it onto the DEMI row
  // (controllers/nosql/comment.js); until then DEMI's own number can repeat one Eagle gave another comment.
  [COMMENT]: Object.freeze({
    // Partitioned on periodId, which a message does not carry, so the read is by id alone.
    repo: Object.freeze({
      readForWrite: (id) => comments.readForWrite(id),
      listSyncPending: () => comments.listSyncPending(),
      upsert: (item, existing) => comments.upsert(item, existing)
    }),
    consumers: Object.freeze(['eagle'])
  }),
  // eagle-api's comment POST takes the period's `commentIdCount`, and comment reads gate on the period
  // (helpers/parentRead.js).
  [COMMENT_PERIOD]: Object.freeze({
    repo: commentPeriods,
    consumers: Object.freeze(['eagle'])
  }),
  // NRPTI and BCMI import documents from eagle-api's `/api/public/search`, which reads Eagle's copy; DEMI takes an
  // Eagle row over on a staff write, so its edits reach Eagle only through this kind.
  [DOCUMENT]: Object.freeze({
    // Called through the module, so a stub on the repository reaches the engine. The plain upsert never reads `_etag`.
    repo: Object.freeze({
      readForWrite: (id, projectId) => documents.readForWrite(id, projectId),
      listSyncPending: () => documents.listSyncPending(),
      upsert: (item, existing) => documents.upsertForSync(item, existing)
    }),
    consumers: Object.freeze(['eagle'])
  }),
  // ENGAGE met-api reads eagle-api `/projectNotification/:id` until the EN slice, and eagle-api's
  // recentActivity aggregate looks up projectNotification.
  [NOTIFICATION]: Object.freeze({
    repo: Object.freeze({
      readForWrite: (id) => notifications.readForWrite(id),
      listSyncPending: () => notifications.listSyncPending(),
      upsert: (item, existing) => notifications.upsert(item, existing)
    }),
    consumers: Object.freeze(['eagle'])
  }),
  // A project's proponent and an organization's parentCompany are sent by Eagle id, and eagle-api's project reads
  // join `proponent` to the organization (helpers/aggregators.js).
  [ORGANIZATION]: Object.freeze({
    // `lists` is partitioned on kind, so the read names it; a message's null projectId would miss the row.
    repo: Object.freeze({
      readForWrite: (id) => lists.readForWrite(id, lists.KINDS.ORGANIZATION),
      listSyncPending: () => lists.listSyncPending(lists.KINDS.ORGANIZATION),
      upsert: (item, existing) => lists.upsert(item, existing)
    }),
    consumers: Object.freeze(['eagle'])
  }),
  // NRPTI and BCMI read eagle-api's `/api/public/project/<id>`, and the document kind's feature call reads the
  // parent project (document.js featureDocument counts featured documents per project).
  [PROJECT]: Object.freeze({
    repo: Object.freeze({
      readForWrite: (id) => projects.readForWrite(id),
      listSyncPending: () => projects.listSyncPending(),
      // Guarded on the stored row's etag, so two deliveries cannot both take the create claim.
      upsert: (item, existing) => projects.upsert(item, { etag: existing._etag })
    }),
    consumers: Object.freeze(['eagle'])
  }),
  // eagle-api's `/public/recentActivity` serves Updates from Eagle's own copy until F5.
  [UPDATE]: Object.freeze({
    repo: Object.freeze({
      readForWrite: (id) => updates.readForWrite(id),
      listSyncPending: () => updates.listSyncPending(),
      upsert: (item, existing) => updates.upsert(item, existing)
    }),
    consumers: Object.freeze(['eagle'])
  })
});

/** The kind of a message that names none: messages queued before kinds existed were all comment periods. */
const DEFAULT_KIND = COMMENT_PERIOD;

/** A row's `syncVersion`, 0 for a row that has none. Every kind's rows carry it. */
const versionOf = (row) => (row && Number.isInteger(row.syncVersion) ? row.syncVersion : 0);

/** The `syncVersion` a write over `current` stores: one past it, 1 for a create. */
const nextSyncVersion = (current) => versionOf(current) + 1;

/** The registered kind `name`; throws for any other name. */
function kindOf(name) {
  if (!Object.hasOwn(KINDS, name)) throw new Error(`sync-out has no kind named ${name}`);
  return KINDS[name];
}

module.exports = {
  KINDS, COMMENT, COMMENT_PERIOD, DOCUMENT, NOTIFICATION, ORGANIZATION, PROJECT, UPDATE, DEFAULT_KIND, kindOf, versionOf, nextSyncVersion
};
