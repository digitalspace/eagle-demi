'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const config = require('../../src/config');

// The backend is named explicitly and an unknown one throws: inferring it from whichever config
// is set routes document bytes through the wrong store.

test('backend selection', async (t) => {
  const load = (backend) => {
    const key = require.resolve('../../src/storage');
    delete require.cache[key];
    const prev = config.storageBackend;
    config.storageBackend = backend;
    try {
      return require('../../src/storage');
    } finally {
      config.storageBackend = prev;
      delete require.cache[key];
    }
  };

  await t.test('defaults to minio', () => {
    assert.strictEqual(config.storageBackend, 'minio');
  });

  await t.test('an unknown backend throws at load rather than falling back', () => {
    assert.throws(() => load('s3'), /unknown STORAGE_BACKEND "s3"/);
    assert.throws(() => load(''), /unknown STORAGE_BACKEND/);
    assert.throws(() => load(undefined), /unknown STORAGE_BACKEND/);
  });

  await t.test('both backends load and expose the same operations', () => {
    // Parity is the property: STORAGE_BACKEND is meant to be a config flip, and a method one
    // backend has and the other does not turns that flip into a runtime crash on one path.
    for (const name of ['minio', 'azureBlob']) {
      const backend = require(`../../src/storage/${name}`);
      for (const op of ['getBuffer', 'getObjectStream', 'getRangeStream', 'getDownloadUrl', 'getUploadUrl',
        'copyObject', 'statObject', 'putFile', 'putObjectStream', 'removeObject', 'describe', 'uploadHeaders']) {
        assert.strictEqual(typeof backend[op], 'function', `${name}.${op}`);
      }
    }
    // The facade forwards everything the app uses; the copy script talks to a backend directly
    // and needs getBuffer/describe, which is why those two stay off this list.
    for (const op of ['getDownloadUrl', 'getUploadUrl', 'copyObject', 'statObject', 'putFile',
      'getObjectStream', 'putObjectStream', 'removeObject', 'readRange', 'uploadHeaders']) {
      assert.strictEqual(typeof load('minio')[op], 'function', `facade.${op}`);
    }
  });

  await t.test('a PUT through an Azure SAS gets the blob type it needs; minio gets none', () => {
    // Put Blob refuses a request without x-ms-blob-type; S3 has no such header.
    assert.strictEqual(load('azure').uploadHeaders()['x-ms-blob-type'], 'BlockBlob');
    assert.deepStrictEqual(load('minio').uploadHeaders(), {});
  });

  await t.test('describe() exposes no secret', (st) => {
    const prev = { minioAccess: config.minioAccess, minioSecret: config.minioSecret };
    Object.assign(config, { minioAccess: 'access-id-7f3a', minioSecret: 'secret-value-9c1e' });
    st.after(() => Object.assign(config, prev));

    const described = JSON.stringify(require('../../src/storage/minio').describe());

    assert.doesNotMatch(described, /access-id-7f3a|secret-value-9c1e/);
    assert.doesNotMatch(described, /secret|accessKey|password/i);
  });
});

// The backend applies the key prefix, never the call site, so every caller reads the same key.

test('minio backend', async (t) => {
  const minio = require('../../src/storage/minio');
  const original = config.minioKeyPrefix;
  t.beforeEach(() => { config.minioKeyPrefix = 'ozwdez'; });
  t.afterEach(() => { config.minioKeyPrefix = original; t.mock.restoreAll(); });

  const Minio = require('minio');

  const PDF = 'ozwdez/etl/site-c/abc.pdf';
  const SOURCE = (async function* () { yield Buffer.from('%PDF-1.5'); })();
  const LAST_MODIFIED = new Date('2026-10-05T01:02:03Z');
  /** The bucket and the arguments a row names; optional ones the SDK defaults after them are not pinned. */
  const leadingArgs = (call, row) => call.slice(0, 1 + row.args.length);

  /** Each row: the client method the operation reaches, what it replies, and the leading client arguments after the bucket. */
  const KEYED_OPS = [
    {
      op: 'getBuffer drains the object at the prefixed key',
      method: 'getObject',
      reply: () => (async function* () { yield Buffer.from('%PDF-'); yield Buffer.from('1.5'); })(),
      call: () => minio.getBuffer('etl/site-c/abc.pdf'),
      args: [PDF],
      returns: Buffer.from('%PDF-1.5')
    },
    {
      op: 'getDownloadUrl presigns the prefixed key for the expiry asked',
      method: 'presignedGetObject',
      reply: () => 'https://example.invalid/signed',
      call: () => minio.getDownloadUrl('etl/site-c/abc.pdf', { expirySeconds: 120 }),
      args: [PDF, 120, {}],
      returns: 'https://example.invalid/signed'
    },
    {
      op: 'removeObject deletes the prefixed key',
      method: 'removeObject',
      reply: () => undefined,
      call: () => minio.removeObject('zips/abc.zip'),
      args: ['ozwdez/zips/abc.zip'],
      returns: undefined
    },
    {
      op: 'removeObject with a versionId deletes that version of the prefixed key',
      method: 'removeObject',
      reply: () => undefined,
      call: () => minio.removeObject('pdf-title-backup/etl/abc.pdf', { versionId: 'v9' }),
      args: ['ozwdez/pdf-title-backup/etl/abc.pdf', { versionId: 'v9' }],
      returns: undefined
    },
    {
      op: 'statObject reads the prefixed key and maps size, type, etag, version and date',
      method: 'statObject',
      reply: () => ({
        size: 48213, etag: '9b2cf535f27731c974343645a3985328', versionId: 'v7', lastModified: LAST_MODIFIED,
        metaData: { 'content-type': 'application/pdf' }
      }),
      call: () => minio.statObject('etl/site-c/abc.pdf'),
      args: [PDF],
      returns: {
        size: 48213, contentType: 'application/pdf', etag: '9b2cf535f27731c974343645a3985328',
        contentMd5: '9b2cf535f27731c974343645a3985328', versionId: 'v7', lastModified: LAST_MODIFIED
      }
    },
    {
      op: 'putFile stores under the prefixed key and returns it',
      method: 'fPutObject',
      reply: () => undefined,
      call: () => minio.putFile('12345/abc.pdf', '/tmp/x.pdf', 'application/pdf'),
      args: ['ozwdez/12345/abc.pdf', '/tmp/x.pdf', { 'Content-Type': 'application/pdf' }],
      returns: 'ozwdez/12345/abc.pdf'
    }
  ];

  for (const row of KEYED_OPS) {
    await t.test(row.op, async () => {
      const calls = [];
      t.mock.method(Minio.Client.prototype, 'bucketExists', async () => true);
      t.mock.method(Minio.Client.prototype, row.method, async (bucket, ...args) => {
        calls.push([bucket, ...args]);
        return row.reply();
      });

      const returned = await row.call();

      assert.strictEqual(calls.length, 1);
      assert.deepStrictEqual(leadingArgs(calls[0], row), [config.minioBucket, ...row.args]);
      assert.deepStrictEqual(returned, row.returns);
    });
  }

  await t.test('getObjectStream hands back the client stream at the prefixed key, undrained', async () => {
    const calls = [];
    t.mock.method(Minio.Client.prototype, 'bucketExists', async () => true);
    t.mock.method(Minio.Client.prototype, 'getObject', async (bucket, key) => { calls.push([bucket, key]); return SOURCE; });

    const returned = await minio.getObjectStream('etl/site-c/abc.pdf');

    assert.deepStrictEqual(calls, [[config.minioBucket, PDF]]);
    assert.strictEqual(returned, SOURCE);
  });

  await t.test('a download URL is never issued without an expiry', async () => {
    let seenExpiry;
    t.mock.method(Minio.Client.prototype, 'presignedGetObject', async (b, k, expiry) => {
      seenExpiry = expiry;
      return 'https://example.invalid/signed';
    });

    await minio.getDownloadUrl('etl/abc.pdf');
    assert.ok(seenExpiry > 0 && seenExpiry <= 3600, `default expiry ${seenExpiry} unreasonable`);
  });

  await t.test('a download URL for a named file forces an attachment', async () => {
    // Safari ignores `download` on a cross-origin <a>, so a zip whose URL does not say
    // attachment renders in the tab instead of downloading.
    let seenHeaders;
    t.mock.method(Minio.Client.prototype, 'presignedGetObject', async (b, k, e, headers) => {
      seenHeaders = headers;
      return 'https://example.invalid/signed';
    });

    await minio.getDownloadUrl('zips/abc.zip', { fileName: 'epic-documents-1.zip' });
    assert.strictEqual(
      seenHeaders['response-content-disposition'],
      "attachment; filename=\"epic-documents-1.zip\"; filename*=UTF-8''epic-documents-1.zip"
    );
    assert.strictEqual(seenHeaders['response-content-type'], undefined);
  });

  await t.test('an inline type signs inline and that Content-Type', async () => {
    // The store may hold a PDF as octet-stream, which a browser saves instead of showing.
    let seenHeaders;
    t.mock.method(Minio.Client.prototype, 'presignedGetObject', async (b, k, e, headers) => {
      seenHeaders = headers;
      return 'https://example.invalid/signed';
    });

    await minio.getDownloadUrl('etl/abc.pdf', { fileName: 'Site C.pdf', inlineType: 'application/pdf' });
    assert.strictEqual(seenHeaders['response-content-disposition'],
      "inline; filename=\"Site C.pdf\"; filename*=UTF-8''Site%20C.pdf");
    assert.strictEqual(seenHeaders['response-content-type'], 'application/pdf');
  });

  await t.test('an unsized upload is multiparted in 64 MiB pieces, not 528 MiB ones', async () => {
    let client;
    t.mock.method(Minio.Client.prototype, 'putObject', async function () { client = this; });

    await minio.putObjectStream(
      'zips/abc.zip', require('stream').Readable.from(['x']), 'application/zip');

    // With no size the SDK assumes 5 TB and climbs to 528 MiB buffered parts; host.json's
    // one-zip-per-instance memory budget assumes 64 MiB.
    assert.strictEqual(client.calculatePartSize(client.maxObjectSize), 64 * 1024 * 1024);
  });

  await t.test('putObjectStream omits the size, so the SDK multiparts the stream', async () => {
    // A zip is written while it is still being built: passing a byte count would mean knowing
    // the length up front, and passing a wrong one truncates the object.
    let seenKey, seenSize, seenMeta;
    t.mock.method(Minio.Client.prototype, 'putObject', async (b, key, stream, size, meta) => {
      seenKey = key; seenSize = size; seenMeta = meta;
      return {};
    });

    const stored = await minio.putObjectStream(
      'zips/abc.zip', require('stream').Readable.from(['x']), 'application/zip');
    assert.strictEqual(seenKey, 'ozwdez/zips/abc.zip');
    assert.strictEqual(seenSize, undefined);
    assert.strictEqual(seenMeta['Content-Type'], 'application/zip');
    assert.strictEqual(stored, 'ozwdez/zips/abc.zip');
  });

  await t.test('removeObject treats an already-deleted key as done', async () => {
    // The sweeper re-runs over rows a retry may have half-cleared; a 404 there is not a failure.
    t.mock.method(Minio.Client.prototype, 'removeObject', async () => {
      const err = new Error('The specified key does not exist.');
      err.code = 'NoSuchKey';
      throw err;
    });

    await assert.doesNotReject(minio.removeObject('zips/gone.zip'));
  });

  await t.test('removeObject still reports a failure that is not a missing key', async () => {
    t.mock.method(Minio.Client.prototype, 'removeObject', async () => {
      const err = new Error('Access Denied');
      err.code = 'AccessDenied';
      throw err;
    });

    await assert.rejects(minio.removeObject('zips/abc.zip'), /Access Denied/,
      'swallowing this would report a permission problem as a completed sweep');
  });


  await t.test('statObject gives a null date, not an Invalid Date, when the store sends none', async () => {
    t.mock.method(Minio.Client.prototype, 'statObject', async () => ({
      size: 1, etag: 'x', lastModified: new Date(undefined), metaData: {}
    }));

    assert.strictEqual((await minio.statObject('etl/abc.pdf')).lastModified, null);
  });

  await t.test('statObject has no contentMd5 for a multipart etag, which is not an md5', async () => {
    t.mock.method(Minio.Client.prototype, 'statObject', async () => ({
      size: 1, etag: '9b2cf535f27731c974343645a3985328-3', lastModified: LAST_MODIFIED, metaData: {}
    }));

    assert.strictEqual((await minio.statObject('etl/abc.pdf')).contentMd5, null);
  });

  // A bodiless HEAD 404 is `NotFound`, a server that sends a body says `NoSuchKey`.
  for (const fault of [{ code: 'NotFound' }, { code: 'NoSuchKey' }, { statusCode: 404 }]) {
    await t.test(`statObject is null for a missing key (${JSON.stringify(fault)})`, async () => {
      t.mock.method(Minio.Client.prototype, 'statObject', async () => {
        throw Object.assign(new Error('Not Found'), fault);
      });

      assert.strictEqual(await minio.statObject('etl/gone.pdf'), null);
    });
  }

  await t.test('statObject reports any other failure', async () => {
    t.mock.method(Minio.Client.prototype, 'statObject', async () => {
      throw Object.assign(new Error('Access Denied'), { code: 'AccessDenied' });
    });

    await assert.rejects(minio.statObject('etl/abc.pdf'), /Access Denied/,
      'a permission fault read as "missing" would answer 404 for a file that is there');
  });

  await t.test('a missing bucket is created before the first upload', async () => {
    let made = false;
    t.mock.method(Minio.Client.prototype, 'bucketExists', async () => false);
    t.mock.method(Minio.Client.prototype, 'makeBucket', async () => { made = true; });
    t.mock.method(Minio.Client.prototype, 'fPutObject', async () => {});

    await minio.putFile('12345/abc.pdf', '/tmp/x.pdf');
    assert.ok(made);
  });
});

// A short presigned PUT for one original is the title worker's only write. Signed by the real SDK
// offline: an explicit region skips the bucket lookup.

test('upload URLs and backup copies', async (t) => {
  const Minio = require('minio');
  const { presignSignatureV4 } = require('minio/dist/main/signing.js');
  const { logger } = require('../../src/utils/logger');
  const prev = {
    minioAccess: config.minioAccess, minioSecret: config.minioSecret, minioHost: config.minioHost,
    minioPort: config.minioPort, minioSsl: config.minioSsl, minioBucket: config.minioBucket,
    minioKeyPrefix: config.minioKeyPrefix, storageBackend: config.storageBackend
  };
  const fresh = ['../../src/storage', '../../src/storage/minio'].map((p) => require.resolve(p));
  const KEY = 'etl/site-c/5f1e2d3c4b5a69788796a5b4.pdf';
  const MD5 = '1B2M2Y8AsgTpgAmY7PhCfg==';
  let storage;
  let logged;

  t.beforeEach(() => {
    Object.assign(config, {
      minioAccess: 'test-access', minioSecret: 'test-secret', minioHost: 'objects.example.invalid',
      minioPort: 443, minioSsl: true, minioBucket: 'zdspnb', minioKeyPrefix: 'ozwdez'
    });
    // The MinIO client is cached per module with the credentials it was built with.
    for (const k of fresh) delete require.cache[k];
    storage = require('../../src/storage');
    logged = [];
    for (const level of ['info', 'warn', 'error']) {
      t.mock.method(logger, level, (...args) => { logged.push(JSON.stringify(args)); });
    }
  });
  t.afterEach(() => {
    Object.assign(config, prev);
    for (const k of fresh) delete require.cache[k];
    t.mock.restoreAll();
  });

  /** The SDK's own PUT presign for the same key and instant, with these signed headers. */
  const signedAsPut = (url, headers) => {
    const at = url.searchParams.get('X-Amz-Date')
      .replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z');
    const signer = new Minio.Client({
      endPoint: 'objects.example.invalid', port: 443, useSSL: true, region: config.minioRegion,
      accessKey: 'test-access', secretKey: 'test-secret'
    });
    const request = signer.getRequestOptions({
      method: 'PUT', region: config.minioRegion, bucketName: 'zdspnb', objectName: `ozwdez/${KEY}`,
      headers
    });
    return presignSignatureV4(request, 'test-access', 'test-secret', undefined, config.minioRegion,
      new Date(at), Number(url.searchParams.get('X-Amz-Expires')));
  };

  const refusedKeys = ['../x', '', 'etl/../x.pdf', 'etl/./x.pdf', '/etl/x.pdf', 'etl//x.pdf',
    'etl/x.pdf/', 'etl\\x.pdf', 'etl/x\n.pdf', 'zips/abc.zip', 'pdf-title-backup/etl/x.pdf',
    'ozwdez/pdf-title-backup/etl/x.pdf', 'ozwdez/zips/abc.zip'];
  for (const key of refusedKeys) {
    await t.test(`an upload URL for ${JSON.stringify(key)} is refused`, async () => {
      await assert.rejects(storage.getUploadUrl(key), /upload URL refused/);
    });
  }

  await t.test('an upload URL for a key that is not a string is refused', async () => {
    await assert.rejects(storage.getUploadUrl(undefined), /upload URL refused/);
  });

  for (const expirySeconds of [0, -1, 1.5, 301, 900]) {
    await t.test(`an upload URL with expiry ${expirySeconds} is refused`, async () => {
      await assert.rejects(storage.getUploadUrl(KEY, { expirySeconds }), /expiry must be 1 to 300/);
    });
  }

  await t.test('an upload URL with a malformed contentMd5 is refused', async () => {
    await assert.rejects(storage.getUploadUrl(KEY, { contentMd5: 'd41d8cd98f00b204e9800998ecf8427e' }),
      /contentMd5 is not a base64 MD5/);
  });

  await t.test('signs a PUT for the environment-prefixed original, 300 s by default', async () => {
    const url = new URL(await storage.getUploadUrl(KEY));

    assert.strictEqual(url.pathname, `/zdspnb/ozwdez/${KEY}`);
    assert.strictEqual(url.protocol, 'https:');
    assert.strictEqual(url.searchParams.get('X-Amz-Expires'), '300');
    assert.strictEqual(url.searchParams.get('X-Amz-SignedHeaders'), 'host');
    // Equal to the SDK's PUT signature at the same instant: the method is part of what is signed.
    assert.strictEqual(url.href, signedAsPut(url));
  });

  await t.test('a contentMd5 is signed, so the store can refuse a different body', async () => {
    const url = new URL(await storage.getUploadUrl(KEY, { contentMd5: MD5, expirySeconds: 60 }));

    assert.strictEqual(url.searchParams.get('X-Amz-SignedHeaders'), 'content-md5;host');
    assert.strictEqual(url.searchParams.get('X-Amz-Expires'), '60');
    assert.strictEqual(url.href, signedAsPut(url, { 'content-md5': MD5 }));
    assert.notStrictEqual(url.href, signedAsPut(url, { 'content-md5': 'rL0Y20zC+Fzt72VPzMSk2A==' }));
  });

  await t.test('no signed URL reaches the log, issued or refused', async () => {
    const url = await storage.getUploadUrl(KEY, { contentMd5: MD5 });
    await assert.rejects(storage.getUploadUrl('zips/abc.zip'));
    const sig = new URL(url).searchParams.get('X-Amz-Signature');

    assert.ok(logged.some((line) => line.includes('upload URL issued')), 'issuance not logged');
    assert.ok(logged.some((line) => line.includes('upload URL refused')), 'refusal not logged');
    assert.ok(!logged.some((line) => line.includes(sig) || line.includes('X-Amz-')),
      'a signed URL in a log line is a write credential anyone with log access can use');
  });

  await t.test('the issue log says an MD5 is bound on minio but not on Azure', async (st) => {
    // An Azure SAS signs no headers, so whoever holds it may PUT any body.
    const issued = () => JSON.parse(logged.find((line) => line.includes('upload URL issued')))[1];
    await storage.getUploadUrl(KEY, { contentMd5: MD5 });
    assert.strictEqual(issued().md5Bound, true);

    logged.length = 0;
    st.mock.method(require('../../src/storage/azureBlob'), 'getUploadUrl',
      async () => 'https://demidocsdev.blob.core.windows.net/documents-dev/x?sp=w');
    config.storageBackend = 'azure';
    for (const k of fresh) delete require.cache[k];
    await require('../../src/storage').getUploadUrl(KEY, { contentMd5: MD5 });
    assert.strictEqual(issued().md5Bound, false);
  });

  await t.test('the backend itself refuses a write link with no expiry', async () => {
    await assert.rejects(require('../../src/storage/minio').getUploadUrl(KEY), /needs an expiry/);
  });

  await t.test('a backup copy reports the version it wrote', async () => {
    t.mock.method(Minio.Client.prototype, 'statObject', async () => {
      throw Object.assign(new Error('Not Found'), { code: 'NotFound' });
    });
    t.mock.method(Minio.Client.prototype, 'copyObject', async () => ({ Etag: 'aa11', VersionId: 'v3' }));

    const res = await storage.copyObject(KEY, storage.backupKeyFor(KEY), { ifSourceEtag: 'e7f3' });

    assert.deepStrictEqual(res, { etag: 'aa11', versionId: 'v3' });
  });

  await t.test('a version delete is refused for anything but a backup', async () => {
    // A version of an original is its history; only short-lived backups are deleted by version.
    const remove = t.mock.method(Minio.Client.prototype, 'removeObject', async () => {});
    assert.throws(() => storage.removeObject(KEY, { versionId: 'v1' }), /not a backup/);
    assert.throws(() => storage.removeObject('pdf-title-backup/../x', { versionId: 'v1' }), /not a backup/);
    assert.strictEqual(remove.mock.callCount(), 0);

    await storage.removeObject(storage.backupKeyFor(KEY), { versionId: 'v1' });
    assert.deepStrictEqual(remove.mock.calls[0].arguments.slice(1), [`ozwdez/pdf-title-backup/${KEY}`, { versionId: 'v1' }]);
  });

  await t.test('a backup is never taken over an existing one', async () => {
    // The first backup holds the untouched original; a second would hold an already-titled file.
    t.mock.method(Minio.Client.prototype, 'statObject', async () => ({ size: 1, etag: 'x', metaData: {} }));
    const copy = t.mock.method(Minio.Client.prototype, 'copyObject', async () => ({}));

    await assert.rejects(storage.copyObject(KEY, storage.backupKeyFor(KEY), { ifSourceEtag: 'e7f3' }),
      (err) => err.code === 'BACKUP_EXISTS');
    assert.strictEqual(copy.mock.callCount(), 0);
  });

  await t.test('a restore copies a backup back over the original it was taken from', async () => {
    let headers, dest;
    t.mock.method(Minio.Client.prototype, 'copyObject', async (source, target) => {
      headers = source.getHeaders(); dest = target.Object;
      return { Etag: 'bb22' };
    });

    await storage.copyObject(storage.backupKeyFor(KEY), KEY, { ifSourceEtag: 'aa11' });

    assert.strictEqual(dest, `ozwdez/${KEY}`);
    assert.strictEqual(headers['x-amz-copy-source'], `zdspnb/ozwdez/pdf-title-backup/${KEY}`);
    assert.strictEqual(headers['x-amz-copy-source-if-match'], 'aa11');
  });

  await t.test('a backup copies the original to its backup key, only at the stat etag', async () => {
    // `+` sent raw in the copy source is read by the store as a space, so the source is not found.
    const key = 'etl/brilliant-powerplant-expansion/1041983059473_PhtYT0k+Oyjd78=.pdf';
    t.mock.method(Minio.Client.prototype, 'statObject', async () => {
      throw Object.assign(new Error('Not Found'), { code: 'NotFound' });
    });
    const req = t.mock.method(Minio.Client.prototype, 'makeRequestAsync', async () => Object.assign(
      require('stream').Readable.from([Buffer.from('<CopyObjectResult><ETag>"aa11"</ETag></CopyObjectResult>')]),
      { headers: { etag: '"aa11"' } }));

    const res = await storage.copyObject(key, storage.backupKeyFor(key), { ifSourceEtag: 'e7f3' });

    const { objectName, headers } = req.mock.calls[0].arguments[0];
    assert.strictEqual(headers['x-amz-copy-source'],
      'zdspnb/ozwdez/etl/brilliant-powerplant-expansion/1041983059473_PhtYT0k%2BOyjd78%3D.pdf');
    assert.strictEqual(headers['x-amz-copy-source-if-match'], 'e7f3');
    assert.strictEqual(objectName, `ozwdez/pdf-title-backup/${key}`);
    assert.deepStrictEqual(res, { etag: 'aa11', versionId: null });
  });

  const refusedCopies = [
    ['an arbitrary dest', KEY, 'etl/site-c/other.pdf'],
    ['a dest under the backup prefix that is not the backup of src', KEY, 'pdf-title-backup/etl/other.pdf'],
    ['a restore onto a key the backup was not taken from', `pdf-title-backup/${KEY}`, 'etl/other.pdf'],
    ['a backup of a backup', `pdf-title-backup/${KEY}`, `pdf-title-backup/pdf-title-backup/${KEY}`],
    ['a backup of a zip', 'zips/abc.zip', 'pdf-title-backup/zips/abc.zip'],
    ['a traversal in src', 'etl/../x.pdf', 'pdf-title-backup/etl/../x.pdf'],
    ['a copy onto itself', KEY, KEY]
  ];
  for (const [what, src, dest] of refusedCopies) {
    await t.test(`a copy is refused for ${what}`, async () => {
      const copy = t.mock.method(Minio.Client.prototype, 'copyObject', async () => ({}));
      await assert.rejects(storage.copyObject(src, dest, { ifSourceEtag: 'e7f3' }), /copy refused/);
      assert.strictEqual(copy.mock.callCount(), 0);
    });
  }

  await t.test('a copy without the source etag is refused', async () => {
    await assert.rejects(storage.copyObject(KEY, storage.backupKeyFor(KEY)), /ifSourceEtag is required/);
  });

  // Ranged reads go through the real SDK down to its HTTP request, so the Range header and the
  // versionId query are the ones the store would see.
  const { Readable } = require('stream');
  const storeReturns = (body) => t.mock.method(Minio.Client.prototype, 'makeRequestAsync',
    async () => Readable.from([Buffer.from(body)]));

  await t.test('a ranged read asks for offset to offset+length-1 of the pinned version', async () => {
    const req = storeReturns('0123456789');
    const versionId = 'a1b2/c3+d4=';

    const buf = await storage.readRange(storage.backupKeyFor(KEY), 100, 10, { versionId });

    const { method, objectName, headers, query } = req.mock.calls[0].arguments[0];
    assert.strictEqual(method, 'GET');
    assert.strictEqual(objectName, `ozwdez/pdf-title-backup/${KEY}`);
    assert.strictEqual(headers.range, 'bytes=100-109');
    assert.strictEqual(new URLSearchParams(query).get('versionId'), versionId);
    assert.strictEqual(buf.toString(), '0123456789');
  });

  await t.test('a ranged read with no versionId reads the current object from offset 0', async () => {
    const req = storeReturns('%PDF');
    await storage.readRange(KEY, 0, 4);

    const { headers, query } = req.mock.calls[0].arguments[0];
    assert.strictEqual(headers.range, 'bytes=0-3');
    assert.strictEqual(query, '');
  });

  await t.test('a range past the end of the object returns only the bytes that exist', async () => {
    storeReturns('%%EOF\n');
    const buf = await storage.readRange(KEY, 2000, 64, { versionId: 'v1' });
    assert.strictEqual(buf.toString(), '%%EOF\n');
  });

  await t.test('a store that sends more bytes than asked is refused, not trusted', async () => {
    // A 200 with the whole object instead of a 206: the bytes would not start at the offset.
    storeReturns('%PDF-1.7 the whole object');
    await assert.rejects(storage.readRange(KEY, 9, 4), /more bytes than asked/);
  });

  await t.test(`a ranged read is capped at ${storage.MAX_RANGE_BYTES} bytes`, async () => {
    const req = storeReturns('x');
    await storage.readRange(KEY, 0, storage.MAX_RANGE_BYTES);
    assert.strictEqual(req.mock.calls[0].arguments[0].headers.range, `bytes=0-${storage.MAX_RANGE_BYTES - 1}`);

    await assert.rejects(storage.readRange(KEY, 0, storage.MAX_RANGE_BYTES + 1), /length must be 1 to/);
    assert.strictEqual(req.mock.callCount(), 1);
  });

  const refusedRanges = [
    ['a negative offset', -1, 10, /offset must be/],
    ['a fractional offset', 1.5, 10, /offset must be/],
    ['an offset that is a string', '0', 10, /offset must be/],
    ['an offset past safe integers', 2 ** 53, 10, /offset must be/],
    ['a zero length', 0, 0, /length must be/],
    ['a negative length', 0, -10, /length must be/],
    ['a fractional length', 0, 2.5, /length must be/],
    ['a missing length', 0, undefined, /length must be/]
  ];
  for (const [what, offset, length, reason] of refusedRanges) {
    await t.test(`a ranged read with ${what} is refused`, async () => {
      const req = storeReturns('x');
      await assert.rejects(storage.readRange(KEY, offset, length), reason);
      assert.strictEqual(req.mock.callCount(), 0);
    });
  }

  for (const key of ['../x', 'etl/../x.pdf', 'zips/abc.zip', 'ozwdez/zips/abc.zip',
    'pdf-title-backup/zips/abc.zip', `pdf-title-backup/pdf-title-backup/${KEY}`, undefined]) {
    await t.test(`a ranged read of ${JSON.stringify(key)} is refused`, async () => {
      const req = storeReturns('x');
      await assert.rejects(storage.readRange(key, 0, 10), /range read refused/);
      assert.strictEqual(req.mock.callCount(), 0);
    });
  }

  for (const versionId of ['', 42]) {
    await t.test(`a ranged read with versionId ${JSON.stringify(versionId)} is refused`, async () => {
      await assert.rejects(storage.readRange(KEY, 0, 10, { versionId }), /versionId must be/);
    });
  }

  await t.test('no URL reaches the log from a ranged read, done or refused', async () => {
    t.mock.method(logger, 'debug', (...args) => { logged.push(JSON.stringify(args)); });
    storeReturns('%PDF');
    await storage.readRange(storage.backupKeyFor(KEY), 0, 4, { versionId: 'v1' });
    await assert.rejects(storage.readRange('zips/abc.zip', 0, 4));

    assert.ok(logged.some((line) => line.includes('range read') && line.includes('"bytes":4')), 'read not logged');
    assert.ok(logged.some((line) => line.includes('range read refused')), 'refusal not logged');
    assert.ok(!logged.some((line) => /https?:|objects\.example\.invalid|X-Amz-/.test(line)));
  });

  const drain = async (stream) => Buffer.concat(await stream.toArray()).toString();

  await t.test('a ranged stream asks for offset to offset+length-1 of the pinned version', async () => {
    const req = storeReturns('0123456789');
    const versionId = 'a1b2/c3+d4=';

    const stream = await storage.getObjectStream(KEY, { offset: 100, length: 10, versionId });

    const { objectName, headers, query } = req.mock.calls[0].arguments[0];
    assert.strictEqual(objectName, `ozwdez/${KEY}`);
    assert.strictEqual(headers.range, 'bytes=100-109');
    assert.strictEqual(new URLSearchParams(query).get('versionId'), versionId);
    assert.strictEqual(await drain(stream), '0123456789');
  });

  await t.test('a ranged stream with ifMatch sends the etag quoted, as an If-Match', async () => {
    const req = storeReturns('0123');
    const stream = await storage.getObjectStream(KEY, { offset: 4, length: 4, ifMatch: 'abc123' });
    const { objectName, headers } = req.mock.calls[0].arguments[0];
    assert.strictEqual(objectName, `ozwdez/${KEY}`);
    assert.strictEqual(headers['if-match'], '"abc123"');
    assert.strictEqual(headers.range, 'bytes=4-7');
    assert.strictEqual(await drain(stream), '0123');
  });

  await t.test('ifMatch on a whole-object stream is refused', async () => {
    const req = storeReturns('x');
    await assert.rejects(storage.getObjectStream(KEY, { ifMatch: 'abc' }), /stream read refused/);
    assert.strictEqual(req.mock.callCount(), 0);
  });

  await t.test(`a ranged stream is not capped at ${storage.MAX_RANGE_BYTES} bytes`, async () => {
    const req = storeReturns('x');
    await storage.getObjectStream(KEY, { offset: 0, length: storage.MAX_RANGE_BYTES + 1 });
    assert.strictEqual(req.mock.calls[0].arguments[0].headers.range, `bytes=0-${storage.MAX_RANGE_BYTES}`);
  });

  await t.test('a ranged stream errors when the store sends more bytes than asked', async () => {
    storeReturns('%PDF-1.7 the whole object');
    const stream = await storage.getObjectStream(KEY, { offset: 9, length: 4 });
    await assert.rejects(drain(stream), /more bytes than asked/);
  });

  for (const key of ['../x', 'zips/abc.zip', 'ozwdez/zips/abc.zip', 'pdf-title-backup/zips/abc.zip']) {
    await t.test(`a ranged stream of ${JSON.stringify(key)} is refused`, async () => {
      const req = storeReturns('x');
      await assert.rejects(storage.getObjectStream(key, { offset: 0, length: 10 }), /stream read refused/);
      assert.strictEqual(req.mock.callCount(), 0);
    });
  }

  await t.test('a pinned full read of a zip is refused', async () => {
    const req = storeReturns('x');
    await assert.rejects(storage.getObjectStream('zips/abc.zip', { versionId: 'v1' }), /stream read refused/);
    assert.strictEqual(req.mock.callCount(), 0);
  });

  for (const [what, opts] of [['an offset and no length', { offset: 0 }], ['a length and no offset', { length: 10 }],
    ['a zero length', { offset: 0, length: 0 }], ['a negative offset', { offset: -1, length: 10 }]]) {
    await t.test(`a stream with ${what} is refused`, async () => {
      const req = storeReturns('x');
      await assert.rejects(storage.getObjectStream(KEY, opts), /stream read refused/);
      assert.strictEqual(req.mock.callCount(), 0);
    });
  }

  await t.test('a full stream with no options reads the whole current object', async () => {
    const req = storeReturns('%PDF-1.7 the whole object');

    const stream = await storage.getObjectStream(KEY);

    const { headers, query } = req.mock.calls[0].arguments[0];
    assert.strictEqual(headers.range, undefined);
    assert.strictEqual(query, '');
    assert.strictEqual(await drain(stream), '%PDF-1.7 the whole object');
  });

  await t.test('a full stream with a versionId reads the whole of that version', async () => {
    const req = storeReturns('%PDF');
    await storage.getObjectStream(KEY, { versionId: 'v3' });

    const { headers, query } = req.mock.calls[0].arguments[0];
    assert.strictEqual(headers.range, undefined);
    assert.strictEqual(new URLSearchParams(query).get('versionId'), 'v3');
  });
});
