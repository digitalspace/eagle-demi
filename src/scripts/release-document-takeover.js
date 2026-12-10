'use strict';

/**
 * Hands documents DEMI took over back to Eagle, keeping every access level Eagle cannot hold.
 * eagle-api's `demi-repush.js` then rebuilds each row from `<prefix>.ids`. Runs on the devbox via `demi-run`.
 */

const fs = require('node:fs');
const util = require('node:util');
const documents = require('../repositories/documents');
const { stampParentFieldsPending } = require('../domain/documents');
const { systemAccess, levelOfRead, sameAccess } = require('../helpers/access-sql');
const { eagleBaseAcl, unplacedRead } = require('../helpers/eagle-acl');
const { logger } = require('../utils/logger');

const TAG = '[release-takeover]';
const RESTAMP = 'node src/scripts/backfill-chunk-parent-fields.js --live --pending';
const USAGE = [
  'usage: node src/scripts/release-document-takeover.js [--live --out <prefix>]',
  '       node src/scripts/release-document-takeover.js --verify --release-file <prefix>.release.json',
  'Dry run unless --live, which writes <prefix>.ids and <prefix>.release.json; neither may exist yet.',
  `A released row whose access narrowed still has chunks to re-stamp. After --live, run: ${RESTAMP}`,
  '--verify, after the re-push, lists released rows Eagle has not pushed and held rows whose level changed.',
  'Exit 0 when done, 1 when --verify lists a row, 2 on an error.'
].join('\n');

const LISTED = Object.freeze({
  SEALED: 'kept: sealed',
  DELETED_IN_DEMI: 'kept: deleted in DEMI',
  NOT_SENT: 'refused: not sent',
  NO_ECHO: 'refused: no echo yet',
  LEVEL_DIFFERS: 'refused: Eagle level differs',
  CHANGED: 'refused: row changed during the run',
  DELETED_IN_EAGLE: 'released: deleted in Eagle',
  RELEASED: 'released',
  HELD_TAKEDOWN: 'released: hold kept (takedown)',
  HELD_TEAM: 'released: hold kept (team)',
  HELD_IDIR: 'released: hold kept (idir)'
});

const RELEASE_HOLD_REASON = 'release: level Eagle cannot hold';

/** Send state in `syncOut.eagle`. The stripped `published` and `featured` describe an earlier send and must not outlive the take-over. */
const SEND_STATE = Object.freeze([
  'published', 'featured', 'status', 'claim', 'claimedAt', 'error', 'failedAt', 'failedVersion', 'eagleDeleted'
]);

function parseArgs(argv) {
  const { values } = util.parseArgs({
    args: argv,
    options: {
      live: { type: 'boolean', default: false },
      out: { type: 'string' },
      verify: { type: 'boolean', default: false },
      'release-file': { type: 'string' },
      help: { type: 'boolean', default: false }
    }
  });
  const args = { live: values.live, out: values.out, verify: values.verify, releaseFile: values['release-file'], help: values.help };
  if (args.help) return args;
  if (args.live && !args.out) throw new Error('--live needs --out <prefix>');
  if (args.verify !== Boolean(args.releaseFile)) throw new Error('--verify and --release-file go together');
  if (args.verify && (args.live || args.out)) throw new Error('--verify takes neither --live nor --out');
  return args;
}

const eagleOutOf = row => (row.syncOut && row.syncOut.eagle) || {};
const ownReadOf = row => (Array.isArray(row.ownRead) ? row.ownRead : row.read);

/** An Eagle document's own row. One DEMI created holds a minted or stray Eagle id and is never released. */
function isEagleCopy(row) {
  const out = eagleOutOf(row);
  return String(row.id) === String(row.eagleId) && !out.mintedId && !Object.hasOwn(out, 'strayEagleId');
}

function releasedRow(row, changes = {}) {
  const { sources: _sources, ...kept } = row;
  const eagle = Object.fromEntries(Object.entries(eagleOutOf(row)).filter(([field]) => !SEND_STATE.includes(field)));
  return { ...kept, ...changes, sourceSystem: 'eagle', syncOut: { ...row.syncOut, eagle } };
}

function releasedAsDeleted(row) {
  const read = documents.constrainToProject(row.read, documents.DELETED_CEILING);
  const ownRead = documents.constrainToProject(ownReadOf(row), documents.DELETED_CEILING);
  return releasedRow(row, { isDeleted: true, read, ownRead, isPublished: read.includes('public') });
}

/** How a row is listed and, when it may go back to Eagle, the `row` to store. The first match wins. */
function judge(row, releasedAt) {
  const own = ownReadOf(row);
  const level = levelOfRead(own);
  const out = eagleOutOf(row);
  const eagleDeleted = out.eagleDeleted === true;

  if (level === 0 || levelOfRead(row.read) === 0) return { listed: LISTED.SEALED };
  if (row.isDeleted === true && !eagleDeleted) return { listed: LISTED.DELETED_IN_DEMI };
  if (out.status === 'creating' || !Number.isInteger(out.sentVersion) || out.sentVersion !== row.syncVersion) {
    return { listed: LISTED.NOT_SENT };
  }
  if (!row.sources || !row.sources.eagle) return { listed: LISTED.NO_ECHO };
  if (eagleDeleted) return { listed: LISTED.DELETED_IN_EAGLE, row: releasedAsDeleted(row) };

  // By level, not token: a public read also holds `idir`, and Eagle can hold that one.
  const team = level === 1 && Array.isArray(own) && own.includes('team');
  if (team || level === 3) {
    const hold = row.levelHeldAt ? {} : { levelHeldAt: releasedAt, levelHeldReason: RELEASE_HOLD_REASON };
    return team
      ? { listed: LISTED.HELD_TEAM, row: releasedRow(row, hold) }
      : { listed: LISTED.HELD_IDIR, row: releasedRow(row, { ...hold, levelThreeReleasedAt: releasedAt }) };
  }
  return judgeOnEagleCopy(row, own, level);
}

/** `judge` for a row at a level Eagle can hold, by Eagle's copy. */
function judgeOnEagleCopy(row, own, level) {
  const eagleRead = eagleBaseAcl(row.sources.eagle.read);
  const heldStaff = level === 2 && Boolean(row.levelHeldAt);
  const adminHold = Boolean(row.levelHeldAt) && documents.EAGLE_ADMIN_HOLD_REASONS.includes(row.levelHeldReason);
  // Eagle's unpublish keeps old project roles, a read with no level. A held staff row still goes back:
  // an eagle-admin hold when Eagle's copy is not above staff, a takedown because the re-push keeps its level.
  const fits = heldStaff && adminHold
    ? levelOfRead(eagleRead) <= 2
    : sameAccess(own, eagleRead) || (heldStaff && unplacedRead(eagleRead));
  if (!fits) return { listed: LISTED.LEVEL_DIFFERS };
  if (!row.levelHeldAt) return { listed: LISTED.RELEASED, row: releasedRow(row) };
  if (adminHold) return { listed: LISTED.RELEASED, row: releasedRow(row, { levelHeldAt: null, levelHeldReason: null }) };
  return { listed: LISTED.HELD_TAKEDOWN, row: releasedRow(row) };
}

function holdOutcome(before, after) {
  if (after.levelHeldAt) return 'kept';
  return before.levelHeldAt ? 'dropped' : 'none';
}

/** The two output files, written after each release: a later run cannot list a released row, so a crash must not lose it. */
function openOutput(prefix) {
  const idsPath = `${prefix}.ids`;
  const releasePath = `${prefix}.release.json`;
  const entries = [];
  // `wx`: reusing a prefix would drop the earlier run's ids.
  fs.writeFileSync(idsPath, '', { flag: 'wx' });
  fs.writeFileSync(releasePath, '[]\n', { flag: 'wx' });
  return (entry) => {
    entries.push(entry);
    if (entry.listed !== LISTED.DELETED_IN_EAGLE) fs.appendFileSync(idsPath, `${entry.id}\n`);
    fs.writeFileSync(`${releasePath}.tmp`, `${JSON.stringify(entries, null, 2)}\n`);
    fs.renameSync(`${releasePath}.tmp`, releasePath);
  };
}

/** False when the row moved since it was read. Any other error stops the run: the write may have landed. */
async function store(row, etag) {
  try {
    await documents.upsert(row, { etag });
    return true;
  } catch (err) {
    if (err.code === 412) return false;
    throw new Error(`write of ${row.id} not confirmed; if its sourceSystem is now eagle, re-push it by hand: ${err.message}`,
      { cause: err });
  }
}

/** Judge one listed row from a fresh read and, when `live`, store it. */
async function releaseOne({ id, projectId }, live) {
  const current = await documents.readStored(id, projectId);
  if (!current || current.sourceSystem !== 'demi' || !isEagleCopy(current)) return { listed: LISTED.CHANGED };
  const releasedAt = new Date().toISOString();
  const { listed, row: judged } = judge(current, releasedAt);
  if (!judged) return { listed };
  // In the same write as the moved `read`, so a run that stops here still leaves the stale chunks findable.
  const owed = stampParentFieldsPending(current, judged);
  const row = owed || judged;
  if (live && !await store(row, current._etag)) return { listed: LISTED.CHANGED };
  return {
    listed,
    owed: Boolean(owed),
    entry: {
      id: String(row.id), projectId: String(row.projectId), listed,
      ownRead: ownReadOf(row), read: row.read, hold: holdOutcome(current, row), releasedAt
    }
  };
}

/** Resolves to the row ids per listed class. */
async function run({ live = false, out } = {}) {
  const record = live ? openOutput(out) : () => {};
  const mode = live ? 'live' : 'dry run';
  const report = {};
  const copies = (await documents.listOwnedCopies(systemAccess())).filter(isEagleCopy);
  let restamps = 0;
  for (const copy of copies) {
    const { listed, entry, owed } = await releaseOne(copy, live);
    if (owed) restamps++;
    logger.info(`${TAG} ${mode}: ${copy.id} ${listed}`, { id: copy.id, projectId: copy.projectId, listed, hold: entry?.hold });
    if (entry) record(entry);
    (report[listed] ||= []).push(String(copy.id));
  }
  const counts = Object.fromEntries(Object.entries(report).map(([listed, ids]) => [listed, ids.length]));
  logger.info(`${TAG} ${mode}: ${copies.length} taken-over document(s) ${JSON.stringify(counts)}`);
  if (live && restamps > 0) logger.warn(`${TAG} ${restamps} released row(s) have chunks to re-stamp, run: ${RESTAMP}`);
  return report;
}

function problemsOf(entry, row) {
  if (!row) return [`not found under project ${entry.projectId}`];
  const problems = [];
  const pushed = row.eaglePushedAt >= Date.parse(entry.releasedAt);
  if (!pushed && entry.listed !== LISTED.DELETED_IN_EAGLE) problems.push('not re-pushed since the release');
  // `read` may also sit at the project cap it had when released; only `ownRead` is the document's own level.
  const held = sameAccess(ownReadOf(row), entry.ownRead) &&
    [entry.ownRead, entry.read].some(read => sameAccess(row.read, read));
  if (entry.hold === 'kept' && !held) problems.push('held level changed');
  return problems;
}

/** Resolves to `{ id, problems }` per released row that is not as the release and re-push should leave it. */
async function verify({ releaseFile }) {
  const entries = JSON.parse(fs.readFileSync(releaseFile, 'utf8'));
  const found = [];
  for (const entry of entries) {
    const problems = problemsOf(entry, await documents.readStored(entry.id, entry.projectId));
    logger[problems.length ? 'warn' : 'info'](`${TAG} verify: ${entry.id} ${problems.join('; ') || 'ok'}`,
      { id: entry.id, projectId: entry.projectId, problems });
    if (problems.length) found.push({ id: entry.id, problems });
  }
  logger.info(`${TAG} verify: ${entries.length} released row(s), ${found.length} with a problem`);
  return found;
}

module.exports = { LISTED, parseArgs, run, verify };

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    logger.info(USAGE);
    return 0;
  }
  require('../db/cosmos-nosql').initCosmosClient();
  if (args.verify) return (await verify(args)).length > 0 ? 1 : 0;
  await run(args);
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    logger.error(`${TAG} ${err.message}`, { error: err.message, stack: err.stack });
    process.exitCode = 2;
  });
}
