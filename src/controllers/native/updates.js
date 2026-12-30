'use strict';

/**
 * `GET /updates`, `/updates/feed`, `/updates/:id`: below staff sees published rows only. `projectId`
 * holds the project's Eagle id, or its DEMI id when it had none; `project=` takes either and matches both.
 */

const updates = require('../../repositories/updates');
const projects = require('../../repositories/projects');
const notifications = require('../../repositories/notifications');
const { listHandler, getHandler, NO_STORE } = require('../nosql/mirror-reads');
const { indexedKind, INDEX_MAPS } = require('../../search/native-index');
const { resolveAccess } = require('../../helpers/access-sql');
const { nativeCriteria, withProjectNames } = require('../../helpers/native-query');
const { projectsNamed, withOtherIds } = require('../../helpers/update-parent');
const { assertFilterable } = require('../../repositories/_sql');
const { redactAllForAccess } = require('../../vis/redact');
const { serverError } = require('../../helpers/response');
const { toIsoOrNull } = require('../../seed/transform');
const { logger } = require('../../utils/logger');

/** Most rows the feed answers; the compat strip refuses past the same 20 (`TOP_MAX_ROWS` in `controllers/search/params.js`). */
const FEED_MAX_ROWS = 20;

const idsOf = (rows, field) => [...new Set(rows.map(row => row && row[field]).filter(Boolean).map(String))];

/**
 * `projectName`, `projectEagleId` and `notificationName`, each as this caller may see its source; a
 * source the caller cannot read adds nothing.
 */
async function updateParentJoin(access, rows) {
  // A stored `notificationName` is the update's own field and is kept, so a read never rewrites it.
  const unnamed = new Set(rows.filter(row => row && row.projectNotification && !row.notificationName));
  const projectIds = idsOf(rows, 'projectId');
  const notificationIds = idsOf([...unnamed], 'projectNotification');
  if (projectIds.length === 0 && notificationIds.length === 0) return rows;

  // Whole rows, not the id-and-name label: the redactor needs each row's `vis` to honour a dial on `name`.
  const [parents, notificationRows] = await Promise.all([
    projectsNamed(access, projectIds),
    notificationIds.length ? notifications.listByIds(access, notificationIds, { full: true }) : []
  ]);
  const names = new Map(redactAllForAccess('notifications', notificationRows, access)
    .filter(notification => notification.name !== undefined)
    .map(notification => [String(notification.id), notification.name]));
  return withProjectNames(rows, parents).map((row, i) => {
    const name = unnamed.has(rows[i]) ? names.get(String(row.projectNotification)) : undefined;
    return name === undefined ? row : { ...row, notificationName: name };
  });
}

const indexed = indexedKind({ index: 'activities', store: updates.nativeRepository });

// One widened query per request: list and count then hand `indexed` the same `parsed`, which its shared read is keyed on.
const widened = new WeakMap();
async function widen(access, parsed) {
  const filters = { ...parsed.filters, projectId: await withOtherIds(access, parsed.filters.projectId) };
  const query = { ...parsed, filters };
  return { parsed: query, criteria: nativeCriteria(SPEC, query, access).criteria };
}

/** `args` with `project=` matching updates stored under either id of the project. */
async function byEitherId(access, args) {
  const { parsed } = args;
  if (!parsed?.filters?.projectId) return args;
  if (!widened.has(parsed)) widened.set(parsed, widen(access, parsed));
  return { ...args, ...await widened.get(parsed) };
}

const SPEC = Object.freeze({
  entity: 'updates',
  repository: Object.freeze({
    ...indexed,
    list: async (access, args) => indexed.list(access, await byEitherId(access, args)),
    count: async (access, args) => indexed.count(access, await byEitherId(access, args))
  }),
  sortKeys: updates.SORTABLE,
  filters: ['projectId', 'type'],
  aliases: { project: 'projectId' },
  multiValueFilters: ['projectId', 'type'],
  ranges: {
    dateAddedStart: { field: 'dateAdded', op: 'ge' },
    dateAddedEnd: { field: 'dateAdded', op: 'le' }
  },
  presence: { hasDocumentUrl: 'documentUrl' },
  flags: { complianceAndEnforcement: 'complianceAndEnforcement' },
  qFields: INDEX_MAPS.activities.searched,
  searchOptions: INDEX_MAPS.activities.options,
  parentJoin: updateParentJoin,
  notFound: 'Update not found'
});

exports.SPEC = SPEC;
exports.FEED_MAX_ROWS = FEED_MAX_ROWS;
exports.getUpdates = listHandler(SPEC);
exports.getUpdate = getHandler(SPEC);

/** The feed's query, or `{ error }`: `limit` once, `type` any number of times, nothing else. */
function parseFeedQuery(query, access) {
  const { limit: raw, type, ...rest } = query || {};
  const unknown = Object.keys(rest)[0];
  if (unknown) return { error: `unknown parameter: ${unknown}` };

  let limit = updates.TOP_ROWS;
  if (raw !== undefined) {
    if (typeof raw !== 'string' || !/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > FEED_MAX_ROWS) {
      return { error: `limit must be a whole number from 1 to ${FEED_MAX_ROWS}, given once` };
    }
    limit = Number(raw);
  }

  if (type === undefined) return { limit };
  try {
    assertFilterable(SPEC.entity, 'type', access);
  } catch (err) {
    return { error: err.message };
  }
  return { limit, types: [...new Set([].concat(type))] };
}

/**
 * One kind's decision rows as feed rows, `feedDate` from `decisionDate`. A row whose date is hidden
 * or unparseable is dropped, the latter logged: one bad mirrored date must not fail the home page.
 */
function decisionRows(entity, rows, access) {
  const dated = redactAllForAccess(entity, rows, access)
    .map(row => ({ ...row, kind: entity, feedDate: toIsoOrNull(row.decisionDate) }));
  const bad = dated.filter(row => row.decisionDate && !row.feedDate).map(row => String(row.id));
  if (bad.length > 0) logger.warn('[updates] feed dropped decisions with an unparseable decisionDate', { kind: entity, ids: bad });
  return dated.filter(row => row.feedDate);
}

const byFeedDateDesc = (a, b) => (Date.parse(b.feedDate) || 0) - (Date.parse(a.feedDate) || 0);

/**
 * `GET /updates/feed`: pinned updates lead, then updates and decisions by `feedDate`, newest first.
 * Rows keep their own shape plus `kind` and `feedDate`; `type` narrows unpinned updates only.
 */
exports.getFeed = async (req, res) => {
  try {
    const access = resolveAccess(req);
    if (access.authenticated) res.setHeader('cache-control', NO_STORE);

    const { limit, types, error } = parseFeedQuery(req.query, access);
    if (error) return res.status(400).json({ error });

    const now = new Date();
    const [top, projectDecisions, notificationDecisions] = await Promise.all([
      updates.listTop(access, { limit, types }),
      projects.listDecisions(access, { limit, now }),
      notifications.listDecisions(access, { limit, now })
    ]);

    const updateRows = (await updateParentJoin(access, redactAllForAccess(SPEC.entity, top, access)))
      .map(row => ({ ...row, kind: 'updates', feedDate: toIsoOrNull(updates.publishedAt(row)) }));
    // `listTop` answers its pinned rows first; they hold their place, the rest compete on date.
    const pinnedCount = top.filter(row => row.pinned === true).length;
    const rest = [
      ...updateRows.slice(pinnedCount),
      ...decisionRows('projects', projectDecisions, access),
      ...decisionRows('notifications', notificationDecisions, access)
    ].sort(byFeedDateDesc).slice(0, limit - pinnedCount);
    return res.json([...updateRows.slice(0, pinnedCount), ...rest]);
  } catch (err) {
    return serverError(res, err, 'updates feed failed');
  }
};
