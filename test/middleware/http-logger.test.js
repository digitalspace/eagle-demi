'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { logger } = require('../../src/utils/logger');
const { logRequest, maskIds } = require('../../src/middleware/http-logger');

function res(statusCode = 200) {
  return { statusCode, get: () => 0 };
}

test('access log', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test('a bulk download job id is masked out of the line and the metadata', () => {
    // The job id is a bearer capability: whoever reads it out of the log stream can fetch the zip.
    const info = t.mock.method(logger, 'info', () => {});

    logRequest({
      method: 'GET',
      originalUrl: '/api/bulk-downloads/6f1c4b9e-0d2a-4d9d-9c3e-1f5f9a2b7c40',
      headers: {}
    }, res(), 12);

    const [message, meta] = info.mock.calls[0].arguments;
    assert.ok(!message.includes('6f1c4b9e'), `the id survived into the line: ${message}`);
    assert.match(message, /\/api\/bulk-downloads\/<id>/);
    assert.strictEqual(meta.path, '/api/bulk-downloads/<id>');
  });

  await t.test('no path carries its query string into the line or the metadata', () => {
    // Search terms are caller-typed text about people, so no route may put one in the request line.
    // Asserted for every path, not just the search routes: a rule that holds for one path is a rule
    // the next route has to remember, and routes whose names merely contain "suggest" are included.
    const paths = [
      '/api/suggest', '/api/suggest/', '/api/suggest//', '/suggest', '/suggest/',
      '/api/projects/suggest', '/api/suggestions',
      '/api/centre/users', '/api/centre/access-log', '/api/documents'
    ];
    for (const path of paths) {
      const info = t.mock.method(logger, 'info', () => {});

      logRequest({ method: 'GET', originalUrl: `${path}?kind=projects&q=mcgregor&search=lee&limit=8`, headers: {} }, res(), 4);

      const [message, meta] = info.mock.calls[0].arguments;
      assert.ok(message.startsWith(`GET ${path} 200 `), message);
      assert.ok(!/[?]|mcgregor|lee|kind=/.test(message), `the query survived into the line: ${message}`);
      assert.strictEqual(meta.path, path);
      assert.ok(!JSON.stringify(meta).includes('mcgregor'), 'the query survived into the metadata');
      info.mock.restore();
    }
  });

  await t.test('maskIds masks a job id under any route and keeps the rest of the path', () => {
    // The id mask is still precise about where it fires: it is the path that identifies the job,
    // and a path that merely contains the word keeps every segment it had.
    assert.strictEqual(maskIds('/api/bulk-downloads/6f1c4b9e-0d2a/zip?token=x'), '/api/bulk-downloads/<id>/zip');
    assert.strictEqual(maskIds('/api/projects/suggest?q=site'), '/api/projects/suggest');
    assert.strictEqual(maskIds('/api/suggestions?q=site'), '/api/suggestions');
    assert.strictEqual(maskIds('/api/documents?project=207'), '/api/documents');
  });

  await t.test('a HEAD logs 0 bytes, not the size of the file it describes', () => {
    const info = t.mock.method(logger, 'info', () => {});
    const head = { statusCode: 200, get: (name) => (/^content-length$/i.test(name) ? '48213' : undefined) };

    logRequest({ method: 'HEAD', originalUrl: '/api/documents/doc-1/download', headers: {} }, head, 2);

    const [message, meta] = info.mock.calls[0].arguments;
    assert.match(message, / 200 - 0 B - /);
    assert.strictEqual(meta.bytes, 0);
  });
});
