'use strict';

// Blob reach in the map account. Tile bytes never pass through the API: a caller gets a read-only user
// delegation SAS on one layer version's archive and reads its byte ranges from Blob Storage directly.

const { createBlobClientFor } = require('../storage/azureBlob');
const settings = require('./settings');

const READ_LINK_SECONDS = 60 * 60;

const stores = new Map();

/** The map account's blob helpers for one container; throws while `MAP_STORAGE_ACCOUNT` is empty. */
function mapBlobs(container) {
  const account = settings.map.storageAccount;
  if (!account) throw new Error('[map] MAP_STORAGE_ACCOUNT is not set');
  const key = `${account}/${container}`;
  if (!stores.has(key)) stores.set(key, createBlobClientFor(account, { container }));
  return stores.get(key);
}

/** Blob name of a layer version's staff archive in `tiles`, as the build job writes it. */
const archiveKey = (layer, loadId) => `${layer}/${loadId}/staff.pmtiles`;

/** A 60-minute read-only link to one layer version's staff archive. A new version is a new blob. */
async function archiveLink(layer, loadId, now = Date.now()) {
  const url = await mapBlobs(settings.TILES_CONTAINER)
    .getDownloadUrl(archiveKey(layer, loadId), { expirySeconds: READ_LINK_SECONDS, now });
  return { url, expiresAt: new Date(now + READ_LINK_SECONDS * 1000).toISOString() };
}

module.exports = { READ_LINK_SECONDS, mapBlobs, archiveKey, archiveLink };
