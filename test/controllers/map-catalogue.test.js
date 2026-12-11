'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const catalogue = require('../../src/controllers/map/catalogue');
const { mockRes } = require('../helpers/mock-res');

const SCHEMA = JSON.stringify({ featureTypes: [{ properties: [{ name: 'SHAPE', type: 'gml:Polygon' }] }] });
const FEATURES = JSON.stringify({ features: [{ id: 'WHSE_A.UP.1', properties: { NAME: 'x' }, geometry: null }] });

test('a bad object name answers 400 without calling the warehouse', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(''));
  const res = mockRes();
  await catalogue.minZoom({ params: { objectName: 'https://evil.example' }, query: {} }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(fetch.mock.callCount(), 0);
});

test('identify reports a failing layer as an error and still answers the others', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url.includes('/WHSE_A.DOWN/')) return new Response('', { status: 500 });
    return new Response(url.includes('DescribeFeatureType') ? SCHEMA : FEATURES);
  });
  const res = mockRes();
  await catalogue.identify({ body: { objectNames: ['WHSE_A.UP', 'WHSE_A.DOWN'], bbox: [-123, 49, -122.99, 49.01] } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.results.map(({ objectName, status }) => [objectName, status]),
    [['WHSE_A.UP', 'ok'], ['WHSE_A.DOWN', 'error']]);
  assert.equal(res.body.results[0].feature.id, 'WHSE_A.UP.1');
});
