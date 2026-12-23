'use strict';

// Read only: lists what the next sync-out send of each owed row would do in Eagle, from a dry run of the sender.
// Run on the devbox before a sync-out switch goes on.

const cosmos = require('../db/cosmos-nosql');
const documents = require('../repositories/documents');
const { EAGLE_OBJECT_ID } = require('../repositories/projects');
const { NOT_DELETED, fetchAll, isDefinedAndNotNull, selectWhere } = require('../repositories/_sql');
const { heldSealed, systemAccess } = require('../helpers/access-sql');
const { imageIds } = require('../domain/update-images');
const { isMintedNative } = require('../merge/project');
const { refId } = require('../seed/transform');
const {
  KINDS, COMMENT, COMMENT_PERIOD, DOCUMENT, NOTIFICATION, ORGANIZATION, PROJECT, UPDATE, kindOf, versionOf
} = require('../sync-out/kinds');
const { consumersOf, RELEASED_BY } = require('../sync-out');
const { withDryRun } = require('../sync-out/dry-run');
const eagle = require('../sync-out/eagle');
const { MIN_GAP_MS } = require('./parity-eagle');
const { replay, changesIn, keptIn, PUBLISHED } = require('./first-send-fields');
const { logger } = require('../utils/logger');

const TAG = '[sync-out first send]';
const WOULD_PUBLISH = 'would-publish';
const WOULD_UNPUBLISH = 'would-unpublish';
const WOULD_CREATE = 'would-create';
const WOULD_CHANGE = 'would-change';
const NO_CHANGE = 'no-change';
const WOULD_HOLD = 'would-hold';
const WOULD_FAIL = 'would-fail';
const WOULD_SKIP = 'would-skip';
const UNREADABLE = 'absent or not readable by the sync-out client';
const CLASSES = [
  WOULD_PUBLISH, WOULD_UNPUBLISH, WOULD_CREATE, WOULD_CHANGE, NO_CHANGE, WOULD_HOLD, WOULD_FAIL, WOULD_SKIP, UNREADABLE
];
const NOT_SENT = Object.freeze({ held: WOULD_HOLD, skipped: WOULD_SKIP, failed: WOULD_FAIL, conflict: WOULD_FAIL });

const USAGE = [
  `usage: node src/scripts/sync-out-first-send.js [--kind <${Object.keys(KINDS).join('|')}>] [--eagle-notification-documents] [--json] [--help]`,
  `Lists, per kind, the rows sync-out still owes Eagle and the documents it would owe on take-over, each in one of: ${CLASSES.join(', ')}.`,
  `A row whose level moves is in ${WOULD_PUBLISH} or ${WOULD_UNPUBLISH}, with its other changes. Sealed documents are only counted.`,
  '--eagle-notification-documents: the deployed eagle-api accepts a notification as a document\'s parent and stores the sent documentSource.',
  'Needs EAGLE_PROTECTED_API_BASE, EAGLE_KC_CLIENT_ID, EAGLE_KC_CLIENT_SECRET, the KEYCLOAK_URL of the same environment, and',
  'EAGLE_ENGAGE_MILESTONE for comment periods. Writes nothing.',
  '--json prints one JSON array, one entry per kind. Exit 0 when every row was checked, 1 when any is in "failed".'
].join('\n');

/** Whether DEMI's row asks for a public Eagle record. */
const ASKS_PUBLIC = Object.freeze({
  [COMMENT]: row => row.eaoStatus === 'Published',
  [COMMENT_PERIOD]: row => !eagle.isDeletedRow(row) && eagle.bodyFor(row, {}).isPublished,
  // `read` is capped while the project is closed; Eagle holds the document's own level.
  [DOCUMENT]: row => row.isDeleted !== true && eagle.isPublic(Array.isArray(row.ownRead) ? row.ownRead : row.read),
  [NOTIFICATION]: row => eagle.isPublic(row.read),
  [ORGANIZATION]: row => eagle.isPublic(row.read),
  [PROJECT]: row => eagle.isPublic(row.read),
  [UPDATE]: row => row.status === PUBLISHED
});

function parseArgs(argv) {
  const args = { kind: null, json: false, help: false, notificationDocuments: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--help') args.help = true;
    else if (a === '--eagle-notification-documents') args.notificationDocuments = true;
    else if (a === '--kind') {
      args.kind = argv[++i] || '';
      if (!Object.hasOwn(KINDS, args.kind)) throw new Error(`${TAG} unknown kind: ${args.kind}\n${USAGE}`);
    } else throw new Error(`${TAG} unknown argument: ${a}\n${USAGE}`);
  }
  return args;
}

/** Documents still Eagle's whose level DEMI holds down: the next staff write takes them over and sends that level. */
const listHeldDocuments = access => fetchAll(documents.CONTAINER, selectWhere({
  access,
  partitionField: documents.PARTITION_FIELD,
  criteria: [isDefinedAndNotNull('levelHeldAt'), NOT_DELETED,
    { clause: "(NOT IS_DEFINED(c.sourceSystem) OR c.sourceSystem != 'demi')", params: [] }],
  select: 'c.id, c.projectId'
}));

/** A taken-over copy whose version was never sent; unlike `listSyncPending` this also finds one at version 0. */
function owesTakenCopy(row) {
  const sent = row.syncOut?.eagle?.sentVersion;
  return Boolean(row.eagleId) && !isMintedNative(row) && !(Number.isInteger(sent) && sent >= versionOf(row));
}

/** Each row as a function reading it in full. The document lists hold a few fields of a row, the others all of it. */
async function candidatesOf(kind) {
  if (kind !== DOCUMENT) {
    const rows = await kindOf(kind).repo.listSyncPending();
    // ENGAGE's periods have checks of their own (reconcile-engage.js).
    return rows.filter(row => kind !== COMMENT_PERIOD || row.sourceSystem === 'demi').map(row => async () => row);
  }
  const access = systemAccess();
  const owned = [...await documents.listSyncPending(), ...(await documents.listOwnedCopies(access)).filter(owesTakenCopy)];
  const held = await listHeldDocuments(access);
  const found = new Map([...held.map(row => [row, true]), ...owned.map(row => [row, false])]
    .map(([row, notTakenOver]) => [JSON.stringify([row.id, row.projectId]), { row, notTakenOver }]));
  return [...found.values()].map(({ row, notTakenOver }) => async () => {
    const stored = await documents.readForWrite(row.id, row.projectId);
    // A held row is judged as the take-over will leave it.
    return stored && notTakenOver ? { ...stored, sourceSystem: 'demi', notTakenOver } : stored;
  });
}

/** One eagle-api record, null when the sync-out client finds none. The error names no part of the answer. */
async function eagleRecord(reader, schema, id) {
  const path = `/search?dataset=Item&_schemaName=${schema}&_id=${encodeURIComponent(id)}`;
  const res = await reader.getJson(path).catch((err) => { throw new Error(`GET ${path}: ${err.name}`); });
  if (!Array.isArray(res.body)) throw new Error(`GET ${path}: HTTP ${res.status}, no record list`);
  return res.body.find(item => String(item?._id) === String(id)) || null;
}

/** The `status` eagle-api stores on a project: the name of its phase's List record. */
async function phaseNameIn(reader, calls) {
  const phase = calls.find(call => call.body?.currentPhaseName)?.body.currentPhaseName;
  if (!phase || !EAGLE_OBJECT_ID.test(phase)) return null;
  const list = await eagleRecord(reader, 'List', phase);
  return list ? list.name : `unsure: the sync-out client finds no List record ${phase}`;
}

const shownIds = update => [...new Set([...imageIds(update), ...(update.attachments || []).filter(Boolean).map(String)])];
const isPinToggle = (before, after) => before.status === PUBLISHED && Boolean(before.pinned) !== Boolean(after.pinned) &&
  shownIds(before).sort().join() === shownIds(after).sort().join();

/**
 * What eagle-api does with an Update's files (`updateRules.nonPublicDocumentIds`, `updateImages`): the ids that make it
 * refuse a published Update, and the form's own images that go public or may go private with it.
 */
async function updateFiles(reader, { before, after }) {
  const publishing = after.status === PUBLISHED;
  const [was, images] = [imageIds(before), imageIds(after)];
  const shown = publishing ? shownIds(after) : [];
  const released = publishing ? was.filter(id => !images.includes(id)) : [...new Set([...was, ...images])];
  const docs = new Map();
  for (const id of new Set([...shown, ...released])) docs.set(id, await eagleRecord(reader, 'Document', id) || {});
  const isOpen = id => eagle.isPublic(docs.get(id).read);
  const isFormImage = id => docs.get(id).documentSource === documents.UPDATE_SOURCE;
  const publishes = shown.filter(id => images.includes(id) && isFormImage(id) && !isOpen(id) &&
    refId(docs.get(id).project) === refId(after.project));
  return {
    publishes,
    releases: released.filter(id => isFormImage(id) && isOpen(id)),
    refused: isPinToggle(before, after) ? []
      : shown.filter(id => docs.get(id).isDeleted === true || (!isOpen(id) && !publishes.includes(id)))
  };
}

/** Why eagle-api refuses a send the dry run let through, else null. */
function refusalOf(kind, record, state, files) {
  if (kind === PROJECT && record && !record[record.currentLegislationYear]) return 'the Eagle project has no block for its current Act';
  if (state.badIds.length) return `not an Eagle id: ${[...new Set(state.badIds)].join(', ')}`;
  if (files.refused.length) return `eagle-api answers 400: not public in Eagle, or not found there: document ${files.refused.join(', ')}`;
  return null;
}

/** What a send moves beside its own record. */
async function sideEffectsOf(kind, row, result, { state, files, changes }) {
  const { created, calls, nrsKeys } = result;
  const record = result.live?.record;
  const effects = [];
  const add = (applies, effect, ids) => applies && effects.push({ effect, ...(ids ? { ids } : {}) });
  add(files.publishes.length, 'private Update images become public', files.publishes);
  add(files.releases.length, 'public Update images become private unless another published Update shows them', files.releases);
  add(state.deleted && record, 'Eagle deletes the record for good');
  add(kind === ORGANIZATION && created && calls.some(call => call.path.endsWith('/unpublish')),
    'the organization is public from the create until the unpublish call after it');
  add(kind === ORGANIZATION && !created && changes.name, 'orgName changes on the users of the organization');
  add(kind === COMMENT && created, 'the Eagle period\'s comment counter goes up by one', [state.after.period]);
  add(nrsKeys.length, 'the file is copied to NRS when NRS lacks it');
  add(kind === PROJECT && record && row.currentLegislationYear && row.currentLegislationYear !== record.currentLegislationYear,
    `the send writes Eagle's ${record?.currentLegislationYear} block while DEMI's row is under ${row.currentLegislationYear}`);
  const queued = [];
  for (const [heldKind, list] of RELEASED_BY[kind] || []) queued.push(...(await list(row)).map(held => `${heldKind} ${held.id}`));
  add(queued.length, 'sync-out then queues the pending rows that name this one', queued);
  return effects;
}

/** The eagle-api fields of a document that DEMI holds empty, named by the sender's own field map. */
const emptyFieldsOf = (kind, row) => (kind !== DOCUMENT ? [] : Object.keys(consumersOf(DOCUMENT)[0].bodyFor(
  Object.fromEntries(Object.keys(row).filter(field => !row[field]).map(field => [field, 'empty'])))));

const levelName = isPublic => (isPublic ? 'public' : 'staff only');
const unlessEmpty = (name, value) => (Object.keys(value).length ? { [name]: value } : {});

/** What `calls` do to Eagle: `refused` with the reason, else the level before and after and the `details` to list. */
async function effectOf(reader, kind, row, result, calls, isPrivate) {
  const record = result.live?.record;
  const state = replay(kind, record, calls, {
    phaseName: kind === PROJECT ? await phaseNameIn(reader, calls) : null, documentSource: result.after?.documentSource
  });
  const files = kind === UPDATE ? await updateFiles(reader, state) : { publishes: [], releases: [], refused: [] };
  const refused = refusalOf(kind, record, state, files);
  if (refused) return { refused };
  const changes = changesIn(state, isPrivate);
  const [before, after] = [state.before, state.deleted ? {} : state.after].map(({ read }) => eagle.isPublic(read));
  const asked = ASKS_PUBLIC[kind](row);
  return {
    before,
    after,
    details: {
      level: levelName(after),
      // Expected only for a comment whose status eagle-api does not know; on any other kind it is a sender fault.
      ...(asked !== after ? { levelNotSent: `DEMI asks for ${levelName(asked)}, Eagle stays ${levelName(after)}` } : {}),
      ...unlessEmpty('changes', changes),
      ...unlessEmpty('eagleKeeps', keptIn(state, isPrivate, emptyFieldsOf(kind, row))),
      ...unlessEmpty('sideEffects', await sideEffectsOf(kind, row, result, { state, files, changes }))
    }
  };
}

/** The class and details of a row the dry run answered, Eagle's own refusals included. */
async function classOf(reader, kind, row, result, isPrivate) {
  const landed = result.calls.filter(call => call.status === 200);
  const effect = landed.length ? await effectOf(reader, kind, row, result, landed, isPrivate) : {};
  if (effect.refused) return [WOULD_FAIL, { reason: effect.refused }];
  const notSent = NOT_SENT[result.status];
  if (notSent) {
    return [notSent, {
      ...(result.waiting.length ? { waitsFor: result.waiting } : {}),
      reason: result.reason || (result.waiting.length ? 'waits for records not in Eagle' : 'the sender gives no reason'),
      ...(effect.details ? { doneBeforeFailure: { ...effect.details, ...(result.created ? { created: true } : {}) } } : {})
    }];
  }
  const { before, after, details = {} } = effect;
  if (result.created) return [WOULD_CREATE, details];
  if (before !== after) return [after ? WOULD_PUBLISH : WOULD_UNPUBLISH, details];
  return [details.changes || details.sideEffects ? WOULD_CHANGE : NO_CHANGE, details];
}

/** Eagle showed no record under an id it should hold; a minted id whose create was never recorded is expected to be free. */
const isUnreadable = (row, { live }) => Boolean(row.eagleId) && live?.record === null && live.eagleId === String(row.eagleId) &&
  !(isMintedNative(row) && !Number.isInteger(row.syncOut.eagle.sentVersion));

const entryOf = (row, isPrivate) => {
  const name = isPrivate ? null : row.name || row.headline || row.displayName;
  return {
    id: String(row.id),
    ...(row.eagleId ? { eagleId: String(row.eagleId) } : {}),
    ...(row.projectId ? { projectId: String(row.projectId) } : {}),
    ...(name ? { name } : {}),
    ...(row.isDeleted === true ? { deleted: true } : {}),
    ...(documents.isScanCleared(row) ? {} : { scanStatus: row.scanStatus }),
    ...(row.levelHeldAt ? { levelHeldAt: row.levelHeldAt } : {}),
    ...(row.notTakenOver ? { notTakenOver: true } : {})
  };
};

/** `[class, entry]` of one row. */
async function checkRow({ reader, send }, kind, row) {
  // A comment attachment's file name and title can hold the commenter's name.
  let isPrivate = kind === COMMENT || row.documentSource === 'COMMENT';
  try {
    const result = await send(kind, row);
    isPrivate ||= kind === DOCUMENT && result.live?.record?.documentSource === 'COMMENT';
    const entry = entryOf(row, isPrivate);
    if (result.status === 'unchecked') return ['failed', { ...entry, error: result.reason }];
    const [name, details] = await classOf(reader, kind, row, result, isPrivate);
    if (!isUnreadable(row, result)) return [name, { ...entry, ...details }];
    // No write landed on a hidden record, so what was sent is shown without Eagle's old values.
    const missed = result.calls.filter(call => call.status === 404 && call.body);
    const sends = details.changes || !missed.length ? {}
      : changesIn(replay(kind, null, missed, { phaseName: await phaseNameIn(reader, missed) }), isPrivate);
    return [UNREADABLE, { ...entry, demiLevel: levelName(ASKS_PUBLIC[kind](row)), ifAbsent: name, ...details, ...unlessEmpty('sends', sends) }];
  } catch (err) {
    return ['failed', { ...entryOf(row, isPrivate), error: isPrivate ? err.name : err.message }];
  }
}

async function checkKind(ctx, kind, candidates) {
  const report = {
    kind, checked: 0, ...(kind === DOCUMENT ? { sealed: 0 } : {}), ...Object.fromEntries(CLASSES.map(name => [name, []])), failed: []
  };
  for (const read of candidates) {
    let row;
    try {
      row = await read();
    } catch (err) {
      report.checked++;
      report.failed.push({ error: `a row could not be read back (${err.name} ${err.code ?? ''}); not named, it may be sealed` });
      continue;
    }
    if (!row) continue;
    if (kind === DOCUMENT && heldSealed(row)) {
      report.sealed++;
      continue;
    }
    const [name, entry] = await checkRow(ctx, kind, row);
    report.checked++;
    report[name].push(entry);
  }
  return report;
}

/** `reports` with the DEMI and Eagle ids of sealed documents replaced: an Update or comment can name one it waits for or shows. */
async function withoutSealedIds(reports) {
  let text = JSON.stringify(reports);
  const { sealed } = await documents.listSeedKeptIds();
  const idsOf = row => [row.id, row.eagleId].filter(Boolean).map(String);
  for (const named of sealed.filter(row => idsOf(row).some(id => text.includes(id)))) {
    if (heldSealed(await documents.readForWrite(named.id))) idsOf(named).forEach((id) => { text = text.replaceAll(id, '[sealed]'); });
  }
  return JSON.parse(text);
}

/** `get` with at most one request per MIN_GAP_MS, the token request included. */
function paced(get, { now, sleep }) {
  let next = 0;
  return async (...request) => {
    const wait = next - now();
    next = Math.max(next, now()) + MIN_GAP_MS;
    if (wait > 0) await sleep(wait);
    return get(...request);
  };
}

function logReport(report) {
  const lists = [...CLASSES, 'failed'];
  const sealed = report.sealed === undefined ? '' : ` sealed=${report.sealed}`;
  logger.info(`${TAG} ${report.kind}: checked=${report.checked}${sealed} ${lists.map(name => `${name}=${report[name].length}`).join(', ')}`);
  for (const name of lists) {
    for (const entry of report[name]) logger.info(`${TAG} ${report.kind} ${name}: ${JSON.stringify(entry)}`);
  }
}

/** Resolves to the exit code. `deps` is a test seam. */
async function run({ kind, json, notificationDocuments = false }, deps = {}) {
  const d = {
    // Taken now: the dry run replaces the global one, and this one must not go through it twice.
    fetch: globalThis.fetch,
    now: Date.now,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    connect: () => cosmos.initCosmosClient(),
    write: line => process.stdout.write(`${line}\n`),
    ...deps
  };
  const get = paced(d.fetch, d);
  const reader = eagle.eagleReader(get);
  // Without it config.js falls back to the dev realm, whose token no other environment takes.
  const missing = [...(reader.missing || []), ...(process.env.KEYCLOAK_URL?.trim() ? [] : ['KEYCLOAK_URL'])];
  if (missing.length) {
    logger.error(`${TAG} ${missing.join(', ')} not set, nothing read`);
    return 1;
  }
  d.connect();
  const candidates = [];
  for (const name of kind ? [kind] : Object.keys(KINDS)) candidates.push([name, await candidatesOf(name)]);
  const reports = await withoutSealedIds(await withDryRun({ fetch: get, notificationDocuments }, async ({ send }) => {
    const done = [];
    for (const [name, rows] of candidates) done.push(await checkKind({ reader, send }, name, rows));
    return done;
  }));
  if (json) d.write(JSON.stringify(reports));
  else reports.forEach(logReport);
  const failed = reports.reduce((sum, report) => sum + report.failed.length, 0);
  if (failed) logger.error(`${TAG} ${failed} row(s) not checked, listed under "failed"`);
  return failed ? 1 : 0;
}

module.exports = {
  parseArgs, run, WOULD_PUBLISH, WOULD_UNPUBLISH, WOULD_CREATE, WOULD_CHANGE, NO_CHANGE, WOULD_HOLD, WOULD_FAIL, WOULD_SKIP, UNREADABLE
};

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
