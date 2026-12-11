'use strict';

// Map triggers, loaded beside api/index.js through package.json `main`. Each registers only when its
// setting is set, as the guarded triggers in api/index.js do.

const { app } = require('@azure/functions');

module.exports = { mapSettle, mapCommitWorker };

if (process.env.MAP_SETTLE_SCHEDULE) {
  app.timer('mapSettle', { schedule: '%MAP_SETTLE_SCHEDULE%', runOnStartup: false, handler: mapSettle });
}

if (process.env.MAP_COMMIT_QUEUE) {
  app.storageQueue('mapCommitWorker', {
    queueName: '%MAP_COMMIT_QUEUE%',
    connection: 'AzureWebJobsStorage',
    handler: mapCommitWorker
  });
}

// Swallows the failure: the next tick is the retry.
async function mapSettle() {
  const { logger } = require('../src/utils/logger');
  try {
    await require('../src/map/deliveries').settleTick();
  } catch (err) {
    logger.error('[map-settle] tick failed', { error: err.message, stack: err.stack });
  }
}

// Rethrows, so the queue redelivers what the commit rules say must come back.
async function mapCommitWorker(message) {
  const body = Buffer.isBuffer(message) ? message.toString('utf8') : message;
  await require('../src/map/commit').commitMessage(body);
}
