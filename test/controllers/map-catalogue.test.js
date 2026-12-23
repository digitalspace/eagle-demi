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

const POINT = (id, coordinates) => JSON.stringify({ features: [{ id, properties: {}, geometry: { type: 'Point', coordinates } }] });

test('nearest answers the bounds of the feature found, at the edge of the coordinate range', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(POINT('WHSE_A.NEAR.1', [-179.8, 49])));
  const res = mockRes();
  await catalogue.nearest({ params: { objectName: 'WHSE_A.NEAR' }, query: { lon: '-180', lat: '49' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { bounds: [-179.8, 49, -179.8, 49] });
  assert.equal(res.headers['cache-control'], 'private, max-age=86400');
});

test('nearest refuses a longitude past 180', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(''));
  const res = mockRes();
  await catalogue.nearest({ params: { objectName: 'WHSE_A.NEAR' }, query: { lon: '180.5', lat: '49' } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(fetch.mock.callCount(), 0);
});

test('feature bounds answers the bounds of the named feature', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ features: [{
    id: 'WHSE_A.FB.9', properties: {}, geometry: { type: 'LineString', coordinates: [[-124, 50], [-123, 51]] }
  }] })));
  const res = mockRes();
  await catalogue.featureBounds({ params: { objectName: 'WHSE_A.FB', featureId: 'WHSE_A.FB.9' }, query: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { bounds: [-124, 50, -123, 51] });
});

test('a warehouse timeout answers 504', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new DOMException('timed out', 'TimeoutError'); });
  const res = mockRes();
  await catalogue.minZoom({ params: { objectName: 'WHSE_A.LATE' }, query: {} }, res);
  assert.equal(res.statusCode, 504);
});

test('identify takes 50 layers and a 2 degree box, refuses 51', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => new Response(url.includes('DescribeFeatureType') ? SCHEMA : FEATURES));
  const fifty = Array.from({ length: 50 }, (_, i) => `WHSE_A.UP${i}`);
  const allowed = mockRes();
  await catalogue.identify({ body: { objectNames: fifty, bbox: [-123, 49, -121, 51] } }, allowed);
  const tooMany = mockRes();
  await catalogue.identify({ body: { objectNames: [...fifty, 'WHSE_A.UP50'], bbox: [-123, 49, -121, 51] } }, tooMany);
  const tooWide = mockRes();
  await catalogue.identify({ body: { objectNames: ['WHSE_A.UP'], bbox: [-123, 49, -120.99, 51] } }, tooWide);
  assert.equal(allowed.statusCode, 200);
  assert.equal(allowed.body.results.length, 50);
  assert.equal(tooMany.statusCode, 400);
  assert.equal(tooWide.statusCode, 400);
});

test('an upstream 404 with openmaps\' JSON body answers 404 not 502', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{"error":"Not Found"}',
    { status: 404, headers: { 'content-type': 'application/json' } }));
  const res = mockRes();
  await catalogue.minZoom({ params: { objectName: 'WHSE_NOPE.NOT_REAL' }, query: {} }, res);
  assert.equal(res.statusCode, 404);
  assert.equal(res.headers['cache-control'], 'private, no-store');
});
