'use strict';

// A clockwise ring reads as the inverse region in Cosmos and a wrong position count moves the 4,096
// boundary, so a geometry slip would make the spike report the wrong answer.

const test = require('node:test');
const assert = require('node:assert');
const { main, distanceM, circleRing, densifyRing, longEdgeCase, storedCases } = require('../../scripts/map-spatial-spike');

const signedArea2 = ring => ring.slice(0, -1).reduce((s, p, i) => s + p[0] * ring[i + 1][1] - ring[i + 1][0] * p[1], 0);
const caseRing = name => storedCases().find(c => c.name === name).geometry.coordinates[0];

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

test('the long edge is 300 km on 49° N and densifies to pieces of at most 10 km', () => {
  const { ring, probes } = longEdgeCase();
  assert.ok(Math.abs(distanceM(ring[0], ring[1]) - 300000) < 1000);
  assert.ok(Math.abs(probes.in500m.coordinates[1] - 49 - 500 / 111195) < 1e-6);
  const dense = densifyRing(ring, 10000);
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
