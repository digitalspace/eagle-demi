'use strict';

// A clockwise ring reads as the inverse region in Cosmos and a wrong position count moves the 4,096
// boundary, so a geometry slip would make the spike report the wrong answer.

const test = require('node:test');
const assert = require('node:assert');
const { main, run, distanceM, circleRing, densifyRing, longEdgeCase, storedCases } = require('../../scripts/map-spatial-spike');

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
