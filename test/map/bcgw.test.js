'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const bcgw = require('../../src/map/bcgw');

const CAPABILITIES = '<WMS_Capabilities><MaxScaleDenominator>50000</MaxScaleDenominator>' +
  '<MaxScaleDenominator>250000</MaxScaleDenominator></WMS_Capabilities>';
const SCHEMA = JSON.stringify({
  featureTypes: [{ properties: [{ name: 'SHAPE', type: 'gml:MultiPolygon' }, { name: 'NAME', type: 'xsd:string' }] }]
});
const featuresOf = objectName => JSON.stringify({
  numberMatched: 1,
  features: [{ id: `${objectName}.7`, properties: { NAME: 'x', CODE: 7 }, geometry: { type: 'Point', coordinates: [-123, 49] } }]
});
const styleLabelling = (...columns) => '<sld:StyledLayerDescriptor><sld:Rule><sld:TextSymbolizer><sld:Label>' +
  columns.map(column => `<ogc:PropertyName>${column}</ogc:PropertyName>`).join(' ') +
  '</sld:Label></sld:TextSymbolizer></sld:Rule></sld:StyledLayerDescriptor>';
const STYLE = styleLabelling('NAME', 'CODE');

/** Answers each request kind the warehouse would, by its `request` parameter. */
function warehouse(url, init) {
  const params = new URLSearchParams(init && init.body ? init.body : new URL(url).search);
  const request = params.get('request');
  const objectName = /\/geo\/pub\/([^/]+)\/ows/.exec(url)[1];
  if (request === 'GetCapabilities') return new Response(CAPABILITIES);
  if (request === 'DescribeFeatureType') return new Response(SCHEMA);
  if (request === 'GetStyles') return new Response(STYLE);
  return new Response(featuresOf(objectName));
}

// AbortSignal.timeout's timer does not hold the event loop open; a real socket would, so this does.
const hang = (_url, init) => new Promise((_resolve, reject) => {
  const socket = setInterval(() => {}, 1000);
  init.signal.addEventListener('abort', () => { clearInterval(socket); reject(init.signal.reason); });
});

const requestOf = (url, init) => new URLSearchParams(init && init.body ? init.body : new URL(url).search).get('request');
const postedFilters = fetch => fetch.mock.calls.filter(call => call.arguments[1].body)
  .map(call => new URLSearchParams(call.arguments[1].body).get('cql_filter'));
const stylesAsked = fetch => fetch.mock.calls.filter(call => requestOf(...call.arguments) === 'GetStyles').length;

/** A closed ring of exactly `positions` [lon, lat] positions. */
function ringOf(positions) {
  const open = Array.from({ length: positions - 1 }, (_, i) => [-123 + Math.cos(i) / 100, 49 + Math.sin(i) / 100]);
  return [...open, open[0]];
}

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

test('a feature id with a comma, a control character or over 100 characters is refused before any call', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  // The warehouse reads a comma as the end of one id and the start of the next.
  await assert.rejects(bcgw.featureBounds('WHSE_A.OWN', 'WHSE_A.OWN.7,WHSE_A.OWN.8'), { reason: 'invalid' });
  await assert.rejects(bcgw.featureBounds('WHSE_A.OWN', 'WHSE_A.OWN.North\nCoast'), { reason: 'invalid' });
  await assert.rejects(bcgw.featureBounds('WHSE_A.OWN', `WHSE_A.OWN.${'a'.repeat(101)}`), { reason: 'invalid' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('an outline with a non-number position is refused before any call', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  const outline = [[-123, 49], ['-122)) OR 1=1 --', 49], [-122, 50], [-123, 49]];
  await assert.rejects(bcgw.intersectingMany('WHSE_A.RING', [outline]), { reason: 'invalid' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('a GeoJSON geometry with a non-number position is refused before any call', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  const geometry = { type: 'MultiLineString', coordinates: [[[-123, 49], [-122, 49]], [[-122, 49], ['50) OR 1=1 --', 49]]] };
  await assert.rejects(bcgw.intersectingMany('WHSE_A.GEOJSON', [geometry]), { reason: 'invalid' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('a GeoJSON multipolygon becomes a longitude-first MULTIPOLYGON filter', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  const ring = [[-123, 49], [-122, 49], [-122, 50], [-123, 49]];
  await bcgw.intersectingMany('WHSE_A.MULTI', [{ type: 'MultiPolygon', coordinates: [[ring], [ring]] }]);
  const [filter] = postedFilters(fetch);
  const wkt = '((-123 49, -122 49, -122 50, -123 49))';
  assert.equal(filter, `INTERSECTS(SHAPE, SRID=4326;MULTIPOLYGON(${wkt}, ${wkt}))`);
});

test('a stored geometry with heights is accepted and filtered on longitude and latitude only', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  await bcgw.intersectingMany('WHSE_A.HEIGHT', [{ type: 'LineString', coordinates: [[-123, 49, 10], [-122, 49, 12]] }]);
  const [filter] = postedFilters(fetch);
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
  assert.deepEqual(feature.properties, { NAME: 'x', CODE: 7 });
  assert.equal(feature.geometry, null);
  assert.equal(feature.bounds, null);
});

test('every operation calls the fixed openmaps host over https', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  await bcgw.minZoom('WHSE_A.HOST');
  await bcgw.nearest('WHSE_A.HOST', -123, 49);
  await bcgw.featureBounds('WHSE_A.HOST', 'WHSE_A.HOST.7');
  await bcgw.identify('WHSE_A.HOST', [-123, 49, -122.9, 49.1]);
  await bcgw.intersectingMany('WHSE_A.HOST', [[[-123, 49], [-122, 49], [-122, 50], [-123, 49]]]);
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

test('a ninth concurrent warehouse call waits for a slot', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', hang);
  const deadline = Date.now() + 200;
  const calls = Array.from({ length: 9 }, (_, i) => bcgw.minZoom(`WHSE_A.QUEUE${i}`, { deadline }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 8);
  const outcomes = await Promise.allSettled(calls);
  assert.deepEqual(outcomes.map(outcome => outcome.reason.reason), Array(9).fill('timeout'));
});

test('readCappedBuffer returns the upstream bytes unchanged', async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0xc3]);
  assert.deepEqual(await bcgw.readCappedBuffer(new Response(bytes), 1024), bytes);
});

test('identify feature carries name from the style\'s label column', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  const feature = await bcgw.identify('WHSE_A.NAMED', [-123, 49, -122.9, 49.1]);
  assert.equal(feature.name, 'x 7');
});

test('identify feature name is null when the style labels nothing', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init) =>
    (requestOf(url, init) === 'GetStyles' ? new Response('<sld:StyledLayerDescriptor/>') : warehouse(url, init)));
  const feature = await bcgw.identify('WHSE_A.UNLABELLED', [-123, 49, -122.9, 49.1]);
  assert.equal(feature.name, null);
});

test('label lookup is kept between requests', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  await bcgw.identify('WHSE_A.KEPT', [-123, 49, -122.9, 49.1]);
  await bcgw.identify('WHSE_A.KEPT', [-123, 49, -122.9, 49.1]);
  assert.equal(stylesAsked(fetch), 1);
});

test('a style over 512 KB gives name null and is asked for again next time', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) =>
    (requestOf(url, init) === 'GetStyles' ? new Response(STYLE + ' '.repeat(512 * 1024)) : warehouse(url, init)));
  const first = await bcgw.identify('WHSE_A.BIGSTYLE', [-123, 49, -122.9, 49.1]);
  await bcgw.identify('WHSE_A.BIGSTYLE', [-123, 49, -122.9, 49.1]);
  assert.equal(first.name, null);
  assert.equal(stylesAsked(fetch), 2);
});

test('a label lookup that times out gives name null, is not kept, and the layer still answers', async (t) => {
  let styleAnswers = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (requestOf(url, init) === 'GetStyles' && styleAnswers++ === 0) throw new DOMException('timed out', 'TimeoutError');
    return warehouse(url, init);
  });
  const first = await bcgw.identify('WHSE_A.SLOWSTYLE', [-123, 49, -122.9, 49.1]);
  const second = await bcgw.identify('WHSE_A.SLOWSTYLE', [-123, 49, -122.9, 49.1]);
  assert.equal(first.id, 'WHSE_A.SLOWSTYLE.7');
  assert.equal(first.name, null);
  assert.equal(second.name, 'x 7');
});

test('no label lookup is made with under 2 s of the budget left', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  const feature = await bcgw.identify('WHSE_A.HURRIED', [-123, 49, -122.9, 49.1], { deadline: Date.now() + 1500 });
  assert.equal(feature.name, null);
  assert.equal(stylesAsked(fetch), 0);
});

test('intersectingMany sends one call for shapes under 4096 positions and two above', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  await bcgw.intersectingMany('WHSE_A.PACK', [ringOf(2000), ringOf(2000)]);
  const one = postedFilters(fetch).length;
  await bcgw.intersectingMany('WHSE_A.PACK', [ringOf(2000), ringOf(2000), ringOf(2000)]);
  assert.equal(one, 1);
  assert.equal(postedFilters(fetch).length - one, 2);
});

test('intersectingMany joins polygons into one MULTIPOLYGON and mixed shapes into a GEOMETRYCOLLECTION', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  const ring = [[-123, 49], [-122, 49], [-122, 50], [-123, 49]];
  await bcgw.intersectingMany('WHSE_A.JOIN', [ring, { type: 'Polygon', coordinates: [ring] }]);
  await bcgw.intersectingMany('WHSE_A.JOIN', [ring, { type: 'Point', coordinates: [-123, 49] }]);
  const wkt = '((-123 49, -122 49, -122 50, -123 49))';
  assert.deepEqual(postedFilters(fetch), [
    `INTERSECTS(SHAPE, SRID=4326;MULTIPOLYGON(${wkt}, ${wkt}))`,
    `INTERSECTS(SHAPE, SRID=4326;GEOMETRYCOLLECTION(POLYGON${wkt}, POINT(-123 49)))`
  ]);
});

test('intersectingMany merges matches by id across packs and keeps the matched count and names', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  const answer = await bcgw.intersectingMany('WHSE_A.MERGE', [ringOf(3000), ringOf(3000)]);
  assert.deepEqual(answer.features.map(feature => [feature.id, feature.name]), [['WHSE_A.MERGE.7', 'x 7']]);
  assert.equal(answer.matched, 1);
  assert.equal(answer.exact, true);
  assert.equal(answer.complete, true);
});

test('intersectingMany count is not exact when packs match more features than they list', async (t) => {
  let pack = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (!(init && init.body)) return warehouse(url, init);
    pack++;
    return new Response(JSON.stringify({ numberMatched: 150, features: [{ id: `WHSE_A.PARTIAL.${pack}`, properties: {} }] }));
  });
  const answer = await bcgw.intersectingMany('WHSE_A.PARTIAL', [ringOf(3000), ringOf(3000)]);
  assert.equal(answer.matched, 150);
  assert.equal(answer.complete, true);
  assert.equal(answer.exact, false);
});

test('intersectingMany checks at most four packs and says the rest went unchecked', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => warehouse(url, init));
  const answer = await bcgw.intersectingMany('WHSE_A.MANY', Array.from({ length: 6 }, () => ringOf(4000)));
  assert.equal(postedFilters(fetch).length, 4);
  assert.equal(answer.complete, false);
  assert.equal(answer.features.length, 1);
});

test('intersectingMany returns what it found when a later pack runs out of time', async (t) => {
  let packs = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init && init.body && packs++ > 0) throw new DOMException('timed out', 'TimeoutError');
    return warehouse(url, init);
  });
  const answer = await bcgw.intersectingMany('WHSE_A.LATEPACK', [ringOf(4000), ringOf(4000)]);
  assert.equal(answer.features[0].id, 'WHSE_A.LATEPACK.7');
  assert.equal(answer.complete, false);
  assert.equal(answer.exact, false);
});
