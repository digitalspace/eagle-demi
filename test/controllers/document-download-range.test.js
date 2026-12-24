'use strict';

// The stream cap applies to the bytes of one answer, so the edge can fetch a large file in pieces.
// An anonymous edge-stamped caller is never sent to the store's URL: it gets the bytes, a 404 or a 503.

process.env.NODE_ENV = 'test';
// Before src/config is first required: the audit writer is inert without these.
process.env.AUDIT_DCR_ENDPOINT = 'https://dcr-test.canadacentral-1.ingest.monitor.azure.com';
process.env.AUDIT_DCR_IMMUTABLE_ID = 'dcr-testimmutableid';

const test = require('node:test');
const assert = require('node:assert');
const { once } = require('events');
const { Readable } = require('stream');
const storage = require('../../src/storage');
const azureBlob = require('../../src/storage/azureBlob');
const { logger } = require('../../src/utils/logger');
const config = require('../../src/config');
const controller = require('../../src/controllers/nosql/document');
const audit = require('../../src/utils/audit');
const { useConfig } = require('../helpers/use-config');
const {
  URL_WITH_DISPOSITION, DOC, BYTES, STAT, LAST_MODIFIED, PATH, req, res, stored, get, holdOpen
} = require('../helpers/download-stream');

// A fake value: fromEdge compares the request header against config.edgeSecret.
const EDGE = { 'x-edge-secret': 'edge-secret-for-download-range-suite' };
// Verified auth with no privileged role, as a public-tier API key resolves.
const KEY_USER = { realm_access: { roles: [] } };

// Both streams (analytics and audit) land here instead of the ingestion API.
const sent = [];
audit._setTransport(async (stream, batch) => { sent.push(...batch.map(row => ({ stream, ...row }))); });

/** Takes a slot with a read that never ends, freed when the test ends. */
async function holdSlot(t, open, request) {
  open.mock.mockImplementationOnce(async () => {
    const source = new Readable({ read() {} });
    source.push(BYTES);
    return source;
  });
  const held = await holdOpen(request);
  const source = await open.mock.calls.at(-1).result;
  t.after(async () => {
    held.destroy();
    await once(source, 'close');
  });
}

/** The handler called directly; a streamed body is drained into `bytes` to free its slot. */
async function getAs(user, headers) {
  const out = res();
  await controller.downloadDocument(req({ user, headers, query: { inline: '1' } }), out);
  if (out.streamed) out.bytes = Buffer.concat(await out.body.toArray());
  return out;
}

/** A store stat that never answers; 3 s of fake time pass once the handler is waiting on it. */
const stall = t => () => {
  setImmediate(() => t.mock.timers.tick(3000));
  return new Promise(() => {});
};
const reset = () => async () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); };

test('stream mode caps each answer, not the file', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const {
    downloadStreamMaxBytes, downloadStreamMaxConcurrent, downloadStreamEdgeMaxConcurrent, edgeSecret
  } = config;
  t.afterEach(() => Object.assign(config, {
    downloadStreamMaxBytes, downloadStreamMaxConcurrent, downloadStreamEdgeMaxConcurrent, edgeSecret
  }));

  await t.test('an unranged request for a file over the cap is the inline 302, no-store', async (t) => {
    config.downloadStreamMaxBytes = BYTES.length - 1;
    const { presign, open } = stored(t);
    t.mock.method(logger, 'info', () => {});
    const { res: r } = await get();
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), URL_WITH_DISPOSITION);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(presign.mock.calls[0].arguments[1].inlineType, 'application/pdf');
    assert.equal(open.mock.callCount(), 0);
  });

  await t.test('a range within the cap of a file over the cap answers 206', async (t) => {
    config.downloadStreamMaxBytes = 1024;
    const { presign } = stored(t);
    const { res: r, body } = await get({ range: 'bytes=1024-2047' });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 1024-2047/4096');
    assert.deepEqual(body, BYTES.subarray(1024, 2048));
    assert.equal(presign.mock.callCount(), 0);
  });

  await t.test('an open-ended range over the cap is the 302', async (t) => {
    config.downloadStreamMaxBytes = 1024;
    const { open } = stored(t);
    t.mock.method(logger, 'info', () => {});
    const { res: r } = await get({ range: 'bytes=1024-' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(open.mock.callCount(), 0);
  });

  await t.test('a 304 is answered for a file over the cap', async (t) => {
    config.downloadStreamMaxBytes = BYTES.length - 1;
    const { presign } = stored(t);
    const { res: r } = await get({ 'if-modified-since': LAST_MODIFIED });
    assert.equal(r.status, 304);
    assert.equal(r.headers.get('location'), null);
    assert.equal(presign.mock.callCount(), 0);
  });

  await t.test('an edge piece streams while the edge stream slots are full', async (t) => {
    config.downloadStreamEdgeMaxConcurrent = 1;
    config.edgeSecret = EDGE['x-edge-secret'];
    await holdSlot(t, stored(t).open, { headers: EDGE });
    const { res: r } = await get({ ...EDGE, range: 'bytes=1024-2047' });
    assert.equal(r.status, 206);
  });

  await t.test('a ranged request without the edge stamp at the slot cap gets the 302', async (t) => {
    config.downloadStreamMaxConcurrent = 1;
    config.edgeSecret = EDGE['x-edge-secret'];
    t.mock.method(logger, 'info', () => {});
    await holdSlot(t, stored(t).open);
    const { res: r } = await get({ range: 'bytes=1024-2047' });
    assert.equal(r.status, 302);
  });

  await t.test('a credentialed edge-stamped mid-file piece the store will not open answers 503', async (t) => {
    config.edgeSecret = EDGE['x-edge-secret'];
    const { presign } = stored(t);
    t.mock.method(storage, 'getObjectStream', async () => { throw new Error('refused'); });
    t.mock.method(logger, 'warn', () => {});
    const out = await getAs(KEY_USER, { ...EDGE, range: 'bytes=1024-2047' });
    assert.equal(out.statusCode, 503);
    assert.equal(out.headers['retry-after'], '5');
    assert.equal(out.headers['cache-control'], 'no-store');
    assert.equal(presign.mock.callCount(), 0);
  });

  await t.test('a failed stat on an edge-stamped request answers 503, not the 302', async (t) => {
    config.edgeSecret = EDGE['x-edge-secret'];
    const { presign } = stored(t);
    const statObject = t.mock.method(storage, 'statObject', async () => { throw new Error('store down'); });
    t.mock.method(logger, 'warn', () => {});
    const { res: r } = await get(EDGE);
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('retry-after'), '5');
    assert.equal(presign.mock.callCount(), 0);
    assert.equal(statObject.mock.callCount(), 1, 'a plain store error is not asked again');
  });

  for (const [what, first] of [['times out', stall], ['resets', reset]]) {
    await t.test(`an edge-stamped stat that ${what} once is asked again and streams`, async (t) => {
      config.edgeSecret = EDGE['x-edge-secret'];
      const { statObject } = stored(t);
      statObject.mock.mockImplementationOnce(first(t));
      const warn = t.mock.method(logger, 'warn', () => {});
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const out = await getAs(undefined, EDGE);
      assert.equal(out.statusCode, 200);
      assert.deepEqual(out.bytes, BYTES);
      assert.equal(statObject.mock.callCount(), 2);
      const retries = warn.mock.calls.filter(c => c.arguments[0].startsWith('[Document Controller] stream stat retry'));
      assert.equal(retries.length, 1);
    });
  }

  await t.test('an edge-stamped stat that times out twice answers 503 after one retry', async (t) => {
    config.edgeSecret = EDGE['x-edge-secret'];
    const { presign, statObject } = stored(t);
    statObject.mock.mockImplementation(stall(t));
    t.mock.method(logger, 'warn', () => {});
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const out = await getAs(undefined, EDGE);
    assert.equal(out.statusCode, 503);
    assert.equal(out.headers['retry-after'], '5');
    assert.equal(presign.mock.callCount(), 0);
    assert.equal(statObject.mock.callCount(), 2);
  });

  await t.test('a store open failure on the first piece answers 503, never a Location', async (t) => {
    config.edgeSecret = EDGE['x-edge-secret'];
    const { presign } = stored(t);
    t.mock.method(storage, 'getObjectStream', async () => { throw new Error('refused'); });
    t.mock.method(logger, 'warn', () => {});
    const { res: r } = await get({ ...EDGE, range: 'bytes=0-1023' });
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('retry-after'), '5');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('location'), null);
    assert.equal(presign.mock.callCount(), 0);
  });

  await t.test('an edge-stamped unranged request for a file over the cap streams the whole file', async (t) => {
    config.downloadStreamMaxBytes = BYTES.length - 1;
    config.edgeSecret = EDGE['x-edge-secret'];
    const { presign } = stored(t);
    t.mock.method(logger, 'info', () => {});
    const { res: r, body } = await get(EDGE);
    assert.equal(r.status, 200);
    assert.deepEqual(body, BYTES);
    assert.equal(r.headers.get('content-length'), '4096');
    assert.equal(r.headers.get('location'), null);
    assert.equal(presign.mock.callCount(), 0);
  });

  await t.test('an edge-stamped request at the slot cap answers 503 with Retry-After, never a Location',
    async (t) => {
      config.downloadStreamEdgeMaxConcurrent = 1;
      config.edgeSecret = EDGE['x-edge-secret'];
      t.mock.method(logger, 'info', () => {});
      t.mock.method(logger, 'warn', () => {});
      const { presign, open } = stored(t);
      await holdSlot(t, open, { headers: EDGE });
      const { res: r, body } = await get(EDGE);
      assert.equal(r.status, 503);
      assert.equal(r.headers.get('retry-after'), '5');
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.equal(r.headers.get('location'), null);
      assert.equal(body.toString(), 'Busy, reload in a few seconds.\n');
      assert.equal(presign.mock.callCount(), 0);
    });

  await t.test('an edge-stamped open-ended range takes a stream slot', async (t) => {
    config.downloadStreamEdgeMaxConcurrent = 1;
    config.edgeSecret = EDGE['x-edge-secret'];
    t.mock.method(logger, 'info', () => {});
    t.mock.method(logger, 'warn', () => {});
    await holdSlot(t, stored(t).open, { headers: EDGE });
    const { res: r } = await get({ ...EDGE, range: 'bytes=1024-' });
    assert.equal(r.status, 503);
  });

  await t.test('an edge-stamped closed range over 8 MiB takes a stream slot', async (t) => {
    config.downloadStreamEdgeMaxConcurrent = 1;
    config.edgeSecret = EDGE['x-edge-secret'];
    t.mock.method(logger, 'info', () => {});
    t.mock.method(logger, 'warn', () => {});
    await holdSlot(t, stored(t, { stat: { ...STAT, size: 16 * 1024 * 1024 } }).open, { headers: EDGE });
    const { res: r } = await get({ ...EDGE, range: `bytes=0-${8 * 1024 * 1024}` });
    assert.equal(r.status, 503);
  });

  await t.test('an edge-stamped inline request for a type not shown inline streams as an attachment',
    async (t) => {
      config.edgeSecret = EDGE['x-edge-secret'];
      t.mock.method(logger, 'info', () => {});
      const { presign } = stored(t, { doc: { ...DOC, mimeType: 'application/zip' } });
      await audit.flush();
      sent.length = 0;
      const { res: r, body } = await get(EDGE);
      assert.equal(r.status, 200);
      assert.deepEqual(body, BYTES);
      assert.equal(r.headers.get('content-type'), 'application/octet-stream');
      assert.match(r.headers.get('content-disposition'), /^attachment;/);
      assert.equal(presign.mock.callCount(), 0);
      await audit.flush();
      // A save, not a view: the analytics event carries no `inline` mark.
      assert.deepStrictEqual(sent.find(row => row.stream === audit.EVENTS_STREAM).Detail, {});
    });

  await t.test('an edge-stamped request for a missing object answers 404', async (t) => {
    config.edgeSecret = EDGE['x-edge-secret'];
    const { presign } = stored(t, { stat: null });
    const { res: r } = await get(EDGE);
    assert.equal(r.status, 404);
    assert.equal(r.headers.get('location'), null);
    assert.equal(presign.mock.callCount(), 0);
  });

  await t.test('an edge-stamped request for an empty file answers 200 with no body', async (t) => {
    config.edgeSecret = EDGE['x-edge-secret'];
    t.mock.method(logger, 'warn', () => {});
    const { presign, open } = stored(t, { stat: { ...STAT, size: 0 } });
    const { res: r, body } = await get(EDGE);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-length'), '0');
    assert.equal(body.length, 0);
    assert.equal(r.headers.get('location'), null);
    assert.equal(presign.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
  });

  await t.test('a direct caller at its slot cap leaves edge stream slots free', async (t) => {
    config.downloadStreamMaxConcurrent = 1;
    config.downloadStreamEdgeMaxConcurrent = 1;
    config.edgeSecret = EDGE['x-edge-secret'];
    t.mock.method(logger, 'info', () => {});
    await holdSlot(t, stored(t).open);
    const { res: r, body } = await get(EDGE);
    assert.equal(r.status, 200);
    assert.deepEqual(body, BYTES);
  });

  await t.test('a credentialed edge-stamped request over the cap keeps the 302', async (t) => {
    config.downloadStreamMaxBytes = BYTES.length - 1;
    config.edgeSecret = EDGE['x-edge-secret'];
    const { open } = stored(t);
    t.mock.method(logger, 'info', () => {});
    const out = await getAs(KEY_USER, EDGE);
    assert.equal(out.statusCode, 302);
    assert.equal(out.headers.location, URL_WITH_DISPOSITION);
    assert.equal(open.mock.callCount(), 0);
  });

  await t.test('a credentialed edge-stamped request at the direct slot cap gets the 302', async (t) => {
    config.downloadStreamMaxConcurrent = 1;
    config.downloadStreamEdgeMaxConcurrent = 0;
    config.edgeSecret = EDGE['x-edge-secret'];
    t.mock.method(logger, 'info', () => {});
    await holdSlot(t, stored(t).open);
    const out = await getAs(KEY_USER, EDGE);
    assert.equal(out.statusCode, 302);
    assert.equal(out.headers.location, URL_WITH_DISPOSITION);
  });

  await t.test('a cap of 0 sends an anonymous edge-stamped request to the 302', async (t) => {
    config.downloadStreamMaxBytes = 0;
    config.edgeSecret = EDGE['x-edge-secret'];
    const { open } = stored(t);
    const { res: r } = await get(EDGE);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), URL_WITH_DISPOSITION);
    assert.equal(open.mock.callCount(), 0);
  });
});

test('a download with two stores set up', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const OTHER_LINK = 'https://other.example/report.pdf';
  const JSON_PATH = `/api/documents/${DOC.id}/download`;
  const has = async () => STAT;
  const missing = async () => null;
  const refuses = async () => { throw Object.assign(new Error('credentials required'), { code: 'AccessDenied' }); };

  /** NRS as the main store, its stat answered by `main`; Azure's by `other`. */
  function twoStores(t, { main, other }) {
    useConfig(t, {
      azureStorageAccount: 'docsacct', azureStorageContainer: 'documents', storeSyncStateContainer: 'sync-state',
      minioKeyPrefix: '', minioAccess: 'id', minioSecret: 'value'
    });
    t.mock.method(logger, 'warn', () => {});
    const { presign, open, statObject } = stored(t);
    statObject.mock.mockImplementation(main);
    t.mock.method(azureBlob, 'statObject', other);
    t.mock.method(azureBlob, 'getDownloadUrl', async () => OTHER_LINK);
    t.mock.method(azureBlob, 'getRangeStream', async (key, offset, length) =>
      Readable.from([BYTES.subarray(offset, offset + length)]));
    return { presign, open };
  }

  async function head() {
    const out = res();
    await controller.downloadDocument(req({ method: 'HEAD' }), out);
    return out;
  }

  await t.test('a file the main store lacks is linked, streamed and stat from the other', async (t) => {
    const { presign, open } = twoStores(t, { main: missing, other: has });

    assert.equal(JSON.parse((await get({}, JSON_PATH)).body).url, OTHER_LINK);
    assert.equal((await get({}, `${JSON_PATH}?redirect=1`)).res.headers.get('location'), OTHER_LINK);
    const { res: r, body } = await get({ range: 'bytes=0-1023' });
    assert.equal(r.status, 206);
    assert.deepEqual(body, BYTES.subarray(0, 1024));
    const headed = await head();
    assert.equal(headed.statusCode, 200);
    assert.equal(headed.headers['content-length'], '4096');
    assert.equal(presign.mock.callCount() + open.mock.callCount(), 0, 'the main store gave no link and no bytes');
  });

  await t.test('an inline view over the cap is sent to the store that holds the file', async (t) => {
    useConfig(t, { downloadStreamMaxBytes: BYTES.length - 1 });
    t.mock.method(logger, 'info', () => {});
    twoStores(t, { main: missing, other: has });
    assert.equal((await get()).res.headers.get('location'), OTHER_LINK);
  });

  await t.test('a file neither store holds is a 404 in every mode', async (t) => {
    const { presign } = twoStores(t, { main: missing, other: missing });
    for (const path of [JSON_PATH, `${JSON_PATH}?redirect=1`, PATH]) {
      assert.equal((await get({}, path)).res.status, 404, path);
    }
    assert.equal((await head()).statusCode, 404);
    assert.equal(presign.mock.callCount(), 0);
  });

  await t.test('with both stores down the link is signed on the main one', async (t) => {
    twoStores(t, { main: reset(), other: reset() });
    assert.equal(JSON.parse((await get({}, JSON_PATH)).body).url, URL_WITH_DISPOSITION);
  });

  await t.test('a main store that refuses the secret is a 500 when the other lacks the file', async (t) => {
    const { presign } = twoStores(t, { main: refuses, other: missing });
    t.mock.method(logger, 'error', () => {});
    assert.equal((await get({}, JSON_PATH)).res.status, 500);
    assert.equal(presign.mock.callCount(), 0);
  });
});
