'use strict';

// Timers for the sources on the src/sync-in runner, loaded beside api/index.js through package.json
// `main`. Each registers only when its setting is set, as the guarded triggers in api/index.js do.

const { app } = require('@azure/functions');

module.exports = { syncCore };

if (process.env.CORE_SYNC_SCHEDULE) {
  app.timer('syncCore', { schedule: '%CORE_SYNC_SCHEDULE%', runOnStartup: false, handler: syncCore });
}

// Swallows the failure: the runner has logged and recorded it, and the next tick is the retry.
async function syncCore() {
  const { logger } = require('../src/utils/logger');
  try {
    await require('../src/sync-in').runSource('core', { live: true });
  } catch (err) {
    logger.error('[sync-in] scheduled run failed', { source: 'core', error: err.message, stack: err.stack });
  }
}
