'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const { inspect } = require('node:util');

const { fetchJson, fetchJsonWithHeaders, rateLimitWaitMs } = require('../../src/services/fetch-json');
const { logger } = require('../../src/utils/logger');

const ROWS_URL = 'https://upstream.example/api/rows';

const answer = (status, { statusText = '', headers = {}, body = { ok: true } } = {}) => ({
  ok: status < 400, status, statusText, headers: new Headers(headers), json: async () => body
});

/** `fetch` gives `answers` in order and repeats the last; an Error is thrown. `sleep` records, never waits. */
function wire(t, answers) {
  const seen = { calls: 0, waits: [], warnings: [] };
  t.mock.method(globalThis, 'fetch', async () => {
    const next = answers[Math.min(seen.calls++, answers.length - 1)];
    if (next instanceof Error) throw next;
    return next;
  });
  t.mock.method(logger, 'warn', (message) => { seen.warnings.push(message); });
  seen.sleep = async (ms) => { seen.waits.push(ms); };
  return seen;
}

const FORBIDDEN = answer(403, { statusText: 'Forbidden' });

test('a 5xx and a network error are retried with a growing wait', async (t) => {
  const seen = wire(t, [answer(502), new Error('socket hang up'), answer(200, { body: { rows: [1] } })]);

  const body = await fetchJson(ROWS_URL, {}, { sleep: seen.sleep, retryClientErrors: false });

  assert.deepStrictEqual(body, { rows: [1] });
  assert.deepStrictEqual(seen.waits, [1000, 2000]);
});

test('by default a 403 is retried, then fails with the seed tag and its status', async (t) => {
  const seen = wire(t, [FORBIDDEN]);

  await assert.rejects(fetchJson(ROWS_URL, {}, { sleep: seen.sleep }), {
    message: `[seed] failed to fetch ${ROWS_URL} after 3 attempts: HTTP 403 Forbidden`,
    status: 403
  });
  assert.strictEqual(seen.calls, 3);
});

test('with retryClientErrors off a 403 fails on the first answer, under the caller\'s tag', async (t) => {
  const seen = wire(t, [FORBIDDEN]);

  await assert.rejects(fetchJson(ROWS_URL, {}, { sleep: seen.sleep, retryClientErrors: false, tag: '[sync-in]' }), {
    message: `[sync-in] failed to fetch ${ROWS_URL} after 1 attempts: HTTP 403 Forbidden`,
    status: 403
  });
  assert.strictEqual(seen.calls, 1);
  assert.deepStrictEqual(seen.waits, []);
});

for (const retryClientErrors of [true, false]) {
  test(`a 200 that is not JSON is retried, then fails without the body, retryClientErrors ${retryClientErrors}`, async (t) => {
    const seen = wire(t, [1, 2, 3].map(() => new Response('<html>Jane Example')));

    await assert.rejects(fetchJson(ROWS_URL, {}, { sleep: seen.sleep, retryClientErrors }), (err) => {
      assert.strictEqual(err.message,
        `[seed] failed to fetch ${ROWS_URL} after 3 attempts: HTTP 200, the answer was not valid JSON`);
      assert.doesNotMatch(inspect(err), /Jane/);
      return true;
    });
    assert.deepStrictEqual(seen.waits, [1000, 2000]);
  });
}

test('a 429 waits for Retry-After and spends no ordinary retry, even with retryClientErrors off', async (t) => {
  const throttled = answer(429, { headers: { 'retry-after': '7' } });
  const seen = wire(t, [throttled, answer(500), answer(500), answer(200, { headers: { 'x-total-count': '4' } })]);

  const { headers } = await fetchJsonWithHeaders(ROWS_URL, {}, { sleep: seen.sleep, retryClientErrors: false });

  assert.strictEqual(headers.get('x-total-count'), '4');
  assert.deepStrictEqual(seen.waits, [7000, 1000, 2000]);
  assert.deepStrictEqual(seen.warnings, [`[seed] 429 from ${ROWS_URL}: waiting 7s (1/5)`]);
});

test('a source that stays throttled fails after five waits', async (t) => {
  const seen = wire(t, [answer(429)]);

  await assert.rejects(fetchJson(ROWS_URL, {}, { sleep: seen.sleep }), {
    message: `[seed] failed to fetch ${ROWS_URL} after 6 attempts: ` +
      'HTTP 429 Too Many Requests, still throttled after 5 waits',
    status: 429
  });
  assert.deepStrictEqual(seen.waits, [5000, 15000, 60000, 60000, 60000]);
});

// parity-eagle.js calls it only on a 429, so a lost export would not show at load.
test('seed/sources still exports the helpers its callers import from there', () => {
  const sources = require('../../src/seed/sources');

  assert.deepStrictEqual(
    [sources.fetchJson, sources.fetchJsonWithHeaders, sources.rateLimitWaitMs],
    [fetchJson, fetchJsonWithHeaders, rateLimitWaitMs]);
});
