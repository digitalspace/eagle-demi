'use strict';

// Runs one source of src/sync-in by name. Dry run by default; --live writes only when
// ENRICHMENT_SOURCES lists the source; --allow-drop accepts under half the rows of the last good run.

const { runSource } = require('../sync-in');
const { logger } = require('../utils/logger');

const TAG = '[sync-source]';
const USAGE = 'usage: node src/scripts/sync-source.js <name> [--live] [--allow-drop]';

function parseArgs(argv) {
  const args = { name: null, live: false, allowDrop: false };
  for (const a of argv) {
    if (a === '--live') args.live = true;
    else if (a === '--allow-drop') args.allowDrop = true;
    else if (a.startsWith('-') || args.name) throw new Error(`unknown argument: ${a}\n${USAGE}`);
    else args.name = a;
  }
  if (!args.name) throw new Error(`no source named\n${USAGE}`);
  return args;
}

module.exports = { parseArgs };

if (require.main === module) {
  Promise.resolve()
    .then(() => {
      const { name, ...options } = parseArgs(process.argv.slice(2));
      return runSource(name, options);
    })
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error(`${TAG} failed`, { error: err.message, stack: err.stack });
      process.exit(1);
    });
}
