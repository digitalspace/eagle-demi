'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { wmsTile } = require('../../src/controllers/map/catalogue-wms');
const { mockRes } = require('../helpers/mock-res');

const LAYER = 'WHSE_A.TILES';
const VICTORIA = '-13737000,6175000,-13736000,6176000';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('tile bytes')]);
const pngAnswer = () => new Response(PNG, { headers: { 'content-type': 'image/png' } });

async function getTile(query) {
  const res = mockRes();
  await wmsTile({ params: { objectName: LAYER }, query }, res);
  return res;
}

const sentParams = fetch => new URL(fetch.mock.calls[0].arguments[0]).searchParams;

test('wms answers image/png for a valid bbox and 400 for a bbox outside 3857 bounds', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => pngAnswer());
  const ok = await getTile({ bbox: VICTORIA });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['content-type'], 'image/png');
  assert.equal(ok.headers['cache-control'], 'private, max-age=86400');
  assert.equal(new URL(fetch.mock.calls[0].arguments[0]).host, 'openmaps.gov.bc.ca');

  const outside = await getTile({ bbox: '-20037509,6175000,-13736000,6176000' });
  assert.equal(outside.statusCode, 400);
  assert.equal(fetch.mock.callCount(), 1);
});

test('the returned bytes equal the upstream PNG bytes', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => pngAnswer());
  assert.deepEqual((await getTile({ bbox: VICTORIA })).body, PNG);
});

test('featureId adds FEATUREID and a server-built SLD_BODY; an SLD_BODY or STYLES query parameter answers 400', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => pngAnswer());
  const res = await getTile({ bbox: VICTORIA, featureId: `${LAYER}.42`, color: '#00ff00' });
  assert.equal(res.statusCode, 200);
  const sent = sentParams(fetch);
  assert.equal(sent.get('FEATUREID'), `${LAYER}.42`);
  assert.match(sent.get('SLD_BODY'), new RegExp(`<Name>pub:${LAYER}</Name>`));
  assert.match(sent.get('SLD_BODY'), /<CssParameter name="stroke">#00ff00<\/CssParameter>/);

  assert.equal((await getTile({ bbox: VICTORIA, SLD_BODY: '<x/>' })).statusCode, 400);
  assert.equal((await getTile({ bbox: VICTORIA, styles: 'evil' })).statusCode, 400);
  assert.equal(fetch.mock.callCount(), 1);
});

test('a color that is not #rrggbb answers 400', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => pngAnswer());
  const res = await getTile({ bbox: VICTORIA, featureId: `${LAYER}.42`, color: '#0f0"/><x' });
  assert.equal(res.statusCode, 400);
  assert.equal(fetch.mock.callCount(), 0);
});

test('a featureId holding spaces and an ampersand reaches the warehouse whole', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => pngAnswer());
  const featureId = `${LAYER}.North Island & Central Coast District`;
  assert.equal((await getTile({ bbox: VICTORIA, featureId })).statusCode, 200);
  assert.equal(sentParams(fetch).get('FEATUREID'), featureId);
});

test('a featureId with another layer\'s prefix, a comma, a control character or over 100 characters answers 400', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => pngAnswer());
  assert.equal((await getTile({ bbox: VICTORIA, featureId: 'WHSE_B.TILES.7' })).statusCode, 400);
  assert.equal((await getTile({ bbox: VICTORIA, featureId: `${LAYER}.7,${LAYER}.8` })).statusCode, 400);
  assert.equal((await getTile({ bbox: VICTORIA, featureId: `${LAYER}.North\nCoast` })).statusCode, 400);
  assert.equal((await getTile({ bbox: VICTORIA, featureId: `${LAYER}.${'a'.repeat(101)}` })).statusCode, 400);
  assert.equal(fetch.mock.callCount(), 0);
});

test('upstream image over 2 MB answers 502', async (t) => {
  const big = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);
  t.mock.method(globalThis, 'fetch', async () => new Response(big, { headers: { 'content-type': 'image/png' } }));
  assert.equal((await getTile({ bbox: VICTORIA })).statusCode, 502);
});

test('an XML exception with status 200 answers 502 with cache-control no-store', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<ServiceExceptionReport/>',
    { headers: { 'content-type': 'application/vnd.ogc.se_xml' } }));
  const res = await getTile({ bbox: VICTORIA });
  assert.equal(res.statusCode, 502);
  assert.match(res.headers['cache-control'], /no-store/);
});

test('a seventeenth concurrent tile waits for a slot and runs once one frees', async (t) => {
  const held = [];
  const fetch = t.mock.method(globalThis, 'fetch', () => new Promise(resolve => held.push(resolve)));
  const tiles = Array.from({ length: 17 }, () => getTile({ bbox: VICTORIA }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 16);
  held.shift()(pngAnswer());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 17);
  held.forEach(answer => answer(pngAnswer()));
  const answers = await Promise.all(tiles);
  assert.deepEqual(answers.map(res => res.statusCode), Array(17).fill(200));
});

test('an upstream 404 answers 404 and a timeout answers 504', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 404 }));
  assert.equal((await getTile({ bbox: VICTORIA })).statusCode, 404);
  fetch.mock.mockImplementation(async () => { throw new DOMException('slow', 'TimeoutError'); });
  assert.equal((await getTile({ bbox: VICTORIA })).statusCode, 504);
});
