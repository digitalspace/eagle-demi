'use strict';

/**
 * Two-way sync of one key between the NRS bucket and the Azure documents container. Direction comes
 * from a zero-byte record per key in the sync-state container, never from clocks or blob metadata.
 */

const crypto = require('crypto');
const { Readable } = require('stream');
const { BLOCK_SIZE, Mismatch, copyOne, isMd5Etag, stripQuotes } = require('../scripts/backup-originals');
const { backupKeyFor } = require('./index');

const BACKUP_PREFIX = backupKeyFor('');
// Not ours (restic) or short-lived (bulk-download zips).
const SKIPPED_PREFIXES = ['zips/', 'DO_NOT_DELETE_restic_backup/'];
const NRS_TIMEOUT_MS = 30 * 1000;
// A copy may start as the 25-minute full pass budget ends, and must stop before the 30-minute functionTimeout.
const NRS_COPY_TIMEOUT_MS = 4 * 60 * 1000;

const isSkipped = key => SKIPPED_PREFIXES.some(prefix => key.startsWith(prefix));
const isBackup = key => key.startsWith(BACKUP_PREFIX);
const isMissing = err => Boolean(err) && err.statusCode === 404;
const notFound = () => Object.assign(new Error('Not Found'), { code: 'NotFound' });

/** `promise`, rejected with an ETIMEDOUT after `ms`. */
async function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(
      new Error(`${what} timed out after ${ms} ms`), { code: 'ETIMEDOUT' })), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** An async iterable whose every step fails after `ms`, so a stalled listing ends the pass. */
async function* timed(iterable, ms, what) {
  const iterator = iterable[Symbol.asyncIterator]();
  for (;;) {
    const { value, done } = await withTimeout(iterator.next(), ms, what);
    if (done) return;
    yield value;
  }
}

/** An Azure blob from getProperties or a listing item, as the sync compares it. */
function azureStat(props, versionId) {
  return {
    size: props.contentLength, etag: props.etag, versionId: versionId ?? props.versionId ?? null,
    contentMd5: props.contentMD5 ? Buffer.from(props.contentMD5).toString('hex') : null,
    contentType: props.contentType || null
  };
}

/** An NRS object as the sync compares it; only a single-part etag is a content md5. */
function nrsStat(size, etag, contentType = null) {
  const bare = stripQuotes(etag);
  return { size, etag: bare, contentMd5: isMd5Etag(bare) ? bare : null, contentType };
}

const recordFrom = meta => (meta && meta.origin
  ? { azuremd5: meta.azuremd5 || '', nrsetag: meta.nrsetag || '', origin: meta.origin }
  : null);

async function readRecord(state, key) {
  try {
    return recordFrom((await state.getBlockBlobClient(key).getProperties()).metadata);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** The record is its own blob: metadata set on a document blob would add a version and move its etag. */
async function writeRecord(state, key, { azuremd5, nrsetag, origin }) {
  await state.getBlockBlobClient(key).upload(Buffer.alloc(0), 0, { metadata: { azuremd5, nrsetag, origin } });
}

const removeRecord = (state, key) => state.getBlockBlobClient(key).deleteIfExists();

async function statAzure(container, key) {
  try {
    return azureStat(await container.getBlockBlobClient(key).getProperties());
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

async function statNrs(ctx, key) {
  const stat = await withTimeout(ctx.nrs.statObject(key), ctx.timeoutMs, 'NRS stat');
  return stat && nrsStat(stat.size, stat.etag, stat.contentType);
}

/** A stat in the shape backup-originals `copyOne` reads, or its NotFound. */
function sourceStat(stat) {
  if (!stat) throw notFound();
  return { size: stat.size, etag: stat.etag, metaData: { 'content-type': stat.contentType } };
}

/** The documents container as a copy source, with the three methods of backup-originals `defaultSource`. */
function azureSource(container) {
  return {
    async *listObjects() {
      for await (const item of container.listBlobsFlat()) {
        yield { name: item.name, size: item.properties.contentLength, etag: item.properties.etag };
      }
    },
    statObject: async (_bucket, key) => sourceStat(await statAzure(container, key)),
    getObject: async (_bucket, key) => (await container.getBlockBlobClient(key).download()).readableStreamBody
  };
}

function nrsSource(ctx) {
  return {
    statObject: async (_bucket, key) => sourceStat(await statNrs(ctx, key)),
    getObject: (_bucket, key) => withTimeout(ctx.nrs.getObjectStream(key), ctx.timeoutMs, 'NRS read')
  };
}

async function md5Of(stream) {
  const hash = crypto.createHash('md5');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

async function readAzure(ctx, key, azure) {
  const res = await ctx.docs.getBlockBlobClient(key).download(0, undefined, { conditions: { ifMatch: azure.etag } });
  return res.readableStreamBody;
}

/** The action for one key, from what Azure, NRS and the record hold. */
function decide(backend, key, { azure, nrs, record }) {
  if (azure && nrs) {
    if (!record) return backend === 'minio' ? 'adopt' : 'toNrs';
    const nrsInStep = record.nrsetag === nrs.etag;
    if (record.azuremd5 === azure.contentMd5) return nrsInStep ? 'present' : 'toAzure';
    return nrsInStep ? 'toNrs' : 'conflict';
  }
  if (azure) {
    if (!record) return 'toNrs';
    return isBackup(key) ? 'azureRemoved' : 'nrsDeleted';
  }
  if (nrs) return record && (isBackup(key) || record.origin === 'demi') ? 'nrsRemoved' : 'toAzure';
  return record ? 'dropRecord' : 'none';
}

async function toAzure(ctx, key, { azure, record }) {
  const copyCtx = {
    originals: ctx.docs, source: nrsSource(ctx), bucket: ctx.bucket, live: true, tier: 'Hot',
    metadata: false, blockSize: ctx.blockSize || BLOCK_SIZE
  };
  const res = await copyOne(copyCtx, { key, documentIds: [], ifMatch: azure ? azure.etag : undefined });
  // `present` here means another writer moved the blob after the read; the next pass decides again.
  if (res.outcome !== 'copied') throw new Error(`copy to Azure ended ${res.outcome}`);
  await writeRecord(ctx.state, key, { azuremd5: res.md5, nrsetag: res.etag, origin: record ? record.origin : 'nrs' });
  return 'toAzure';
}

/** NRS holds the bytes and the copy commit may have crashed before its record: compare before copying. */
async function adopt(ctx, key, state) {
  const { azure, nrs } = state;
  const nrsMd5 = nrs.contentMd5 || await md5Of(await nrsSource(ctx).getObject(ctx.bucket, key));
  if (nrs.size !== azure.size || nrsMd5 !== azure.contentMd5) return toAzure(ctx, key, state);
  await writeRecord(ctx.state, key, { azuremd5: azure.contentMd5, nrsetag: nrs.etag, origin: 'nrs' });
  return 'present';
}

/** `source`, failing instead of ending when its bytes are not the ones `azure` describes. */
async function* verified(source, azure) {
  const hash = crypto.createHash('md5');
  let size = 0;
  for await (const chunk of source) {
    hash.update(chunk);
    size += chunk.length;
    yield chunk;
  }
  if (size !== azure.size) throw new Mismatch('bytes read from Azure differ from its size');
  if (hash.digest('hex') !== azure.contentMd5) throw new Mismatch('bytes read from Azure differ from its Content-MD5');
}

/**
 * Puts the Azure bytes on NRS, or throws and leaves what NRS held. The minio client completes its
 * upload only when the body ends, so a broken read must never end it: a short object would land.
 */
async function putOnNrs(ctx, key, azure) {
  const source = await withTimeout(readAzure(ctx, key, azure), ctx.timeoutMs, 'Azure read');
  const body = Readable.from(verified(source, azure));
  // The client listens for no body error and its promise then never settles, so the error is raced here.
  const broken = new Promise((resolve, reject) => { body.on('error', reject); });
  try {
    const put = ctx.nrs.putObjectStream(key, body, azure.contentType || undefined);
    await withTimeout(Promise.race([put, broken]), ctx.copyTimeoutMs, 'NRS copy');
  } finally {
    body.destroy();
    source.destroy();
  }
}

function checkPut(azure, put) {
  if (!put || put.size !== azure.size) throw new Mismatch('size differs after the copy to NRS');
  if (put.contentMd5 && put.contentMd5 !== azure.contentMd5) throw new Mismatch('NRS etag differs from the bytes sent');
}

async function toNrs(ctx, key, { azure, nrs, record }) {
  // A key NRS already held may have readers there, so only a key DEMI first wrote may later be removed.
  const origin = record ? record.origin : (nrs ? 'nrs' : 'demi');
  if (nrs && nrs.contentMd5 === azure.contentMd5 && nrs.size === azure.size) {
    await writeRecord(ctx.state, key, { azuremd5: azure.contentMd5, nrsetag: nrs.etag, origin });
    return 'present';
  }
  await putOnNrs(ctx, key, azure);
  const put = await statNrs(ctx, key);
  checkPut(azure, put);
  await writeRecord(ctx.state, key, { azuremd5: azure.contentMd5, nrsetag: put.etag, origin });
  return 'toNrs';
}

async function azureRemoved(ctx, key, { azure }) {
  // If-Match: a backup made again since this read is newer than the NRS delete and stays.
  await ctx.docs.getBlockBlobClient(key).delete({ conditions: { ifMatch: azure.etag } });
  await removeRecord(ctx.state, key);
  return 'azureRemoved';
}

async function nrsRemoved(ctx, key, state) {
  if (!isBackup(key) && !(await ctx.mayRemoveOriginal(key))) return toAzure(ctx, key, state);
  // Record first: a crash between the two leaves an NRS-only key with no record, which copies back.
  await removeRecord(ctx.state, key);
  await withTimeout(ctx.nrs.removeObject(key), ctx.timeoutMs, 'NRS delete');
  return 'nrsRemoved';
}

const ACTIONS = {
  present: async () => 'present',
  conflict: async () => 'conflict',
  nrsDeleted: async () => 'nrsDeleted',
  none: async () => 'none',
  dropRecord: async (ctx, key) => { await removeRecord(ctx.state, key); return 'none'; },
  adopt, toAzure, toNrs, azureRemoved, nrsRemoved
};

/**
 * Brings one key into step; returns `{ outcome, noMd5 }`, outcome a summary counter or `none`.
 * `known` holds what a listing already read (null = missing); anything left out is read here.
 *
 * @param {{docs, state, nrs, backend: string, bucket: string, timeoutMs: number, copyTimeoutMs: number,
 *   blockSize?: number, mayRemoveOriginal?: (key: string) => Promise<boolean>}} ctx  without
 *   `mayRemoveOriginal`, a key that would lose its NRS original throws
 */
async function syncKey(ctx, key, known = {}) {
  const pick = (field, read) => (known[field] !== undefined ? known[field] : read());
  const [listedAzure, nrs, record] = await Promise.all([
    pick('azure', () => statAzure(ctx.docs, key)),
    pick('nrs', () => statNrs(ctx, key)),
    pick('record', () => readRecord(ctx.state, key))
  ]);
  const noMd5 = Boolean(listedAzure && !listedAzure.contentMd5);
  const azure = noMd5
    ? { ...listedAzure, contentMd5: await md5Of(await readAzure(ctx, key, listedAzure)) }
    : listedAzure;
  const state = { azure, nrs, record };
  return { outcome: await ACTIONS[decide(ctx.backend, key, state)](ctx, key, state), noMd5 };
}

module.exports = {
  syncKey, azureSource, writeRecord, recordFrom, azureStat, nrsStat, isSkipped, timed, withTimeout,
  NRS_TIMEOUT_MS, NRS_COPY_TIMEOUT_MS
};
