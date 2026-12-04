'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const config = require('../../src/config');

test('azure blob backend', async (t) => {
  const azure = require('../../src/storage/azureBlob');
  const { BlobServiceClient, BlobClient, BlockBlobClient } = require('@azure/storage-blob');

  const prev = {
    account: config.azureStorageAccount,
    container: config.azureStorageContainer
  };

  // `value` is base64 because the SAS is a real HMAC over it; the dates are Date objects because
  // generateBlobSASQueryParameters calls toISOString() on them.
  const fakeKey = {
    signedObjectId: '00000000-0000-0000-0000-000000000001',
    signedTenantId: '00000000-0000-0000-0000-000000000002',
    signedStartsOn: new Date('2026-07-30T00:00:00Z'),
    signedExpiresOn: new Date('2026-07-30T01:00:00Z'),
    signedService: 'b',
    signedVersion: '2024-11-04',
    value: Buffer.from('not-a-real-key').toString('base64')
  };

  t.beforeEach(() => {
    config.azureStorageAccount = 'demidocsdev';
    config.azureStorageContainer = 'documents-dev';
    azure._resetCache();
  });
  t.afterEach(() => {
    config.azureStorageAccount = prev.account;
    config.azureStorageContainer = prev.container;
    azure._resetCache();
    t.mock.restoreAll();
  });

  await t.test('missing configuration throws a named error, not a vague failure', async () => {
    config.azureStorageAccount = '';
    await assert.rejects(() => azure.getBuffer('a.pdf'), /AZURE_STORAGE_ACCOUNT is required/);

    azure._resetCache();
    config.azureStorageAccount = 'demidocsdev';
    config.azureStorageContainer = '';
    await assert.rejects(() => azure.getBuffer('a.pdf'), /AZURE_STORAGE_CONTAINER is required/);
  });

  await t.test('an empty key is rejected rather than addressing the container', async () => {
    await assert.rejects(() => azure.getBuffer(''), /blob name is required/);
    await assert.rejects(() => azure.putFile('', '/tmp/x'), /blob name is required/);
  });

  await t.test('the recorded key is the blob name verbatim — no prefix', async () => {
    // Per-environment containers replace the nested-prefix scheme, which is the actual safety
    // improvement: dev cannot address prod's objects at all, however its config is edited.
    config.minioKeyPrefix = 'ozwdez';
    let seen;
    t.mock.method(BlockBlobClient.prototype, 'downloadToBuffer', async function () {
      seen = this.name;
      return Buffer.from('%PDF-1.5');
    });

    await azure.getBuffer('etl/site-c/abc.pdf');
    assert.strictEqual(seen, 'etl/site-c/abc.pdf');
    config.minioKeyPrefix = '';
  });

  await t.test('a download URL is a read-only, time-limited https SAS', async () => {
    t.mock.method(BlobServiceClient.prototype, 'getUserDelegationKey', async () => fakeKey);

    const now = Date.parse('2026-07-30T12:00:00Z');
    const url = await azure.getDownloadUrl('etl/abc.pdf', { expirySeconds: 300, now });
    const parsed = new URL(url);

    assert.strictEqual(parsed.protocol, 'https:');
    assert.strictEqual(parsed.pathname, '/documents-dev/etl/abc.pdf');
    assert.strictEqual(parsed.searchParams.get('sp'), 'r',
      'a leaked link with write or delete rights would mean document loss');
    assert.strictEqual(parsed.searchParams.get('spr'), 'https');
    assert.ok(parsed.searchParams.get('sig'), 'unsigned URL');
    assert.strictEqual(parsed.searchParams.get('se'), '2026-07-30T12:05:00Z');
    // skc* parameters are only present on a user delegation SAS, never on a key-signed one.
    assert.ok(parsed.searchParams.get('skoid'), 'not signed with a user delegation key');
  });

  await t.test('the filename is carried as a content-disposition override', async () => {
    t.mock.method(BlobServiceClient.prototype, 'getUserDelegationKey', async () => fakeKey);

    const url = await azure.getDownloadUrl('etl/abc.pdf', {
      fileName: 'Site C Report.pdf', now: Date.parse('2026-07-30T12:00:00Z')
    });
    assert.strictEqual(new URL(url).searchParams.get('rscd'),
      "attachment; filename=\"Site C Report.pdf\"; filename*=UTF-8''Site%20C%20Report.pdf",
      'both backends sign the same header — one that differs is a bug only one environment shows');
    assert.strictEqual(new URL(url).searchParams.get('rsct'), null);
  });

  await t.test('an inline type signs inline and that Content-Type', async () => {
    t.mock.method(BlobServiceClient.prototype, 'getUserDelegationKey', async () => fakeKey);

    const url = new URL(await azure.getDownloadUrl('etl/abc.pdf', {
      fileName: 'Site C Report.pdf', inlineType: 'application/pdf',
      now: Date.parse('2026-07-30T12:00:00Z')
    }));
    assert.strictEqual(url.searchParams.get('rscd'),
      "inline; filename=\"Site C Report.pdf\"; filename*=UTF-8''Site%20C%20Report.pdf");
    assert.strictEqual(url.searchParams.get('rsct'), 'application/pdf');
  });

  await t.test('an upload URL is a write-only, time-limited https SAS for that blob', async () => {
    t.mock.method(BlobServiceClient.prototype, 'getUserDelegationKey', async () => fakeKey);

    const url = new URL(await azure.getUploadUrl('etl/abc.pdf', {
      expirySeconds: 300, now: Date.parse('2026-07-30T12:00:00Z')
    }));
    assert.strictEqual(url.pathname, '/documents-dev/etl/abc.pdf');
    assert.strictEqual(url.searchParams.get('sp'), 'w', 'no read, no delete');
    assert.strictEqual(url.searchParams.get('sr'), 'b', 'scoped to one blob, not the container');
    assert.strictEqual(url.searchParams.get('spr'), 'https');
    assert.strictEqual(url.searchParams.get('se'), '2026-07-30T12:05:00Z');
  });

  await t.test('an upload URL is never issued without an expiry', async () => {
    t.mock.method(BlobServiceClient.prototype, 'getUserDelegationKey', async () => fakeKey);
    await assert.rejects(azure.getUploadUrl('etl/abc.pdf'), /needs an expiry/);
  });

  await t.test('an upload URL with a contentMd5 is the same write-only SAS', async () => {
    // A SAS signs no request headers; the service checks the Content-MD5 the worker sends.
    t.mock.method(BlobServiceClient.prototype, 'getUserDelegationKey', async () => fakeKey);
    const url = new URL(await azure.getUploadUrl('etl/abc.pdf',
      { expirySeconds: 300, contentMd5: '1B2M2Y8AsgTpgAmY7PhCfg==', now: Date.parse('2026-07-30T12:00:00Z') }));
    assert.strictEqual(url.searchParams.get('sp'), 'w');
    assert.strictEqual(url.searchParams.get('sr'), 'b');
  });

  await t.test('a copy reads the source through a read SAS, only at the given etag', async () => {
    t.mock.method(BlobServiceClient.prototype, 'getUserDelegationKey', async () => fakeKey);
    let dest, source, opts;
    t.mock.method(BlockBlobClient.prototype, 'beginCopyFromURL', async function (url, o) {
      dest = this.name; source = new URL(url); opts = o;
      return { pollUntilDone: async () => ({ copyStatus: 'success', etag: '"0x8DCB"' }) };
    });

    const res = await azure.copyObject('etl/abc.pdf', 'pdf-title-backup/etl/abc.pdf',
      { ifSourceEtag: '"0x8DCA"', now: Date.parse('2026-07-30T12:00:00Z') });

    assert.strictEqual(dest, 'pdf-title-backup/etl/abc.pdf');
    assert.strictEqual(source.pathname, '/documents-dev/etl/abc.pdf');
    assert.strictEqual(source.searchParams.get('sp'), 'r');
    assert.strictEqual(opts.sourceConditions.ifMatch, '"0x8DCA"');
    assert.strictEqual(res.etag, '"0x8DCB"');
  });

  await t.test('a copy that does not end in success is an error', async () => {
    t.mock.method(BlobServiceClient.prototype, 'getUserDelegationKey', async () => fakeKey);
    t.mock.method(BlockBlobClient.prototype, 'beginCopyFromURL', async () => ({
      pollUntilDone: async () => ({ copyStatus: 'failed' })
    }));

    await assert.rejects(azure.copyObject('etl/abc.pdf', 'pdf-title-backup/etl/abc.pdf',
      { ifSourceEtag: '"0x8DCA"' }), /ended failed/);
  });

  await t.test('the delegation key is cached, then refetched after it expires', async () => {
    // Without caching, every download adds a round trip; cached too long, it produces SAS URLs
    // that fail authentication rather than an obvious error.
    let fetches = 0;
    t.mock.method(BlobServiceClient.prototype, 'getUserDelegationKey', async () => {
      fetches++;
      return fakeKey;
    });

    const t0 = Date.parse('2026-07-30T12:00:00Z');
    await azure.getDelegationKey(t0);
    await azure.getDelegationKey(t0 + 1000);
    assert.strictEqual(fetches, 1, 'second call served from cache');

    await azure.getDelegationKey(t0 + azure.DELEGATION_KEY_TTL_MS + 1);
    assert.strictEqual(fetches, 2, 'expired key refetched');
  });

  await t.test('the delegation key is requested with backdated validity for clock skew', async () => {
    let startsOn, expiresOn;
    t.mock.method(BlobServiceClient.prototype, 'getUserDelegationKey', async (s, e) => {
      startsOn = s; expiresOn = e;
      return fakeKey;
    });

    const now = Date.parse('2026-07-30T12:00:00Z');
    await azure.getDelegationKey(now);
    assert.ok(startsOn.getTime() < now, 'a key valid from exactly now loses to clock skew');
    assert.ok(expiresOn.getTime() > now + azure.DELEGATION_KEY_TTL_MS);
  });

  /** Records staged blocks and the commit; staging waits a tick so the in-flight count is real. */
  const watchBlocks = ({ failAt } = {}) => {
    const seen = { name: null, staged: new Map(), inFlight: 0, maxInFlight: 0, commit: null, calls: 0 };
    t.mock.method(BlockBlobClient.prototype, 'stageBlock', async function (id, body, length, opts) {
      if (seen.calls++ === failAt) throw new Error(`stage ${failAt} failed`);
      seen.inFlight++;
      seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      assert.strictEqual(length, body.length);
      assert.deepStrictEqual(opts.transactionalContentMD5,
        crypto.createHash('md5').update(body).digest());
      seen.staged.set(id, Buffer.from(body));
      seen.inFlight--;
    });
    t.mock.method(BlockBlobClient.prototype, 'commitBlockList', async function (ids, opts) {
      seen.name = this.name;
      seen.commit = { ids, opts };
    });
    return seen;
  };
  const crypto = require('crypto');
  const MiB = 1024 * 1024;

  await t.test('putObjectStream commits 4 MiB blocks, 5 at most in flight, with the md5 of the bytes', async () => {
    // A multi-GB zip must never be held in memory, and a blob without Content-MD5 cannot be
    // compared with its archive copy or the other store.
    const bytes = crypto.randomBytes(25 * MiB + 3);
    const seen = watchBlocks();

    const stored = await azure.putObjectStream('zips/abc.zip',
      require('stream').Readable.from([bytes.subarray(0, 3 * MiB), bytes.subarray(3 * MiB)]), 'application/zip');

    const blocks = seen.commit.ids.map((id) => seen.staged.get(id));
    assert.deepStrictEqual(blocks.map((b) => b.length), [4, 4, 4, 4, 4, 4].map((n) => n * MiB).concat(MiB + 3));
    assert.ok(Buffer.concat(blocks).equals(bytes), 'blocks committed out of order or incomplete');
    assert.ok(seen.maxInFlight > 1 && seen.maxInFlight <= 5, `in flight ${seen.maxInFlight}`);
    assert.deepStrictEqual(seen.commit.opts.blobHTTPHeaders, {
      blobContentType: 'application/zip', blobContentMD5: crypto.createHash('md5').update(bytes).digest()
    });
    assert.strictEqual(seen.name, 'zips/abc.zip');
    assert.strictEqual(stored, 'zips/abc.zip');
  });

  await t.test('a failed block rejects the upload and nothing is committed', async () => {
    // Committing anyway would surface only as the service's InvalidBlockList, not the real error.
    const seen = watchBlocks({ failAt: 1 });

    await assert.rejects(azure.putObjectStream('zips/abc.zip',
      require('stream').Readable.from([crypto.randomBytes(13 * MiB)]), 'application/zip'), /stage 1 failed/);

    assert.strictEqual(seen.commit, null);
  });

  await t.test('putFile commits the file under the key with its type and md5', async (st) => {
    const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'azput-'));
    st.after(() => require('fs').rmSync(dir, { recursive: true, force: true }));
    const file = require('path').join(dir, 'x.pdf');
    require('fs').writeFileSync(file, '%PDF-1.5');
    const seen = watchBlocks();

    const stored = await azure.putFile('12345/abc.pdf', file, 'application/pdf');

    assert.strictEqual(seen.name, '12345/abc.pdf');
    assert.deepStrictEqual(seen.commit.opts.blobHTTPHeaders, {
      blobContentType: 'application/pdf', blobContentMD5: crypto.createHash('md5').update('%PDF-1.5').digest()
    });
    assert.strictEqual(stored, '12345/abc.pdf');
  });

  await t.test('getObjectStream hands back the response body, not the response', async () => {
    const body = require('stream').Readable.from(['%PDF-1.5']);
    t.mock.method(BlockBlobClient.prototype, 'download', async () => ({ readableStreamBody: body }));

    assert.strictEqual(await azure.getObjectStream('etl/abc.pdf'), body);
  });

  await t.test('getObjectStream with a versionId downloads the whole of that version', async () => {
    let seen;
    t.mock.method(BlobClient.prototype, 'download', async function (offset, count) {
      seen = { url: new URL(this.url), offset, count };
      return { readableStreamBody: require('stream').Readable.from(['%PDF']) };
    });

    await azure.getObjectStream('etl/abc.pdf', { versionId: '2026-10-05T01:02:03.1234567Z' });
    assert.strictEqual(seen.url.searchParams.get('versionid'), '2026-10-05T01:02:03.1234567Z');
    assert.deepStrictEqual([seen.offset, seen.count], [undefined, undefined]);
  });

  await t.test('a ranged read downloads offset and count from the pinned version', async () => {
    const body = require('stream').Readable.from(['%PDF']);
    let seen;
    // withVersion hands back a plain BlobClient, so the download to watch is that one.
    t.mock.method(BlobClient.prototype, 'download', async function (offset, count) {
      seen = { url: new URL(this.url), offset, count };
      return { readableStreamBody: body };
    });

    assert.strictEqual(await azure.getRangeStream('pdf-title-backup/etl/abc.pdf', 100, 10,
      { versionId: '2026-10-05T01:02:03.1234567Z' }), body);
    assert.strictEqual(seen.url.pathname, '/documents-dev/pdf-title-backup/etl/abc.pdf');
    assert.strictEqual(seen.url.searchParams.get('versionid'), '2026-10-05T01:02:03.1234567Z');
    assert.strictEqual(seen.offset, 100);
    assert.strictEqual(seen.count, 10);
  });

  await t.test('a ranged read with no versionId downloads the current blob', async () => {
    let seen;
    t.mock.method(BlockBlobClient.prototype, 'download', async function (offset, count) {
      seen = { url: new URL(this.url), offset, count };
      return { readableStreamBody: require('stream').Readable.from(['%PDF']) };
    });

    await azure.getRangeStream('etl/abc.pdf', 0, 4);
    assert.strictEqual(seen.url.searchParams.has('versionid'), false);
    assert.deepStrictEqual([seen.offset, seen.count], [0, 4]);
  });

  await t.test('a ranged read with ifMatch passes it as the download condition', async () => {
    let seen;
    t.mock.method(BlockBlobClient.prototype, 'download', async function (offset, count, options) {
      seen = options;
      return { readableStreamBody: require('stream').Readable.from(['%PDF']) };
    });

    await azure.getRangeStream('etl/abc.pdf', 0, 4, { ifMatch: '"0x8DCE1"' });
    assert.strictEqual(seen.conditions.ifMatch, '"0x8DCE1"');
  });

  await t.test('the backend refuses a ranged read with no length, which would read the whole blob', async () => {
    const download = t.mock.method(BlockBlobClient.prototype, 'download', async () => ({}));
    await assert.rejects(azure.getRangeStream('etl/abc.pdf', 0, 0), /needs a length/);
    await assert.rejects(require('../../src/storage/minio').getRangeStream('etl/abc.pdf', 0), /needs a length/);
    assert.strictEqual(download.mock.callCount(), 0);
  });

  await t.test('statObject maps contentLength, contentType, etag and lastModified', async () => {
    let seen;
    const lastModified = new Date('2026-10-05T01:02:03Z');
    t.mock.method(BlockBlobClient.prototype, 'getProperties', async function () {
      seen = this.name;
      return {
        contentLength: 48213, contentType: 'application/pdf', etag: '"0x8DCB1A2B3C4D5E6"', lastModified,
        contentMD5: new Uint8Array(Buffer.from('9b2cf535f27731c974343645a3985328', 'hex'))
      };
    });

    assert.deepStrictEqual(await azure.statObject('etl/abc.pdf'), {
      size: 48213, contentType: 'application/pdf', etag: '"0x8DCB1A2B3C4D5E6"',
      contentMd5: '9b2cf535f27731c974343645a3985328', versionId: null, lastModified
    });
    assert.strictEqual(seen, 'etl/abc.pdf');
  });

  /** A HEAD error as the SDK throws it: no body, so the code is in `details`, not `code`. */
  const headError = (statusCode, errorCode) =>
    Object.assign(new Error(errorCode), { statusCode, details: { errorCode } });

  await t.test('statObject is null only for a missing blob', async () => {
    t.mock.method(BlockBlobClient.prototype, 'getProperties', async () => {
      throw headError(404, 'BlobNotFound');
    });

    assert.strictEqual(await azure.statObject('etl/gone.pdf'), null);
  });

  await t.test('statObject reports a missing container and every other failure', async () => {
    // ContainerNotFound is a 404 too, but it means the config is wrong, not that one file is gone.
    for (const err of [headError(404, 'ContainerNotFound'), headError(403, 'AuthorizationFailure'),
      Object.assign(new Error('socket hang up'), { code: 'REQUEST_SEND_ERROR' })]) {
      t.mock.method(BlockBlobClient.prototype, 'getProperties', async () => { throw err; });
      await assert.rejects(azure.statObject('etl/abc.pdf'), err, err.message);
    }
  });

  await t.test('getTags maps the blob index tags of the named blob', async () => {
    let seen;
    t.mock.method(BlockBlobClient.prototype, 'getTags', async function () {
      seen = this.name;
      return { tags: { 'Malware scanning scan result': 'No threats found' } };
    });

    assert.deepStrictEqual(await azure.getTags('etl/abc.pdf'),
      { 'Malware scanning scan result': 'No threats found' });
    assert.strictEqual(seen, 'etl/abc.pdf');
  });

  await t.test('getTags is null on BlobNotFound and reports every other failure', async () => {
    t.mock.method(BlockBlobClient.prototype, 'getTags', async () => {
      throw Object.assign(new Error('BlobNotFound'), { statusCode: 404, code: 'BlobNotFound' });
    });
    assert.strictEqual(await azure.getTags('etl/gone.pdf'), null);

    for (const err of [headError(404, 'ContainerNotFound'), headError(403, 'AuthorizationPermissionMismatch')]) {
      t.mock.method(BlockBlobClient.prototype, 'getTags', async () => { throw err; });
      await assert.rejects(azure.getTags('etl/abc.pdf'), err, err.message);
    }
  });

  /** One blob on a versioned account: deleting the base blob keeps its versions; the current version
   *  cannot be deleted by id. A version delete fails with `versionFails`, 403 = no deleteBlobVersion. */
  const versionedBlob = ({ versionFails, rewriteAfterStat = false } = {}) => {
    const state = { current: 'v2', versions: new Set(['v1', 'v2']) };
    const getProperties = async () => {
      if (!state.current) throw headError(404, 'BlobNotFound');
      const props = { contentLength: 1, etag: `"0x${state.current}"`, versionId: state.current };
      if (rewriteAfterStat) {
        rewriteAfterStat = false;
        state.current = 'v3';
        state.versions.add('v3');
      }
      return props;
    };
    // The base blob is a BlockBlobClient and withVersion hands back a BlobClient.
    for (const proto of [BlobClient.prototype, BlockBlobClient.prototype]) {
      t.mock.method(proto, 'getProperties', getProperties);
      t.mock.method(proto, 'deleteIfExists', deleteIfExists);
    }
    async function deleteIfExists(opts) {
      const versionId = new URL(this.url).searchParams.get('versionid');
      if (!versionId) {
        if (opts && opts.conditions && opts.conditions.ifMatch !== `"0x${state.current}"`) {
          throw headError(412, 'ConditionNotMet');
        }
        const existed = Boolean(state.current);
        state.current = null;
        return { succeeded: existed };
      }
      if (versionFails) throw headError(versionFails, 'VersionDeleteFailed');
      if (versionId === state.current) throw headError(403, 'OperationNotAllowedOnRootBlob');
      return { succeeded: state.versions.delete(versionId) };
    }
    return state;
  };

  await t.test('deleting the current version of a backup removes the blob and that version', async () => {
    // dropBackup deletes by the version its copy returned; a BACKUP_EXISTS would follow if it stayed.
    const state = versionedBlob();

    await azure.removeObject('pdf-title-backup/etl/abc.pdf', { versionId: 'v2' });

    assert.strictEqual(await azure.statObject('pdf-title-backup/etl/abc.pdf'), null);
    assert.deepStrictEqual([...state.versions], ['v1']);
  });

  await t.test('a refused version delete is logged, and the blob is still gone', async () => {
    const { logger } = require('../../src/utils/logger');
    const warned = t.mock.method(logger, 'warn', () => {});
    const state = versionedBlob({ versionFails: 403 });

    await azure.removeObject('pdf-title-backup/etl/abc.pdf', { versionId: 'v2' });

    assert.strictEqual(await azure.statObject('pdf-title-backup/etl/abc.pdf'), null);
    assert.ok(state.versions.has('v2'));
    assert.strictEqual(warned.mock.callCount(), 1);
  });

  await t.test('a version delete that fails other than 403 is reported, not logged away', async () => {
    const { logger } = require('../../src/utils/logger');
    const warned = t.mock.method(logger, 'warn', () => {});
    const state = versionedBlob({ versionFails: 500 });

    await assert.rejects(azure.removeObject('pdf-title-backup/etl/abc.pdf', { versionId: 'v2' }),
      { statusCode: 500 });

    assert.ok(state.versions.has('v2'));
    assert.strictEqual(warned.mock.callCount(), 0);
  });

  await t.test('a blob rewritten after the stat is not deleted with the old version', async () => {
    const state = versionedBlob({ rewriteAfterStat: true });

    await assert.rejects(azure.removeObject('pdf-title-backup/etl/abc.pdf', { versionId: 'v2' }),
      { statusCode: 412 });

    assert.strictEqual(state.current, 'v3');
    assert.deepStrictEqual([...state.versions], ['v1', 'v2', 'v3']);
  });

  await t.test('deleting an older version leaves the current blob alone', async () => {
    const state = versionedBlob();

    await azure.removeObject('pdf-title-backup/etl/abc.pdf', { versionId: 'v1' });

    assert.strictEqual(state.current, 'v2');
    assert.deepStrictEqual([...state.versions], ['v2']);
  });

  await t.test('the container is NEVER created on demand', async () => {
    // Auto-creating would turn a configuration typo into a working-but-empty store. A user
    // delegation SAS also requires the container to already exist.
    t.mock.method(BlockBlobClient.prototype, 'uploadFile', async () => {});
    const src = require('fs').readFileSync(
      require.resolve('../../src/storage/azureBlob'), 'utf8');
    assert.ok(!/createIfNotExists|\.create\(/.test(src));
  });
});
