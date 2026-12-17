'use strict';

/**
 * Functions timers run only in Azure, so `@azure/functions` is replaced in the require cache and
 * the tests assert on what the files in `api/` asked to register.
 */

// package.json `main` is `api/*.js`: the host loads every entry file.
const ENTRIES = ['../../api/index', '../../api/map', '../../api/sync-in'].map(entry => require.resolve(entry));
const FUNCTIONS = require.resolve('@azure/functions');

/** Every app setting that registers a trigger. The ones not under test are cleared: a value left
 *  in the environment registers a second trigger and breaks the caller's counts. */
const SCHEDULE_VARS = [
  'RECONCILE_SCHEDULE', 'SYNC_TEAMS_SCHEDULE', 'SYNC_PROJECTS_SCHEDULE', 'BULK_CLEANUP_SCHEDULE',
  'BULK_DOWNLOADS_QUEUE', 'CHUNK_RESTAMP_QUEUE', 'SEARCH_DEFINITIONS_QUEUE', 'ANNOUNCE_UPDATES_SCHEDULE', 'SYNC_OUT_QUEUE',
  'RECONCILE_ENGAGE_SCHEDULE', 'EDGE_BAN_MODE', 'INTAKE_STORAGE_ACCOUNT', 'NRPTI_SYNC_SCHEDULE', 'CORE_SYNC_SCHEDULE',
  'BACKUP_SWEEP_SCHEDULE', 'BACKUP_SWEEP_FULL_SCHEDULE', 'STORE_SYNC_SCHEDULE', 'STORE_SYNC_FULL_SCHEDULE',
  'CENTRE_SSL_CHECK_SCHEDULE', 'MAP_SETTLE_SCHEDULE', 'MAP_COMMIT_QUEUE', 'MAP_IMPORT_DONE_QUEUE'
];

const setEnv = (name, value) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

/**
 * @param {object} t         the node:test context, for restoring the cache and the environment
 * @param {string} [name]    the app setting under test, one of SCHEDULE_VARS; omitted = all cleared
 * @param {string} [schedule] its value, or undefined for "the environment never set it"
 */
function loadIndex(t, name, schedule) {
  const registered = { timers: [], https: [], queues: [], eventGrids: [], setups: [] };
  const cachedFunctions = require.cache[FUNCTIONS];
  const cachedEntries = ENTRIES.map(entry => require.cache[entry]);
  const cachedEnv = SCHEDULE_VARS.map(v => [v, process.env[v]]);

  require.cache[FUNCTIONS] = {
    id: FUNCTIONS,
    filename: FUNCTIONS,
    loaded: true,
    exports: {
      app: {
        setup: options => registered.setups.push(options),
        timer: (timerName, options) => registered.timers.push({ name: timerName, options }),
        http: (httpName, options) => registered.https.push({ name: httpName, options }),
        storageQueue: (queueName, options) => registered.queues.push({ name: queueName, options }),
        eventGrid: (eventName, options) => registered.eventGrids.push({ name: eventName, options }),
        hook: { appTerminate: () => {} }
      }
    }
  };
  for (const entry of ENTRIES) delete require.cache[entry];
  for (const v of SCHEDULE_VARS) setEnv(v, v === name ? schedule : undefined);

  t.after(() => {
    require.cache[FUNCTIONS] = cachedFunctions;
    ENTRIES.forEach((entry, i) => { require.cache[entry] = cachedEntries[i]; });
    for (const [v, value] of cachedEnv) setEnv(v, value);
  });

  const [index, map, syncIn] = ENTRIES.map(entry => require(entry));
  return { registered, index, map, syncIn };
}

module.exports = { loadIndex, SCHEDULE_VARS };
