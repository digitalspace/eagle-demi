'use strict';

// Defender verdicts on map uploads (deliveries and imports) in the map account's `incoming`, read as the quarantine identity
// (`demi-intake-<env>`): the API identity cannot even stat a blob there before it is tagged clean.

const { createBlobClientFor } = require('../storage/azureBlob');
const { quarantineCredential, moveToQuarantine, readScan } = require('../intake/blobs');
const settings = require('./settings');

const clients = new Map();

const scan = {
  /** The quarantine identity's view of the map account's `incoming`. */
  incoming() {
    const account = settings.map.storageAccount;
    if (!account) throw new Error('[map] MAP_STORAGE_ACCOUNT is not set');
    if (!clients.has(account)) {
      clients.set(account, createBlobClientFor(account, { container: settings.INCOMING_CONTAINER, credential: quarantineCredential() }));
    }
    return clients.get(account);
  },

  /** `readScan` for one upload. */
  read(blob) {
    return readScan(scan.incoming(), blob);
  },

  /** Moves one upload to the map account's `quarantine`; null when nothing was there. */
  quarantine(blob) {
    return moveToQuarantine(scan.incoming(), blob, { destContainer: settings.QUARANTINE_CONTAINER });
  }
};

module.exports = scan;
