'use strict';

// Read only: lists the rows whose next sync-out send would publish or unpublish a record Eagle already holds.
// Run on the devbox before a sync-out switch goes on.

const cosmos = require('../db/cosmos-nosql');
const documents = require('../repositories/documents');
const { NOT_DELETED, fetchAll, isDefinedAndNotNull, selectWhere } = require('../repositories/_sql');
const { systemAccess } = require('../helpers/access-sql');
const { isMintedNative } = require('../merge/project');
const {
  KINDS, COMMENT, COMMENT_PERIOD, DOCUMENT, NOTIFICATION, ORGANIZATION, PROJECT, UPDATE, kindOf, versionOf
} = require('../sync-out/kinds');
const { consumersOf } = require('../sync-out');
const eagle = require('../sync-out/eagle');
const { MIN_GAP_MS } = require('./parity-eagle');
const { logger } = require('../utils/logger');

const TAG = '[sync-out first send]';
const WOULD_PUBLISH = 'would-publish';
const WOULD_UNPUBLISH = 'would-unpublish';
const UNREADABLE = 'absent or not readable by the sync-out client';
const CLASSES = [WOULD_PUBLISH, WOULD_UNPUBLISH, UNREADABLE];

const USAGE = [
  `usage: node src/scripts/sync-out-first-send.js [--kind <${Object.keys(KINDS).join('|')}>] [--json] [--help]`,
  `Lists, per kind, the rows sync-out still owes Eagle and the documents it would owe on take-over, as ${CLASSES.map(c => `"${c}"`).join(', ')}.`,
  'Needs EAGLE_PROTECTED_API_BASE, EAGLE_KC_CLIENT_ID and EAGLE_KC_CLIENT_SECRET. Writes nothing.',
  '--json prints one JSON array, one entry per kind. Exit 0 when every row was checked, 1 otherwise.'
].join('\n');

const isDemi = row => row.sourceSystem === 'demi';
const eagleCopyOf = row => row.sources?.eagle;
const readIsPublic = row => eagle.isPublic(row.read);
const recordAt = route => id => `${route}/${encodeURIComponent(id)}`;
// eagle-api has PUT but no GET on `/recentActivity/:id` and `/projectNotification/:id`.
const itemOf = schema => id => `/search?dataset=Item&_schemaName=${schema}&_id=${encodeURIComponent(id)}`;

const wantedBy = kind => row => consumersOf(kind).some(consumer => consumer.wants(row));

// The consumer skips a project whose legislation year moved, so its level never reaches Eagle.
const yearMoved = (row) => {
  const eagleYear = eagleCopyOf(row)?.currentLegislationYear;
  return Boolean(row.currentLegislationYear && eagleYear) && row.currentLegislationYear !== eagleYear;
};

/** Per kind: the eagle-api GET of one record, the level the consumer sends, and the rows it sends. */
const CHECKS = Object.freeze({
  [COMMENT]: { path: recordAt('/comment'), published: row => row.eaoStatus === 'Published', sends: wantedBy(COMMENT) },
  [COMMENT_PERIOD]: {
    path: recordAt('/commentperiod'),
    published: row => !eagle.isDeletedRow(row) && eagle.bodyFor(row, {}).isPublished,
    // Not `wants`: for a period it also needs the native switch, which is off when this runs.
    sends: row => isDemi(row) && documents.isScanCleared(row)
  },
  [DOCUMENT]: {
    path: recordAt('/document'),
    // `read` is capped while the project is closed; Eagle holds the document's own level.
    published: row => row.isDeleted !== true && eagle.isPublic(Array.isArray(row.ownRead) ? row.ownRead : row.read),
    sends: wantedBy(DOCUMENT)
  },
  [NOTIFICATION]: { path: itemOf('ProjectNotification'), published: readIsPublic, sends: wantedBy(NOTIFICATION) },
  [ORGANIZATION]: { path: recordAt('/organization'), published: readIsPublic, sends: wantedBy(ORGANIZATION) },
  [PROJECT]: {
    path: recordAt('/project'), published: readIsPublic, sends: row => wantedBy(PROJECT)(row) && !yearMoved(row)
  },
  [UPDATE]: { path: itemOf('RecentActivity'), published: row => row.status === 'published', sends: wantedBy(UPDATE) }
});

function parseArgs(argv) {
  const args = { kind: null, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--help') args.help = true;
    else if (a === '--kind') {
      args.kind = argv[++i] || '';
      if (!Object.hasOwn(CHECKS, args.kind)) throw new Error(`${TAG} unknown kind: ${args.kind}\n${USAGE}`);
    } else throw new Error(`${TAG} unknown argument: ${a}\n${USAGE}`);
  }
  return args;
}

// No `sources`: on a row Eagle owns, Eagle's level moves without DEMI's raw copy, so the GET decides.
const HELD_FIELDS = ['id', 'projectId', 'eagleId', 'read', 'ownRead', 'scanStatus', 'levelHeldAt', 'syncVersion', 'syncOut'];

/** Documents still Eagle's whose level DEMI holds down: the next staff write takes them over and sends that level. */
const listHeldDocuments = access => fetchAll(documents.CONTAINER, selectWhere({
  access,
  partitionField: documents.PARTITION_FIELD,
  criteria: [isDefinedAndNotNull('levelHeldAt'), NOT_DELETED,
    { clause: "(NOT IS_DEFINED(c.sourceSystem) OR c.sourceSystem != 'demi')", params: [] }],
  select: HELD_FIELDS.map(field => `c.${field}`).join(', ')
}));

async function candidatesOf(kind) {
  if (kind !== DOCUMENT) return kindOf(kind).repo.listSyncPending();
  const access = systemAccess();
  const owned = await documents.listOwnedCopies(access);
  const held = await listHeldDocuments(access);
  // Neither read selects `sourceSystem`; a held row is judged as the take-over will leave it.
  return [...owned, ...held.map(row => ({ ...row, notTakenOver: true }))].map(row => ({ ...row, sourceSystem: 'demi' }));
}

/**
 * True when Eagle made the record and sync-out has not sent the row's version; a record DEMI created has no prior copy.
 * A row not taken over counts whatever it sent: a release keeps `sentVersion`, and the take-over raises the version.
 */
function owesEagleRecord(row) {
  const sent = row.syncOut?.eagle?.sentVersion;
  const isSent = !row.notTakenOver && Number.isInteger(sent) && sent >= versionOf(row);
  return Boolean(row.eagleId) && !isMintedNative(row) && !isSent;
}

/** Whether Eagle's copy is public: the raw copy on the row, else one GET; null when the GET returns no record. */
async function eaglePublic(reader, check, row) {
  const copy = eagleCopyOf(row);
  // A copy marked deleted is the last one Eagle held, not what it holds.
  if (Array.isArray(copy?.read) && copy.isDeleted !== true) return eagle.isPublic(copy.read);
  const path = check.path(String(row.eagleId));
  const res = await reader.getJson(path);
  if (res.status === 404) return null;
  if (!Array.isArray(res.body)) throw new Error(`eagle-api GET ${path}: HTTP ${res.status}, no record list`);
  const record = res.body.find(item => String(item?._id) === String(row.eagleId));
  return record ? eagle.isPublic(record.read) : null;
}

const entryOf = row => ({
  id: String(row.id),
  eagleId: String(row.eagleId),
  ...(row.projectId ? { projectId: String(row.projectId) } : {}),
  ...(row.name || row.headline ? { name: row.name || row.headline } : {}),
  ...(row.isDeleted === true ? { deleted: true } : {}),
  ...(row.levelHeldAt ? { levelHeldAt: row.levelHeldAt } : {}),
  ...(row.notTakenOver ? { notTakenOver: true } : {})
});

async function checkKind(kind, reader) {
  const check = CHECKS[kind];
  const rows = (await candidatesOf(kind)).filter(row => owesEagleRecord(row) && check.sends(row));
  const report = { kind, checked: rows.length, ...Object.fromEntries(CLASSES.map(name => [name, []])), failed: [] };
  for (const row of rows) {
    try {
      const before = await eaglePublic(reader, check, row);
      const after = check.published(row);
      if (before === null) report[UNREADABLE].push(entryOf(row));
      else if (before !== after) report[after ? WOULD_PUBLISH : WOULD_UNPUBLISH].push(entryOf(row));
    } catch (err) {
      report.failed.push({ ...entryOf(row), error: err.message });
    }
  }
  return report;
}

/** `get` with at most one request per MIN_GAP_MS, the token request included. */
function paced(get, { now, sleep }) {
  let next = 0;
  return async (...request) => {
    const wait = next - now();
    if (wait > 0) await sleep(wait);
    next = now() + MIN_GAP_MS;
    return get(...request);
  };
}

function logReport(report) {
  const lists = [...CLASSES, 'failed'];
  logger.info(`${TAG} ${report.kind}: checked=${report.checked} ${lists.map(name => `${name}=${report[name].length}`).join(', ')}`);
  for (const name of lists) {
    for (const entry of report[name]) logger.info(`${TAG} ${report.kind} ${name}: ${JSON.stringify(entry)}`);
  }
}

/** Resolves to the exit code. `deps` is a test seam. */
async function run({ kind, json }, deps = {}) {
  const d = {
    fetch: (...request) => fetch(...request),
    now: Date.now,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    connect: () => cosmos.initCosmosClient(),
    write: line => process.stdout.write(`${line}\n`),
    ...deps
  };
  const reader = eagle.eagleReader(paced(d.fetch, d));
  if (reader.missing) {
    logger.error(`${TAG} ${reader.missing.join(', ')} not set, nothing read`);
    return 1;
  }
  d.connect();
  const reports = [];
  for (const name of kind ? [kind] : Object.keys(CHECKS)) reports.push(await checkKind(name, reader));
  if (json) d.write(JSON.stringify(reports));
  else reports.forEach(logReport);
  const failed = reports.reduce((sum, report) => sum + report.failed.length, 0);
  if (failed) logger.error(`${TAG} ${failed} row(s) not checked: the Eagle read failed`);
  return failed ? 1 : 0;
}

module.exports = { parseArgs, run, WOULD_PUBLISH, WOULD_UNPUBLISH, UNREADABLE };

if (require.main === module) {
  (async () => {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      logger.info(USAGE);
      return 0;
    }
    return run(args);
  })().then((code) => { process.exitCode = code; }, (err) => {
    logger.error(`${TAG} ${err.stack || err.message}`);
    process.exitCode = 1;
  });
}
