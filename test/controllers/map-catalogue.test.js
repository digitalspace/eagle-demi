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

test('identify takes a box up to one degree wide and refuses a wider one', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => new Response(url.includes('DescribeFeatureType') ? SCHEMA : FEATURES));
  const oneDegree = mockRes();
  await catalogue.identify({ body: { objectNames: ['WHSE_A.UP'], bbox: [-123, 49, -122, 50] } }, oneDegree);
  const wider = mockRes();
  await catalogue.identify({ body: { objectNames: ['WHSE_A.UP'], bbox: [-123, 49, -121.99, 50] } }, wider);
  assert.equal(oneDegree.statusCode, 200);
  assert.equal(wider.statusCode, 400);
});
