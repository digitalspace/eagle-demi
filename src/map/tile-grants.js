'use strict';

// Blob reach in the map account. Tile bytes never pass through the API: a caller gets a read-only user
// delegation SAS on one immutable archive and reads its byte ranges from Blob Storage directly.

const { createBlobClientFor } = require('../storage/azureBlob');
const { UPLOAD_LINK_SECONDS } = require('../intake/decision');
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

/** Blob name of an import's archive in `imports`, as the import job writes it. */
const importArchiveKey = importId => `${importId}/tiles.pmtiles`;

/** Blob name of an import's FlatGeobuf features in `imports`, as the import job writes it. */
const importFeaturesKey = importId => `${importId}/features.fgb`;

async function readLink(container, key, now) {
  const url = await mapBlobs(container).getDownloadUrl(key, { expirySeconds: READ_LINK_SECONDS, now });
  return { url, expiresAt: new Date(now + READ_LINK_SECONDS * 1000).toISOString() };
}

/** A 60-minute read-only link to one layer version's staff archive. A new version is a new blob. */
const archiveLink = (layer, loadId, now = Date.now()) => readLink(settings.TILES_CONTAINER, archiveKey(layer, loadId), now);

/** A 60-minute read-only link to one ready import's archive; the caller has checked the owner. */
const importLink = (importId, now = Date.now()) => readLink(settings.IMPORTS_CONTAINER, importArchiveKey(importId), now);

/** A 60-minute read-only link to one ready import's features; the caller has checked the owner. */
const importFeaturesLink = (importId, now = Date.now()) => readLink(settings.IMPORTS_CONTAINER, importFeaturesKey(importId), now);

/** A 15-minute write-only link to one blob in `incoming`, where Defender scans it. */
const uploadUrl = (blob, now) =>
  mapBlobs(settings.INCOMING_CONTAINER).getUploadUrl(blob, { expirySeconds: UPLOAD_LINK_SECONDS, now });

module.exports = {
  READ_LINK_SECONDS, mapBlobs, archiveKey, archiveLink, importArchiveKey, importLink, importFeaturesKey, importFeaturesLink, uploadUrl
};
