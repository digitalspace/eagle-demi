'use strict';

/**
 * Sets parked pdf-title rows whose live file is the verified titled file to `titled`, as the worker would.
 * Dry run unless `--live`. Usage: /demi/documents/pdf-titles/ "Restore one document". Runs on the devbox via `demi-run`.
 */

const util = require('node:util');
const config = require('../config');
const documents = require('../repositories/documents');
const storage = require('../storage');
const { inspect, finish, originalFor, PUT_SKEW_MS } = require('../controllers/nosql/pdf-title');
const { pdfTitleFor } = require('../helpers/file-name');
const { logger } = require('../utils/logger');

const TAG = '[clear-parked-title]';
const USAGE = [
  'usage: STORAGE_BACKEND=<minio|azure> node src/scripts/clear-parked-title.js --project <id> --ids <id,id> [--live]',
  'Dry run unless --live. STORAGE_BACKEND must be the backend the API uses.',
  'Exit 0 when every id is cleared (or would be), 1 when one is refused or its backup is left, 2 on an error.'
].join('\n');

const CLEARED = Object.freeze(['would clear', 'cleared']);

function parseArgs(argv) {
  const { values } = util.parseArgs({
    args: argv,
    options: {
      project: { type: 'string' },
      ids: { type: 'string' },
      live: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false }
    }
  });
  if (values.help) return { help: true };
  const ids = String(values.ids || '').split(',').map(id => id.trim()).filter(Boolean);
  if (!values.project || ids.length === 0) throw new Error('--project <id> and --ids <id,id> are required');
  return { project: values.project, ids, live: values.live };
}

/** Why this row is not a parked row the script may clear, or null. */
function refusalOf(row) {
  if (!row) return 'not-found';
  const record = row.pdfTitle || {};
  if (record.lease) return 'lease-held';
  if (record.status !== 'needs-review' || !record.inFlight) return 'not-parked';
  if (record.inFlight.refusal) return 'refusal-recorded';
  // Negated so a missing or unreadable expiry counts as open.
  if (!(Date.now() >= Date.parse(record.inFlight.putExpiresAt) + PUT_SKEW_MS)) return 'put-window-open';
  if (!originalFor(row)) return 'no-original';
  return null;
}

/** Null when the stored object is the verified titled file, else why not. */
async function checkOf(row, standIn) {
  try {
    const verdict = await inspect(row, standIn);
    if (verdict.kind === 'good') return null;
    return verdict.kind === 'source' ? 'store-holds-source' : verdict.reason;
  } catch (err) {
    return `check-failed: ${err.message}`;
  }
}

/** The outcome for one id: `would clear`, `cleared`, `backup-left` or `refused: <reason>`. */
async function clearOne(id, project, live) {
  const row = await documents.readForWrite(id, project);
  // The lease `lease()` would issue today: the same title and the type it records for a PDF.
  const standIn = row && { mode: 'title', title: pdfTitleFor(row), contentType: 'application/pdf' };
  const refused = refusalOf(row) || await checkOf(row, standIn);
  if (refused) return `refused: ${refused}`;
  if (!live) return 'would clear';

  const { inFlight } = row.pdfTitle;
  try {
    await finish(row, { id: row.id, s3Key: row.s3Key, by: 'clear-parked-title' }, standIn);
  } catch (err) {
    if (err.code === 412) return 'refused: row-changed';
    throw err;
  }
  const backup = await storage.statObject(inFlight.backupKey);
  return backup && backup.versionId === inFlight.backupVersionId ? 'backup-left' : 'cleared';
}

/** Resolves to the outcome per id. */
async function run({ project, ids, live = false }) {
  const mode = live ? 'live' : 'dry run';
  const outcomes = {};
  for (const id of ids) {
    const outcome = await clearOne(id, project, live);
    outcomes[id] = outcome;
    logger[CLEARED.includes(outcome) ? 'info' : 'warn'](`${TAG} ${mode}: ${id} ${outcome}`, { id, projectId: project, outcome });
  }
  const counts = {};
  for (const outcome of Object.values(outcomes)) counts[outcome] = (counts[outcome] || 0) + 1;
  logger.info(`${TAG} ${mode}: backend=${config.storageBackend} ${JSON.stringify(counts)}`);
  return outcomes;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  if (args.help) {
    logger.info(USAGE);
    return 0;
  }
  // Without it config falls back to minio, which may not be the store the API writes to.
  if (!env.STORAGE_BACKEND) {
    logger.error(`${TAG} STORAGE_BACKEND is not set; export the value the API uses`);
    return 2;
  }
  require('../db/cosmos-nosql').initCosmosClient();
  const outcomes = await run(args);
  return Object.values(outcomes).every(outcome => CLEARED.includes(outcome)) ? 0 : 1;
}

module.exports = { parseArgs, run, main };

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    logger.error(`${TAG} ${err.message}`, { error: err.message, stack: err.stack });
    process.exitCode = 2;
  });
}
