'use strict';

// A clockwise ring reads as the inverse region in Cosmos and a wrong position count moves the 4,096
// boundary, so a geometry slip would make the spike report the wrong answer.

const test = require('node:test');
const assert = require('node:assert');
const { main, run, circleRing, longEdgeCase, storedCases, parameterTargets, parameterCases } = require('../../scripts/map-spatial-spike');
const { densifyRing, selfCrosses, openRing } = require('../../src/map/query-geometry');

const signedArea2 = ring => ring.slice(0, -1).reduce((s, p, i) => s + p[0] * ring[i + 1][1] - ring[i + 1][0] * p[1], 0);
const caseRing = name => storedCases().find(c => c.name === name).geometry.coordinates[0];
const parameterRings = name => parameterCases().find(c => c.name === name).geometry.coordinates;
const rad = d => (d * Math.PI) / 180;

/** Great-circle distance in metres between two [lon, lat] positions. */
function distanceM([lon1, lat1], [lon2, lat2]) {
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(a));
}

test('circle rings are closed, counter-clockwise and hold exactly the asked positions', () => {
  const ring = circleRing([-123, 50], 20000, 4096);
  assert.strictEqual(ring.length, 4096);
  assert.deepStrictEqual(ring[ring.length - 1], ring[0]);
  assert.ok(signedArea2(ring) > 0);
  assert.strictEqual(circleRing([-118, 52], 5000, 4097).length, 4097);
});

test('the clockwise case is clockwise and the long-edge cases are counter-clockwise', () => {
  assert.ok(signedArea2(caseRing('clockwise-square')) < 0);
  assert.ok(signedArea2(caseRing('long-edge-raw')) > 0);
  assert.ok(signedArea2(caseRing('long-edge-densified')) > 0);
});

/** Every ring of a Polygon or MultiPolygon, outer and holes alike. */
const ringsOf = g => (g.type === 'MultiPolygon' ? g.coordinates.flat() : g.coordinates);

/** Planar even-odd test over every ring, so holes and separate parts count as outside. */
function insideOnMap([x, y], geometry) {
  let inside = false;
  for (const ring of ringsOf(geometry)) {
    for (let i = 0, j = ring.length - 2; i < ring.length - 1; j = i++) {
      const [[xi, yi], [xj, yj]] = [ring[i], ring[j]];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

// A probe named for a spot inside the drawn shape must be inside it on the map, and the rest outside.
const DRAWN_INSIDE = new Set(['inside', 'westLobe', 'firstPart', 'secondPart', 'inSolid', 'in50m', 'in500m']);
const DRAWN_OUTSIDE = new Set(['farOutside', 'between', 'inHole']);
const NEW_STORED = ['multipolygon-two-parts', 'polygon-hole-clockwise', 'polygon-hole-counter-clockwise'];

test('each new probe lies where its name says on the drawn shape', () => {
  const targets = parameterTargets();
  const checks = [
    ...storedCases().filter(c => NEW_STORED.includes(c.name)).flatMap(c => Object.entries(c.probes).map(([probe, g]) => [c, probe, g.coordinates])),
    ...parameterCases().flatMap(c => Object.entries(c.targets).map(([probe, target]) => [c, probe, targets[target].coordinates]))
  ];
  assert.strictEqual(checks.length, 25);
  for (const [c, probe, spot] of checks) {
    assert.ok(DRAWN_INSIDE.has(probe) || DRAWN_OUTSIDE.has(probe), `${c.name} ${probe} has no expectation`);
    assert.strictEqual(insideOnMap(spot, c.geometry), DRAWN_INSIDE.has(probe), `${c.name} ${probe}`);
  }
});

test('the parameter long edge is 300 km raw and at most 10 km densified, its probes 50 m and 500 m inside', () => {
  const longest = name => {
    const [ring] = parameterRings(name);
    return Math.max(...ring.slice(1).map((p, i) => distanceM(ring[i], p)));
  };
  assert.ok(Math.abs(longest('parameter-long-edge-raw') - 300000) < 1000);
  assert.ok(longest('parameter-long-edge-densified') <= 10000);
  const targets = parameterTargets();
  for (const [name, metres] of [['target-edge-50m', 50], ['target-edge-500m', 500]]) {
    const [lon, lat] = targets[name].coordinates;
    assert.ok(Math.abs(distanceM([lon, 49], [lon, lat]) - metres) < 0.01, name);
  }
});

test('each new case holds the ring order and shape its name claims', () => {
  const holes = name => storedCases().find(c => c.name === name).geometry.coordinates;
  assert.deepStrictEqual(holes('polygon-hole-clockwise').map(r => signedArea2(r) > 0), [true, false]);
  assert.deepStrictEqual(holes('polygon-hole-counter-clockwise').map(r => signedArea2(r) > 0), [true, true]);
  assert.ok(signedArea2(parameterRings('parameter-counter-clockwise')[0]) > 0);
  assert.ok(signedArea2(parameterRings('parameter-clockwise')[0]) < 0);
  assert.deepStrictEqual(parameterRings('parameter-hole-clockwise').map(r => signedArea2(r) > 0), [true, false]);
  assert.deepStrictEqual(parameterRings('parameter-hole-counter-clockwise').map(r => signedArea2(r) > 0), [true, true]);
  const bowTie = parameterRings('parameter-bow-tie')[0];
  assert.ok(selfCrosses(openRing(bowTie)));
  assert.ok(parameterRings('parameter-long-edge-densified')[0].length > parameterRings('parameter-long-edge-raw')[0].length);
});

test('the long edge is 300 km on 49° N and densifies to pieces of at most 10 km', () => {
  const { ring, probes } = longEdgeCase();
  assert.ok(Math.abs(distanceM(ring[0], ring[1]) - 300000) < 1000);
  assert.ok(Math.abs(probes.in500m.coordinates[1] - 49 - 500 / 111195) < 1e-6);
  const dense = densifyRing(ring);
  const longest = Math.max(...dense.slice(1).map((p, i) => distanceM(dense[i], p)));
  assert.ok(longest <= 10000, `longest piece ${longest} m`);
  assert.deepStrictEqual(dense[dense.length - 1], ring[ring.length - 1]);
  assert.ok(dense.length > 60);
});

test('spike rows are deleted when the run fails', async () => {
  const deleted = [];
  const container = {
    items: {
      upsert: async () => { throw new Error('write refused'); },
      query: () => ({ fetchAll: async () => ({ resources: ['spike:x:polygon-4096'], requestCharge: 1 }) })
    },
    item: (id, pk) => ({ delete: async () => deleted.push([id, pk]) })
  };
  await assert.rejects(main({ container }), /write refused/);
  assert.deepStrictEqual(deleted, [['spike:x:polygon-4096', 'spike']]);
});

test('no synthetic row is written after the cleanup a failed batch triggers', async () => {
  const events = [];
  const pending = [];
  const container = {
    items: {
      upsert: (item) => {
        if (item.sourceId === 'synthetic-0') return Promise.reject(new Error('write refused'));
        const write = new Promise(resolve => setImmediate(() => { events.push('write'); resolve({ requestCharge: 1 }); }));
        pending.push(write);
        return write;
      },
      query: () => ({ fetchAll: async () => ({ resources: ['spike:x:synthetic-1'], requestCharge: 1 }) })
    },
    item: () => ({ delete: async () => events.push('delete') })
  };
  await assert.rejects(main({ container }), /write refused/);
  await Promise.allSettled(pending);
  assert.ok(events.includes('delete'));
  assert.strictEqual(events.lastIndexOf('write') < events.indexOf('delete'), true);
});

/** A container whose every write succeeds and whose every query returns `resources`. */
const answering = (resources) => ({
  items: {
    upsert: async () => ({ requestCharge: 1 }),
    query: () => ({ fetchAll: async () => ({ resources, requestCharge: 2 }) })
  }
});

test('a probe counts as found only when the query returns the row', async () => {
  const hit = await run(answering(['spike:x:point']), 'x');
  assert.strictEqual(hit['polygon-4096'].found.centre.found, true);
  assert.strictEqual(hit['parameter-polygon-4097'].found, true);
  const miss = await run(answering([]), 'x');
  assert.strictEqual(miss['polygon-4096'].found.centre.found, false);
  assert.strictEqual(miss['parameter-polygon-4097'].found, false);
});
