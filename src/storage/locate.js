'use strict';

/**
 * Finds the store that holds a file, so a file one store lacks is read from the other. The main
 * store is the `STORAGE_BACKEND` one.
 */

const config = require('../config');
const { configured } = require('../jobs/store-sync');
const { errText, redact } = require('../scripts/backup-originals');
const { logger } = require('../utils/logger');
const azureBlob = require('./azureBlob');
const main = require('./index');
const minio = require('./minio');
const { withTimeout } = require('./store-sync');

/** Per store, so a caller waits at most twice this. */
const LOCATE_TIMEOUT_MS = 3000;

/** The backend `STORAGE_BACKEND` does not name, behind the read calls of `src/storage`. */
function otherStore() {
  const backend = config.storageBackend === 'azure' ? minio : azureBlob;
  return {
    statObject: key => backend.statObject(key),
    getDownloadUrl: (key, opts) => backend.getDownloadUrl(key, opts),
    getObjectStream: (key, { offset, length, ...pin } = {}) => (length === undefined
      ? backend.getObjectStream(key, pin)
      : backend.getRangeStream(key, offset, length, pin))
  };
}

const twoStores = () => configured() && Boolean(config.minioAccess && config.minioSecret);

const ask = (store, key, what) => withTimeout(store.statObject(key), LOCATE_TIMEOUT_MS, what);

/** MinIO names a 403 `AccessDenied` and sets no status; Azure sets the status. */
function failureReason(err) {
  return err.code === 'AccessDenied' || err.statusCode === 401 || err.statusCode === 403 ? 'refused' : 'outage';
}

/**
 * Read `key` through the returned `store`, whose etag and versionId `stat` holds; null `stat` = missing.
 * Rejects with the main store's error, or the other's if only that failed, as it may hold the file.
 * @returns {Promise<{store: {statObject: Function, getDownloadUrl: Function, getObjectStream: Function}, stat: ?object}>}
 */
async function locate(key) {
  let stat = null;
  let failure = null;
  try {
    stat = await ask(main, key, 'store stat');
  } catch (err) {
    failure = err;
  }
  if (!stat && twoStores()) {
    const store = otherStore();
    try {
      const found = await ask(store, key, 'other store stat');
      if (found) {
        logger.warn(`[storage] served from the other store key=${key} reason=${failure ? failureReason(failure) : 'missing'}`);
        return { store, stat: found };
      }
    } catch (err) {
      logger.warn(`[storage] the other store failed too key=${key}`, { error: redact(errText(err)) });
      failure = failure || err;
    }
  }
  if (failure) throw failure;
  return { store: main, stat };
}

module.exports = { locate, LOCATE_TIMEOUT_MS };
