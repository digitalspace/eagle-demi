'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const bcgw = require('../../src/map/bcgw');

const CAPABILITIES = '<WMS_Capabilities><MaxScaleDenominator>50000</MaxScaleDenominator>' +
  '<MaxScaleDenominator>250000</MaxScaleDenominator></WMS_Capabilities>';
const SCHEMA = JSON.stringify({
  featureTypes: [{ properties: [{ name: 'SHAPE', type: 'gml:MultiPolygon' }, { name: 'NAME', type: 'xsd:string' }] }]
});
const FEATURES = JSON.stringify({
  numberMatched: 1,
  features: [{ id: 'WHSE_A.B.7', properties: { NAME: 'x' }, geometry: { type: 'Point', coordinates: [-123, 49] } }]
});

/** Answers each request kind the warehouse would, by its `request` parameter. */
function warehouse(url, init) {
  const params = new URLSearchParams(init && init.body ? init.body : new URL(url).search);
  const request = params.get('request');
  if (request === 'GetCapabilities') return new Response(CAPABILITIES);
  if (request === 'DescribeFeatureType') return new Response(SCHEMA);
  return new Response(FEATURES);
}

// AbortSignal.timeout's timer does not hold the event loop open; a real socket would, so this does.
const hang = (_url, init) => new Promise((_resolve, reject) => {
  const socket = setInterval(() => {}, 1000);
  init.signal.addEventListener('abort', () => { clearInterval(socket); reject(init.signal.reason); });
});

test('min zoom is the first zoom at least as fine as the loosest published scale', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  assert.equal(await bcgw.minZoom('WHSE_A.ZOOM'), 11);
});

test('a bad object name is refused before any call', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  await assert.rejects(bcgw.minZoom('WHSE_A.B/../../evil'), { reason: 'invalid' });
  await assert.rejects(bcgw.identify('evil.example.com@x.y', [-123, 49, -122.9, 49.1]), { reason: 'invalid' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('a feature id from another layer is refused before any call', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  await assert.rejects(bcgw.featureBounds('WHSE_A.OWN', 'WHSE_B.OWN.7'), { reason: 'invalid' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('an outline with a non-number position is refused before any call', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  const outline = [[-123, 49], ['-122)) OR 1=1 --', 49], [-122, 50], [-123, 49]];
  await assert.rejects(bcgw.intersecting('WHSE_A.RING', outline), { reason: 'invalid' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('a GeoJSON geometry with a non-number position is refused before any call', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  const geometry = { type: 'MultiLineString', coordinates: [[[-123, 49], [-122, 49]], [[-122, 49], ['50) OR 1=1 --', 49]]] };
  await assert.rejects(bcgw.intersecting('WHSE_A.GEOJSON', geometry), { reason: 'invalid' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('a GeoJSON multipolygon becomes a longitude-first MULTIPOLYGON filter', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  const ring = [[-123, 49], [-122, 49], [-122, 50], [-123, 49]];
  await bcgw.intersecting('WHSE_A.MULTI', { type: 'MultiPolygon', coordinates: [[ring], [ring]] });
  const filter = new URLSearchParams(fetch.mock.calls.at(-1).arguments[1].body).get('cql_filter');
  const wkt = '((-123 49, -122 49, -122 50, -123 49))';
  assert.equal(filter, `INTERSECTS(SHAPE, SRID=4326;MULTIPOLYGON(${wkt}, ${wkt}))`);
});

test('a stored geometry with heights is accepted and filtered on longitude and latitude only', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  await bcgw.intersecting('WHSE_A.HEIGHT', { type: 'LineString', coordinates: [[-123, 49, 10], [-122, 49, 12]] });
  const filter = new URLSearchParams(fetch.mock.calls.at(-1).arguments[1].body).get('cql_filter');
  assert.equal(filter, 'INTERSECTS(SHAPE, SRID=4326;LINESTRING(-123 49, -122 49))');
});

test('nearest asks for a longitude-first box around the point', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  await bcgw.nearest('WHSE_A.AXIS', -123, 49);
  const bbox = new URL(fetch.mock.calls[0].arguments[0]).searchParams.get('bbox');
  assert.equal(bbox, '-123.5,48.5,-122.5,49.5,urn:ogc:def:crs:OGC:1.3:CRS84');
});

test('identify returns attributes without geometry when the feature is too heavy to carry', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const params = new URL(url).searchParams;
    if (params.get('request') === 'GetFeature' && !params.has('propertyName')) return new Response('x'.repeat(300 * 1024));
    return warehouse(url, init);
  });
  const feature = await bcgw.identify('WHSE_A.HEAVY', [-123, 49, -122.9, 49.1]);
  assert.deepEqual(feature.properties, { NAME: 'x' });
  assert.equal(feature.geometry, null);
  assert.equal(feature.bounds, null);
});

test('every operation calls the fixed openmaps host over https', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  await bcgw.minZoom('WHSE_A.HOST');
  await bcgw.nearest('WHSE_A.HOST', -123, 49);
  await bcgw.featureBounds('WHSE_A.HOST', 'WHSE_A.HOST.7');
  await bcgw.identify('WHSE_A.HOST', [-123, 49, -122.9, 49.1]);
  await bcgw.intersecting('WHSE_A.HOST', [[-123, 49], [-122, 49], [-122, 50], [-123, 49]]);
  const origins = new Set(fetch.mock.calls.map(call => new URL(call.arguments[0]).origin));
  assert.deepEqual([...origins], ['https://openmaps.gov.bc.ca']);
});

test('a redirect fails the call', async (t) => {
  // Models undici: with redirect 'error' a 3xx rejects; otherwise the redirect target would answer.
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init.redirect === 'error') throw new TypeError('fetch failed');
    return new Response(CAPABILITIES);
  });
  await assert.rejects(bcgw.minZoom('WHSE_A.REDIRECT'), { reason: 'error' });
});

test('a silent upstream is reported as a timeout by the deadline', async (t) => {
  t.mock.method(globalThis, 'fetch', hang);
  const started = Date.now();
  await assert.rejects(bcgw.minZoom('WHSE_A.SLOW', { deadline: Date.now() + 100 }), { reason: 'timeout' });
  assert.ok(Date.now() - started < 2000);
});

test('an oversize answer is cut off without reading the rest', async (t) => {
  let sent = 0;
  const chunk = new Uint8Array(64 * 1024);
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull(controller) {
      sent += chunk.length;
      if (sent > 16 * 1024 * 1024) controller.close();
      else controller.enqueue(chunk);
    }
  })));
  await assert.rejects(bcgw.minZoom('WHSE_A.BIG'), { reason: 'too-large' });
  assert.ok(sent < 1024 * 1024, `read ${sent} bytes`);
});

test('an upstream 500 is an error', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('boom', { status: 500 }));
  await assert.rejects(bcgw.minZoom('WHSE_A.DOWN'), { reason: 'error' });
});

test('at most four calls are in flight; the rest wait and time out at the deadline', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', hang);
  const deadline = Date.now() + 200;
  const calls = Array.from({ length: 6 }, (_, i) => bcgw.minZoom(`WHSE_A.QUEUE${i}`, { deadline }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 4);
  const outcomes = await Promise.allSettled(calls);
  assert.deepEqual(outcomes.map(outcome => outcome.reason.reason), Array(6).fill('timeout'));
});
