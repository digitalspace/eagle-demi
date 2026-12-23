'use strict';

/**
 * POST /documents/:id/chunks with no text (placeholder-only OCR markdown, or a reported `error`):
 * replacing the stored chunks with none erased good text.
 */

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const { Readable } = require('node:stream');

const documents = require('../../../src/repositories/documents');
const chunks = require('../../../src/repositories/chunks');
const { EMPTY_RESULT_REFUSED } = require('../../../src/domain/document-ingest');
const documentController = require('../../../src/controllers/nosql/document');
const { logger } = require('../../../src/utils/logger');
const { mockRes } = require('../../helpers/mock-res');

const SYSADMIN = { realm_access: { roles: ['sysadmin'] } };
const WRITER = { realm_access: { roles: ['demi-service-write'] } };
const DOC = { id: 'd1', projectId: '207', read: ['staff', 'sysadmin'], isPublished: false };
const WITH_CHUNKS = {
  ...DOC, contentPageCount: 5, pageNumbered: true, pageCount: 3,
  chunkIngestFailures: 1, chunkIngestFailedAt: new Date().toISOString()
};
const PROVENANCE = { path: 'ocr', engine: 'rapidocr' };
const PLACEHOLDERS = ['<!-- image -->', '<!-- image -->'];

const jsonReq = (query = {}, user = SYSADMIN) =>
  ({ params: { id: 'd1' }, query, user, body: { markdown: PLACEHOLDERS.join('\f'), extraction: PROVENANCE } });

const streamReq = (query = {}, user = SYSADMIN) => ({
  params: { id: 'd1' }, query, user, is: (type) => type === 'application/x-ndjson',
  stream: Readable.from([{ extraction: PROVENANCE }, ...PLACEHOLDERS].map(l => `${JSON.stringify(l)}\n`))
});

/** Stubs the row and every chunk write; `patched` merges the document patches. */
function stub(t, doc) {
  const state = { patched: {} };
  t.mock.method(documents, 'getById', async () => doc);
  t.mock.method(documents, 'patchExtraction', async (id, pid, fields) => {
    Object.assign(state.patched, fields); return {};
  });
  const written = async (a, id, items) => ({ succeeded: items.length, failed: 0, statusCounts: {} });
  state.replace = t.mock.method(chunks, 'replaceForDocument', written);
  state.upsert = t.mock.method(chunks, 'upsertBatch', written);
  state.surplus = t.mock.method(chunks, 'deleteSurplus', async () => ({ succeeded: 5, failed: 0 }));
  state.warn = t.mock.method(logger, 'warn', () => {});
  return state;
}

async function ingest(req) {
  const res = mockRes();
  await documentController.ingestChunks(req, res);
  return res;
}

function assertRefused(state, res) {
  assert.deepStrictEqual(res.body, { id: 'd1', chunks: 0, recordedError: true });
  assert.ok(state.patched.contentExtractionError.startsWith(EMPTY_RESULT_REFUSED));
  assert.match(state.patched.contentExtractionError, /rapidocr/);
  assert.strictEqual(state.patched.contentExtracted, true);
  for (const key of ['contentPageCount', 'pageCount', 'pageNumbered', 'extraction', 'chunkIngestFailures']) {
    assert.ok(!(key in state.patched), `${key} was patched over the kept chunks`);
  }
  assert.ok(state.warn.mock.calls.some(c =>
    c.arguments[0] === '[chunk-ingest] empty result refused' && c.arguments[1].documentId === 'd1'));
}

test('an ingest that chunks to nothing', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test('JSON: keeps the stored chunks and records an error', async (t) => {
    const state = stub(t, WITH_CHUNKS);
    const res = await ingest(jsonReq());

    assert.strictEqual(state.replace.mock.callCount(), 0, 'the stored chunks were replaced with none');
    assertRefused(state, res);
  });

  await t.test('NDJSON: writes no batch and deletes no surplus', async (t) => {
    const state = stub(t, WITH_CHUNKS);
    const res = await ingest(streamReq());

    assert.strictEqual(state.upsert.mock.callCount(), 0);
    assert.strictEqual(state.surplus.mock.callCount(), 0, 'the stored chunks were deleted as surplus');
    assertRefused(state, res);
  });

  await t.test('a row with no chunks records a count of 0 and the provenance', async (t) => {
    const state = stub(t, DOC);
    await ingest(jsonReq());

    assert.strictEqual(state.patched.contentPageCount, 0);
    assert.strictEqual(state.patched.extraction.engine, 'rapidocr');
    assert.ok(state.patched.contentExtractionError.startsWith(EMPTY_RESULT_REFUSED));
  });

  for (const [door, req, removal] of [['JSON', jsonReq, 'replace'], ['NDJSON', streamReq, 'surplus']]) {
    await t.test(`${door}: only a sysadmin ?force=true replaces the chunks with none`, async (t) => {
      const state = stub(t, WITH_CHUNKS);
      const forced = await ingest(req({ force: 'true' }));

      assert.deepStrictEqual(state[removal].mock.calls.map(c => c.arguments[2]), [[]]);
      assert.strictEqual(state.patched.contentExtractionError, null);
      assert.strictEqual(state.patched.contentPageCount, 0);
      assert.strictEqual(forced.body.recordedError, undefined);

      const writer = await ingest(req({ force: 'true' }, WRITER));
      assert.strictEqual(state[removal].mock.callCount(), 1, 'a non-sysadmin force removed the chunks');
      assert.strictEqual(writer.body.recordedError, true);
    });
  }
});

test('a reported error on a row with chunks keeps them and their page fields', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const state = stub(t, WITH_CHUNKS);

  const res = await ingest({
    params: { id: 'd1' }, query: {}, user: WRITER, body: { error: 'docling timed out', extraction: PROVENANCE }
  });

  assert.strictEqual(res.body.recordedError, true);
  assert.strictEqual(state.patched.contentExtractionError, 'docling timed out');
  assert.strictEqual(state.replace.mock.callCount(), 0, 'the stored chunks were replaced with none');
  for (const key of ['contentPageCount', 'pageCount', 'pageNumbered', 'extraction']) {
    assert.ok(!(key in state.patched), `${key} was patched over the kept chunks`);
  }
});
