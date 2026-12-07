'use strict';

// Re-copy from `sources.eagle` the fields DEMI stopped taking from Eagle pushes, on rows staff never wrote in DEMI.
// Usage: --since <ISO> [--live --ids-file <file>]; each file line is a reviewed dry-run `copy` line minus its prefix.

const fs = require('fs');
const { isDeepStrictEqual } = require('node:util');
const config = require('../config');
const monitor = require('../azure/monitor');
const projects = require('../repositories/projects');
const lists = require('../repositories/lists');
const { systemAccess } = require('../helpers/access-sql');
const { eagleBaseAcl } = require('../helpers/eagle-acl');
const {
  hasValue, isDemiOwnedProject, isNativeProject, isEagleOnlyProjectId, eagleOnlyProjectId
} = require('../merge/project');
const { EXTENSION_LIST_FIELDS, CAC_FIELDS, STAFF_EDITED_AT } = require('../ownership/project');
const { logger } = require('../utils/logger');

const TAG = '[recopy-eagle-fields]';

const PROJECT_LIST_FIELDS = [...EXTENSION_LIST_FIELDS, 'pinsRead', 'pinsHistory'];

// Machine writes from Eagle and Track, the very updates being re-copied, and reads, which change nothing.
const NOT_STAFF_ACTIONS = ['project.push', 'organization.push'];
const STAFF_TARGETS_KQL =
  " | where TargetType in ('project', 'organization') and isnotempty(TargetId)" +
  ` | where Action !in (${NOT_STAFF_ACTIONS.map(a => `'${a}'`).join(', ')})` +
  " and not(Action endswith '.read') and not(Action endswith '.list')" +
  ' | distinct TargetType, TargetId';

function parseArgs(argv) {
  const args = { live: false, since: null, idsFile: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--live') args.live = true;
    else if (a === '--since') args.since = argv[++i];
    else if (a === '--ids-file') args.idsFile = argv[++i];
    else throw new Error(`${TAG} unknown argument: ${a}`);
  }
  if (!args.since || !Number.isFinite(Date.parse(args.since))) {
    throw new Error(`${TAG} --since <ISO date> is required: the day DEMI v0.261.2 reached the environment`);
  }
  if (args.live !== Boolean(args.idsFile)) throw new Error(`${TAG} --live and --ids-file go together`);
  return args;
}

/** Reviewed `<key> <changes JSON>` lines, as key to changes; blank lines and `#` comments skipped. */
function parseIds(text) {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  return new Map(lines.map((line) => {
    const space = line.indexOf(' ');
    try {
      return [line.slice(0, space), JSON.parse(line.slice(space + 1))];
    } catch (err) {
      throw new Error(`${TAG} ids file line needs the reviewed changes JSON: ${line}`, { cause: err });
    }
  }));
}

const keyOf = (kind, id) => `${kind}:${id}`;

/**
 * Audit targets staff touched in DEMI over the window, as `kind:id` keys, plus the window's DEMI row count.
 * A failed read or an empty window throws: either way the audit trail cannot vouch that a row is unedited.
 */
async function staffTouched(monitorApi, timespan) {
  const { workspaceId, table } = monitorApi.auditSource();
  let counted, targets;
  try {
    [counted, targets] = await Promise.all([
      monitorApi.queryLogs(workspaceId, `${table} | summarize n = count()`, timespan),
      monitorApi.queryLogs(workspaceId, `${table}${STAFF_TARGETS_KQL}`, timespan)
    ]);
  } catch (err) {
    throw new Error(`${TAG} audit read failed, nothing copied: ${err.message}`, { cause: err });
  }
  const total = (counted[0] && counted[0].n) || 0;
  if (!total) throw new Error(`${TAG} no DEMI audit rows in ${timespan}; the audit read sees nothing, nothing copied`);
  return { total, keys: new Set(targets.map(row => keyOf(row.TargetType, row.TargetId))) };
}

/** Eagle stores pins as ObjectIds or populated objects; DEMI stores the id strings. */
const pinIds = (pins) => pins.map(pin => (pin !== null && typeof pin === 'object' ? pin._id : pin))
  .filter(id => typeof id === 'string' && id !== '');

/** `{field: eagleValue}` for each field Eagle sent, or `doubt` naming a field whose Eagle value has the wrong shape. */
function projectEagleValues(eagle) {
  const values = {};
  const doubt = [];
  const arrayField = (field, map = v => [...v]) => {
    if (eagle[field] === undefined) return;
    if (Array.isArray(eagle[field])) values[field] = map(eagle[field]);
    else doubt.push(field);
  };
  arrayField('pins', pinIds);
  PROJECT_LIST_FIELDS.forEach(field => arrayField(field));
  for (const field of CAC_FIELDS) {
    if (eagle[field] !== undefined) values[field] = eagle[field];
  }
  return { values, doubt };
}

function organizationEagleValues(eagle) {
  if (eagle.read === undefined) return { values: {}, doubt: [] };
  if (!Array.isArray(eagle.read)) return { values: {}, doubt: ['read'] };
  const read = eagleBaseAcl(eagle.read);
  return { values: { read, isPublished: read.includes('public') }, doubt: [] };
}

const stamped = (v) => (v !== null && typeof v === 'object' ? Object.keys(v).length > 0 : hasValue(v));

/**
 * Every id the row's audit rows may name. A relinked Track row keeps its twin's `eagleId`, and the twin
 * (`eagle-<eagleId>`, or one `foldedInto` it) held the staff edits the fold carried over.
 */
function auditIds(kind, row, foldedFrom) {
  const ids = [row.id, ...(foldedFrom.get(String(row.id)) || [])];
  if (kind === 'project' && hasValue(row.eagleId)) ids.push(eagleOnlyProjectId(String(row.eagleId)));
  return ids;
}

/** Why DEMI must keep this row: every staff-write trace it carries. */
function staffReasons(kind, row, { touched, foldedFrom }) {
  const reasons = [];
  if (kind === 'project' && isDemiOwnedProject(row)) reasons.push('demiOwnedAt');
  if (kind === 'project' && stamped(row[STAFF_EDITED_AT])) reasons.push(STAFF_EDITED_AT);
  if (kind === 'organization' && row.sourceSystem === 'demi') reasons.push("sourceSystem 'demi'");
  if (typeof row.syncVersion === 'number' && row.syncVersion > 0) reasons.push('syncVersion');
  if (auditIds(kind, row, foldedFrom).some(id => touched.has(keyOf(kind, id)))) reasons.push('audit event');
  return reasons;
}

/** Rows the Eagle copy speaks for; a native row Eagle never mirrored has nothing to re-copy. */
function inScope(kind, row) {
  if (row.sources && row.sources.eagle) return true;
  if (kind === 'organization') return row.sourceSystem !== 'demi';
  return !isNativeProject(row) && (hasValue(row.eagleId) || isEagleOnlyProjectId(row.id));
}

/**
 * One row's verdict: `copy` (with `changes`), `kept` (staff wrote it), `listed` (no Eagle copy or a doubtful one),
 * `same` or `out`. Any doubt lists the row; only a clean, unedited, differing row is copied.
 */
function judge(kind, row, audit) {
  if (!inScope(kind, row)) return { verdict: 'out' };
  const eagle = row.sources && row.sources.eagle;
  const reasons = staffReasons(kind, row, audit);
  if (!eagle || typeof eagle !== 'object') return { verdict: 'listed', reasons: ['no sources.eagle', ...reasons] };

  const { values, doubt } = kind === 'project' ? projectEagleValues(eagle) : organizationEagleValues(eagle);
  const changes = {};
  for (const [field, to] of Object.entries(values)) {
    if (!isDeepStrictEqual(row[field], to)) changes[field] = { from: row[field] ?? null, to };
  }
  if (doubt.length) return { verdict: 'listed', reasons: [`Eagle value not a list: ${doubt.join(', ')}`, ...reasons], changes };
  if (!Object.keys(changes).length) return { verdict: 'same' };
  if (reasons.length) return { verdict: 'kept', reasons, changes };
  return { verdict: 'copy', changes };
}

/** Writes one copy through the repository's etag-guarded write; a row that moved since the read fails, not overwrites. */
async function applyCopy(repos, kind, row, changes) {
  const values = Object.fromEntries(Object.entries(changes).map(([field, { to }]) => [field, to]));
  if (kind === 'project') {
    return repos.projects.upsert({ ...row, ...values, updatedAt: new Date().toISOString() }, { etag: row._etag });
  }
  return repos.lists.upsert({ ...row, ...values }, row);
}

function summaryLine(s) {
  return `${TAG} mode=${s.mode} auditRows=${s.auditRows} copy=${s.copy} kept=${s.kept} listed=${s.listed} ` +
    `same=${s.same} written=${s.written} failed=${s.failed} unmatched=${s.unmatched}`;
}

/** Logs every row it does not find `same`, and returns the copies by key. */
function judgeAll(projectRows, orgRows, touched, summary) {
  const foldedFrom = new Map();
  for (const { id, foldedInto } of projectRows) {
    if (foldedInto) foldedFrom.set(String(foldedInto), [...(foldedFrom.get(String(foldedInto)) || []), id]);
  }
  const copies = new Map();
  for (const [kind, rows] of [['project', projectRows], ['organization', orgRows]]) {
    for (const row of rows) {
      const { verdict, reasons, changes } = judge(kind, row, { touched, foldedFrom });
      if (verdict === 'out') continue;
      summary[verdict]++;
      if (verdict === 'same') continue;
      const key = keyOf(kind, row.id);
      if (verdict === 'copy') copies.set(key, { kind, row, changes });
      // The prior value is in the line, so the dry-run output kept with the run is the undo record.
      logger.info(`${TAG} ${verdict} ${key}${reasons ? ` (${reasons.join('; ')})` : ''}` +
        `${changes ? ` ${JSON.stringify(changes)}` : ''}`);
    }
  }
  return copies;
}

/**
 * Writes each reviewed key this run still judges a copy with the reviewed values. Anything else is reported, never
 * written: an edit can land after the dry run, or reach the audit table late.
 */
async function applyReviewed(repos, ids, copies, summary) {
  for (const [key, reviewed] of ids) {
    const entry = copies.get(key);
    if (!entry || !isDeepStrictEqual(reviewed, JSON.parse(JSON.stringify(entry.changes)))) {
      summary.unmatched++;
      logger.warn(`${TAG} ${key} ${entry ? 'changed since the review' : 'is not a copy on this run'}; not written`);
      continue;
    }
    try {
      await applyCopy(repos, entry.kind, entry.row, entry.changes);
      summary.written++;
      logger.info(`${TAG} written ${key}`);
    } catch (err) {
      summary.failed++;
      logger.error(`${TAG} FAILED ${key}: ${err.message}`);
    }
  }
}

/**
 * @param {string[]} argv
 * @param {object} [deps] test seam: {monitor, projects, lists, readFile, now}
 */
async function recopyEagleFields(argv = [], deps = {}) {
  const args = parseArgs(argv);
  // Checked before any read: without the live leg the audit trail misses every edit since the repoint.
  if (!config.analyticsWorkspaceCustomerId) {
    throw new Error(`${TAG} ANALYTICS_WORKSPACE_CUSTOMER_ID is not set; nothing read, nothing copied`);
  }
  const repos = { projects: deps.projects || projects, lists: deps.lists || lists };
  const ids = args.live ? parseIds((deps.readFile || (f => fs.readFileSync(f, 'utf8')))(args.idsFile)) : null;
  if (ids && !ids.size) throw new Error(`${TAG} ${args.idsFile} names no ids`);

  const timespan = `${new Date(args.since).toISOString()}/${(deps.now || new Date()).toISOString()}`;
  const touched = await staffTouched(deps.monitor || monitor, timespan);

  // systemAccess(): a scoped read skips the rows it cannot see, and those would never be judged.
  const access = systemAccess();
  const { items: projectRows } = await repos.projects.listVisible(access, {});
  const orgRows = await repos.lists.listEveryOfKind(repos.lists.KINDS.ORGANIZATION, access);

  const summary = {
    mode: args.live ? 'live' : 'dry-run', auditRows: touched.total,
    copy: 0, kept: 0, listed: 0, same: 0, written: 0, failed: 0, unmatched: 0
  };
  const copies = judgeAll(projectRows, orgRows, touched.keys, summary);
  if (ids) await applyReviewed(repos, ids, copies, summary);

  logger.info(summaryLine(summary));
  return summary;
}

function exitCodeFor(summary) {
  return summary.failed > 0 || summary.unmatched > 0 ? 1 : 0;
}

module.exports = { recopyEagleFields, exitCodeFor };

if (require.main === module) {
  recopyEagleFields(process.argv.slice(2))
    .then(summary => process.exit(exitCodeFor(summary)))
    .catch((err) => {
      logger.error(err.message);
      process.exit(1);
    });
}
