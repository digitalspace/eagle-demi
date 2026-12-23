'use strict';

/**
 * Azure Blob backend: keyless, one container per environment, so `s3Key` is the blob name with no
 * prefix. Containers come from Bicep, never created here, so a config typo fails loudly.
 */

const crypto = require('crypto');
const fs = require('fs');
const {
  BlobServiceClient,
  BlobSASPermissions,
  SASProtocol,
  generateBlobSASQueryParameters
} = require('@azure/storage-blob');
const { createCredential } = require('../utils/azure-credential');

const config = require('../config');
const { logger } = require('../utils/logger');
const { contentDisposition } = require('./content-disposition');

// A SAS stops working when its delegation key expires, so each key must outlive the link it signs.
const DELEGATION_KEY_TTL_MS = 2 * 60 * 60 * 1000;
const KEY_MARGIN_MS = 5 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const BLOCK_SIZE = 4 * 1024 * 1024;
const BLOCKS_IN_FLIGHT = 5;
const UPLOAD_HEADERS = { 'x-ms-blob-type': 'BlockBlob' };

const blockId = (i) => Buffer.from(String(i).padStart(6, '0')).toString('base64');
const md5Of = (buf) => crypto.createHash('md5').update(buf).digest();

/** ContainerNotFound is a config fault and must surface; only a missing blob reads as absent. */
function isBlobNotFound(err) {
  // A HEAD error has no body, so the SDK carries x-ms-error-code in `details`, as its own
  // deleteIfExists reads it.
  const code = err && (err.code || (err.details && err.details.errorCode));
  return code === 'BlobNotFound';
}

function requireConfig() {
  if (!config.azureStorageAccount) {
    throw new Error(
      '[storage] AZURE_STORAGE_ACCOUNT is required when STORAGE_BACKEND=azure'
    );
  }
  if (!config.azureStorageContainer) {
    throw new Error(
      '[storage] AZURE_STORAGE_CONTAINER is required when STORAGE_BACKEND=azure'
    );
  }
}

/**
 * Stage `source` in 4 MiB blocks, 5 in flight, and commit them with the md5 of every byte, so
 * the blob carries a Content-MD5 that other copies can be compared against.
 */
async function commitBlocks(client, source, contentType) {
  const md5 = crypto.createHash('md5');
  const ids = [];
  const inFlight = new Set();
  let parts = [];
  let length = 0;

  const stage = async () => {
    const block = Buffer.concat(parts, length);
    parts = [];
    length = 0;
    const id = blockId(ids.length);
    ids.push(id);
    const staged = client.stageBlock(id, block, block.length, { transactionalContentMD5: md5Of(block) });
    inFlight.add(staged);
    staged.then(() => inFlight.delete(staged), () => {});
    if (inFlight.size >= BLOCKS_IN_FLIGHT) await Promise.race(inFlight);
  };

  try {
    for await (const chunk of source) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      md5.update(buf);
      for (let off = 0; off < buf.length;) {
        const take = Math.min(BLOCK_SIZE - length, buf.length - off);
        parts.push(buf.subarray(off, off + take));
        length += take;
        off += take;
        if (length === BLOCK_SIZE) await stage();
      }
    }
    if (length) await stage();
    await Promise.all(inFlight);
  } catch (err) {
    await Promise.allSettled(inFlight);
    throw err;
  }
  await client.commitBlockList(ids, {
    blobHTTPHeaders: { blobContentType: contentType || undefined, blobContentMD5: md5.digest() }
  });
}

/**
 * Delete one version of a blob, given its stat. The current version cannot be deleted by id, so
 * the base blob goes first, at the etag just read; the version then needs deleteBlobVersion.
 */
async function removeVersion(client, versionId, current) {
  if (!current || current.versionId !== versionId) {
    await client.withVersion(versionId).deleteIfExists();
    return;
  }
  await client.deleteIfExists({ conditions: { ifMatch: current.etag } });
  try {
    await client.withVersion(versionId).deleteIfExists();
  } catch (err) {
    if (err.statusCode !== 403) throw err;
    // The blob is already gone, but the account keeps previous versions outside zips/, so this
    // version stays until someone deletes it.
    logger.warn('[storage] version delete refused, the version stays',
      { key: client.name, versionId, error: err.message });
  }
}

/** A Put Blob through a SAS is refused without the blob type. */
function uploadHeaders() {
  return { ...UPLOAD_HEADERS };
}

/**
 * One account's user delegation key, requested for 2 hours and reused only while it expires at least
 * 5 minutes after the link about to be signed. A failed request is not cached.
 */
function delegationKeyCache(requestKey) {
  let cached = null; // { key: Promise, expiresAt }
  return {
    get(linkExpiresAt, now) {
      if (cached && cached.expiresAt - KEY_MARGIN_MS >= linkExpiresAt) return cached.key;
      if (linkExpiresAt > now + DELEGATION_KEY_TTL_MS - KEY_MARGIN_MS) {
        throw new Error('[storage] a link must expire within 115 minutes, before its delegation key');
      }
      // Start slightly in the past: clock skew between this host and the service would otherwise
      // reject a key that is valid from "now".
      const entry = { expiresAt: now + DELEGATION_KEY_TTL_MS };
      entry.key = requestKey(new Date(now - CLOCK_SKEW_MS), new Date(entry.expiresAt));
      entry.key.catch(() => { if (cached === entry) cached = null; });
      cached = entry;
      return entry.key;
    },
    reset() { cached = null; }
  };
}

/**
 * The blob helpers for one account and container. `account` and `container` are read on use, so
 * the default store follows config edits after `_resetCache`; `check` runs before the first client.
 */
function makeBlobStore({ account, container, credential, check }) {
  let serviceClient;
  const keys = delegationKeyCache((startsOn, expiresOn) => getServiceClient().getUserDelegationKey(startsOn, expiresOn));

  function getServiceClient() {
    if (!serviceClient) {
      check();
      serviceClient = new BlobServiceClient(
        `https://${account()}.blob.core.windows.net`,
        credential()
      );
    }
    return serviceClient;
  }

  function getContainerClient(containerName = container()) {
    return getServiceClient().getContainerClient(containerName);
  }

  function getBlobClient(key, containerName = container()) {
    if (!key) throw new Error('[storage] a blob name is required');
    return getContainerClient(containerName).getBlockBlobClient(key);
  }

  async function getBuffer(key) {
    return getBlobClient(key).downloadToBuffer();
  }

  /** The un-draining half of getBuffer: for objects too big to hold in memory. */
  async function getObjectStream(key, { versionId } = {}) {
    const client = getBlobClient(key);
    const res = await (versionId ? client.withVersion(versionId) : client).download();
    return res.readableStreamBody;
  }

  /** A byte range of a blob, or of one version of it. The facade checks key, offset and length. */
  async function getRangeStream(key, offset, length, { versionId, ifMatch } = {}) {
    // The SDK reads to the end of the blob when count is 0 or absent.
    if (!(length > 0)) throw new Error('[storage] a range read needs a length');
    const client = getBlobClient(key);
    // withVersion puts `versionid` on the URL, so the SDK's retried reads stay on that version too.
    const res = await (versionId ? client.withVersion(versionId) : client)
      .download(offset, length, ifMatch ? { conditions: { ifMatch } } : undefined);
    return res.readableStreamBody;
  }

  /** A user delegation key that outlives a link expiring at `linkExpiresAt` (ms) by 5 minutes. */
  async function getDelegationKey(linkExpiresAt, now = Date.now()) {
    return keys.get(linkExpiresAt, now);
  }

  /** A user delegation SAS URL for one blob, https only, backdated for clock skew. */
  async function signedUrl(key, permissions, expirySeconds, now, extra = {}) {
    const blobClient = getBlobClient(key);
    const expiresOn = new Date(now + expirySeconds * 1000);
    const delegationKey = await getDelegationKey(expiresOn.getTime(), now);
    const sas = generateBlobSASQueryParameters({
      containerName: container(),
      blobName: key,
      permissions: BlobSASPermissions.parse(permissions),
      protocol: SASProtocol.Https,
      startsOn: new Date(now - CLOCK_SKEW_MS),
      expiresOn,
      ...extra
    }, delegationKey, account()).toString();
    return `${blobClient.url}?${sas}`;
  }

  async function getDownloadUrl(key, opts = {}) {
    const extra = {};
    if (opts.fileName) {
      extra.contentDisposition =
        contentDisposition(opts.fileName, { inline: Boolean(opts.inlineType) });
    }
    if (opts.inlineType) extra.contentType = opts.inlineType;
    // Read only. A download link must never carry write or delete rights — a leaked URL with
    // `d` would let anyone destroy a source document.
    return signedUrl(key, 'r', opts.expirySeconds || 300, opts.now || Date.now(), extra);
  }

  /**
   * Write-only SAS for one blob. The facade checks the key and sets the expiry. A SAS cannot bind
   * `contentMd5`; the service checks a Content-MD5 header the writer sends.
   */
  async function getUploadUrl(key, { expirySeconds, now } = {}) {
    if (!(expirySeconds > 0)) throw new Error('[storage] an upload URL needs an expiry');
    // `w` alone: create or overwrite this blob, no read, no delete.
    return signedUrl(key, 'w', expirySeconds, now || Date.now());
  }

  /**
   * Server-side copy, refused by the service with 412 when the source etag has moved on.
   * `destContainer` puts the copy in another container of the same account.
   */
  async function copyObject(src, dest, { ifSourceEtag, now, destContainer } = {}) {
    // The source is read through a short read SAS, the same grant a download link carries.
    const source = await signedUrl(src, 'r', 300, now || Date.now());
    const poller = await getBlobClient(dest, destContainer || container()).beginCopyFromURL(source, {
      sourceConditions: { ifMatch: ifSourceEtag }
    });
    const done = await poller.pollUntilDone();
    if (done.copyStatus !== 'success') {
      throw new Error(`[storage] copy of ${src} ended ${done.copyStatus}`);
    }
    return { etag: done.etag || null, versionId: done.versionId || null };
  }

  async function putFile(key, filePath, contentType) {
    await commitBlocks(getBlobClient(key), fs.createReadStream(filePath), contentType);
    return key;
  }

  /** Store a readable stream of unknown length. */
  async function putObjectStream(key, stream, contentType) {
    await commitBlocks(getBlobClient(key), stream, contentType);
    return key;
  }

  /** Size, type, hex Content-MD5 and last-modified Date of a stored blob, or null when it is not there. */
  async function statObject(key) {
    try {
      const props = await getBlobClient(key).getProperties();
      return {
        size: props.contentLength, contentType: props.contentType || null, etag: props.etag || null,
        contentMd5: props.contentMD5 ? Buffer.from(props.contentMD5).toString('hex') : null,
        versionId: props.versionId || null, lastModified: props.lastModified || null
      };
    } catch (err) {
      if (isBlobNotFound(err)) return null;
      throw err;
    }
  }

  /** A blob's index tags as `{ key: value }`, or null when it is not there. Intake only. */
  async function getTags(key) {
    try {
      return (await getBlobClient(key).getTags()).tags || {};
    } catch (err) {
      if (isBlobNotFound(err)) return null;
      throw err;
    }
  }

  /** Delete an object or one version. `deleteIfExists` swallows the 404, as a re-running sweep needs. */
  async function removeObject(key, { versionId } = {}) {
    const client = getBlobClient(key);
    if (!versionId) return void await client.deleteIfExists();
    await removeVersion(client, versionId, await statObject(key));
  }

  function describe() {
    return {
      backend: 'azure',
      account: account() || null,
      container: container() || null,
      keyPrefix: null
    };
  }

  /** Test seam — the delegation-key cache is module state. */
  function _resetCache() {
    serviceClient = undefined;
    keys.reset();
  }

  return {
    getBuffer,
    getObjectStream,
    getRangeStream,
    getDownloadUrl,
    getUploadUrl,
    copyObject,
    statObject,
    getTags,
    putFile,
    putObjectStream,
    removeObject,
    describe,
    getContainerClient,
    getDelegationKey,
    _resetCache
  };
}

const defaultStore = makeBlobStore({
  account: () => config.azureStorageAccount,
  container: () => config.azureStorageContainer,
  credential: () => createCredential(),
  check: requireConfig
});

/**
 * The same helpers for another account, such as the document intake account. `credential`
 * defaults to the app identity; pass another to act as a second managed identity.
 */
function createBlobClientFor(accountName, { container, credential } = {}) {
  return makeBlobStore({
    account: () => accountName,
    container: () => container,
    credential: () => credential || createCredential(),
    check: () => {
      if (!accountName) throw new Error('[storage] an account name is required');
      if (!container) throw new Error(`[storage] a container is required for ${accountName}`);
    }
  });
}

module.exports = {
  ...defaultStore,
  uploadHeaders,
  createBlobClientFor,
  blockId,
  DELEGATION_KEY_TTL_MS,
  KEY_MARGIN_MS
};
