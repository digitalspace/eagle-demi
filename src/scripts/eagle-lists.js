'use strict';

// The `List` half of the `lists` container. eagle-api has no List write controller, so the backfill
// writes and removes them: /demi/runbooks/public-read-backfill/ "Repair Lists after an eagle-api migration".

const fs = require('fs');

const listsRepo = require('../repositories/lists');
const documentsRepo = require('../repositories/documents');
const commentPeriodsRepo = require('../repositories/comment-periods');
const projectsRepo = require('../repositories/projects');
const { fetchAll } = require('../repositories/_sql');
const { CHUNK_PARENT_LIST_REFS } = require('../repositories/chunks');
const { CATALOG_YEARS } = require('../domain/phase-catalog');
const { upsertWithRetry } = require('../domain/eagle-push');
const { eagleBaseAcl } = require('../seed/transform');
const { systemAccess } = require('../helpers/access-sql');
const auditHelpers = require('../utils/audit');
const { surplusOf, surplusCeiling, reconcileLogPath } = require('./seed-nosql');
const { logger } = require('../utils/logger');

// A List item has no parent, so its own read[] is the whole ACL.
function mirrorListItem(eagleId, doc, read, existing) {
  return {
    id: eagleId,
    eagleId,
    kind: listsRepo.KINDS.LIST,
    sourceSystem: 'eagle',

    name: doc.name || '',
    type: doc.type || '',
    item: doc.item || '',
    legislation: doc.legislation ?? null,
    listOrder: doc.listOrder ?? null,

    isPublished: read.includes('public'),
    read,
    sources: { ...(existing && existing.sources), eagle: doc }
  };
}

/** The `List` half of the `lists` container, written the way every mirror writes. */
function mirrorList(eagleId, doc, repo = listsRepo) {
  const read = eagleBaseAcl(doc.read);
  return upsertWithRetry(
    repo,
    (current) => mirrorListItem(eagleId, doc, read, current),
    () => repo.readForWrite(eagleId, repo.KINDS.LIST)
  );
}

/** Eagle's List-id fields, filtered in Cosmos. Every other holder is read whole and walked. */
const FIELD_SCANS = [
  [documentsRepo.CONTAINER, CHUNK_PARENT_LIST_REFS],
  [commentPeriodsRepo.CONTAINER, ['milestone']]
];
// `works` by name: works.js keeps a closed caller list (test/repositories/works.test.js).
const WHOLE_SCANS = [projectsRepo.CONTAINER, 'works'];

/** Why the fetch cannot prove it saw every List, or null. */
function refusalOf(counts, fetch) {
  if (counts.errors > 0) return `${counts.errors} List rows failed to mirror`;
  if (!fetch || typeof fetch.total !== 'number') return 'eagle-api sent no List total';
  if (fetch.count === 0) return 'eagle-api returned no Lists';
  return null;
}

/** Stored Eagle List rows the fetch did not produce. Rows DEMI made, or with no eagleId, are only counted. */
async function listPruneCandidates(fetchedIds, repo = listsRepo) {
  const rows = await repo.listEveryOfKind(repo.KINDS.LIST, systemAccess());
  const eagle = rows.filter(row => row.kind === repo.KINDS.LIST && row.eagleId && row.sourceSystem === 'eagle');
  return {
    inDemi: rows.length,
    notEagle: rows.length - eagle.length,
    candidates: surplusOf(eagle, row => String(row.eagleId), fetchedIds)
  };
}

/** Every string in `value`, keys included, that `wanted` holds. */
function idsIn(value, wanted, found = new Set()) {
  if (typeof value === 'string') {
    if (wanted.has(value)) found.add(value);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (wanted.has(key)) found.add(key);
      idsIn(child, wanted, found);
    }
  }
  return found;
}

/**
 * Per id, the number of stored rows in each container that still name it.
 * @returns {Promise<Map<string, object>>} id -> `{ [container]: rows }`; an unnamed id is absent
 */
async function listReferences(ids, { repo = listsRepo, readAll = fetchAll } = {}) {
  const wanted = new Set(ids.map(String));
  const refs = new Map();
  const note = (found, where) => {
    for (const id of found) {
      const by = refs.get(id) || {};
      by[where] = (by[where] || 0) + 1;
      refs.set(id, by);
    }
  };

  const parameters = [{ name: '@ids', value: [...wanted] }];
  for (const [container, fields] of FIELD_SCANS) {
    const rows = await readAll(container, {
      query: `SELECT ${fields.map(f => `c.${f}`).join(', ')} FROM c ` +
        `WHERE ${fields.map(f => `ARRAY_CONTAINS(@ids, c.${f})`).join(' OR ')}`,
      parameters
    });
    for (const row of rows) note(new Set(fields.map(f => String(row[f])).filter(id => wanted.has(id))), container);
  }
  for (const container of WHOLE_SCANS) {
    for (const row of await readAll(container, { query: 'SELECT * FROM c', parameters: [] })) {
      note(idsIn(row, wanted), container);
    }
  }
  for (const year of CATALOG_YEARS) note(idsIn(await repo.readCatalog(year), wanted), 'phaseCatalog');
  note(idsIn(await repo.readWorksCatalog(), wanted), 'worksCatalog');
  return refs;
}

/** Deletes one row under the etag it was read at. Logged first: restore is an upsert, so a logged row that stays is harmless. */
async function removeRow(row, result, { repo, audit, fd }) {
  fs.writeSync(fd, `${JSON.stringify(row)}\n`);
  try {
    if (!await repo.deleteById(row.id, repo.KINDS.LIST, row._etag)) {
      result.skipped++;
      return;
    }
  } catch (err) {
    result.failed.push(row.id);
    logger.error(`[backfill] lists prune ${row.id}`, { error: err.message });
    return;
  }
  result.removed.push(row.id);
  audit.auditEvent(null, {
    action: 'list.delete', targetType: 'list', targetId: row.id, detail: { source: 'seed-public-reads prune' }
  });
}

/**
 * Removes stored Eagle List rows the fetch did not produce. Refuses, reading nothing, when the fetch
 * cannot prove it saw every List; a row other data still names is held, never removed.
 *
 * @param {Set}    fetchedIds  every List id the fetch produced, `--since` or not
 * @param {object} fetch       `{count, total}` from `fetchAllPages`
 * @param {object} [deps]      test seam: `repo`, `readAll`, `audit`, `logPath`
 */
async function pruneLists({ fetchedIds, fetch, counts, live, deps = {} }) {
  const { repo = listsRepo, readAll = fetchAll, audit = auditHelpers } = deps;
  const result = {
    inDemi: null, notInSource: [], notEagle: 0, [live ? 'removed' : 'wouldRemove']: [], skipped: 0, failed: [],
    held: [], refused: refusalOf(counts, fetch), log: null
  };
  if (result.refused) return result;

  const { inDemi, notEagle, candidates } = await listPruneCandidates(fetchedIds, repo);
  Object.assign(result, { inDemi, notEagle, notInSource: candidates.map(row => row.id) });
  const ceiling = surplusCeiling(inDemi);
  if (candidates.length > ceiling) {
    result.refused = `${candidates.length} rows not in the source, above the ceiling of ${ceiling}`;
    return result;
  }
  if (!candidates.length) return result;

  const refs = await listReferences(candidates.map(row => row.eagleId), { repo, readAll });
  const removable = [];
  for (const row of candidates) {
    const held = refs.get(String(row.eagleId));
    if (held) result.held.push({ id: row.id, name: row.name, refs: held });
    else removable.push(row);
  }
  if (!live) {
    result.wouldRemove = removable.map(row => row.id);
    return result;
  }
  if (!removable.length) return result;

  result.log = deps.logPath || reconcileLogPath(new Date().toISOString());
  // Opened before the first delete: an unwritable log must stop the run while every row still exists.
  const fd = fs.openSync(result.log, 'a');
  try {
    for (const row of removable) await removeRow(row, result, { repo, audit, fd });
  } finally {
    fs.closeSync(fd);
  }
  return result;
}

/** A live prune that refused, held a row or failed a delete leaves rows owed: the stage is not done. */
const pruneOwed = (prune, live) =>
  Boolean(prune) && live && Boolean(prune.refused || prune.held.length || prune.failed.length);

function pruneLine(prune, live) {
  const gone = live ? `removed=${prune.removed.length}` : `would-remove=${prune.wouldRemove.length}`;
  return `[backfill] lists prune: inDemi=${prune.inDemi} notInSource=${prune.notInSource.length} ${gone} ` +
    `skipped=${prune.skipped} failed=${prune.failed.length} held=${prune.held.length} ` +
    `refused=${prune.refused || 'no'}`;
}

module.exports = {
  mirrorListItem,
  mirrorList,
  listPruneCandidates,
  listReferences,
  pruneLists,
  pruneOwed,
  pruneLine
};
