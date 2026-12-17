'use strict';

// Timers for the sources on the src/sync-in runner, loaded beside api/index.js through package.json
// `main`. Each registers only when its setting is set, as the guarded triggers in api/index.js do.

const { app } = require('@azure/functions');

module.exports = { syncMds };

if (process.env.MDS_SYNC_SCHEDULE) {
  app.timer('syncMds', { schedule: '%MDS_SYNC_SCHEDULE%', runOnStartup: false, handler: syncMds });
}

// Swallows the failure: the runner has logged and recorded it, and the next tick is the retry.
async function syncMds() {
  const { logger } = require('../src/utils/logger');
  try {
    await require('../src/sync-in').runSource('mds', { live: true });
  } catch (err) {
    logger.error('[sync-in] scheduled run failed', { source: 'mds', error: err.message, stack: err.stack });
  }
}
