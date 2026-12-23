#!/usr/bin/env node
'use strict';

// Cosmos spatial checks on mapFeatures for the plan's PostGIS trigger. Rows live only under layer
// `spike` and a fresh loadId, deleted at the end. Run via demi-devbox.sh run --env test -- node <this>

const crypto = require('node:crypto');
const { getContainer } = require('../src/db/cosmos-nosql');
const { densifyRing } = require('../src/map/query-geometry');
const { logger } = require('../src/utils/logger');

const TAG = '[map-spike]';
const CONTAINER = 'mapFeatures';
const LAYER = 'spike';
const EARTH_M = 6371008.8;
const M_PER_DEG_LAT = (Math.PI * EARTH_M) / 180;
const SYNTHETIC = 2000;
const SELECTIONS = 50;

const rad = d => (d * Math.PI) / 180;

/** A closed counter-clockwise ring of exactly `positions` positions (the last repeats the first). */
function circleRing([lon, lat], radiusM, positions) {
  const ring = [];
  for (let i = 0; i < positions - 1; i++) {
    const t = (2 * Math.PI * i) / (positions - 1);
    ring.push([lon + (radiusM * Math.cos(t)) / (M_PER_DEG_LAT * Math.cos(rad(lat))), lat + (radiusM * Math.sin(t)) / M_PER_DEG_LAT]);
  }
  return [...ring, ring[0]];
}

/** Counter-clockwise box ring from its south-west corner. */
const boxRing = ([lon, lat], dLon, dLat) => [[lon, lat], [lon + dLon, lat], [lon + dLon, lat + dLat], [lon, lat + dLat], [lon, lat]];
const polygon = ring => ({ type: 'Polygon', coordinates: [ring] });
const point = p => ({ type: 'Point', coordinates: p });
const northOf = ([lon, lat], metres) => [lon, lat + metres / M_PER_DEG_LAT];
const reversed = ring => [ring[0], ...ring.slice(1, -1).reverse(), ring[0]];
/** Box ring centred on `p`, half-size `d` degrees. */
const boxAround = (p, d) => boxRing([p[0] - d, p[1] - d], 2 * d, 2 * d);
/** A 0.2-degree box centred on `p` with a 0.06-degree hole, the hole's ring clockwise or counter-clockwise. */
const holedBox = (p, holeClockwise) => polygon(boxAround(p, 0.1)).coordinates
  .concat([holeClockwise ? reversed(boxAround(p, 0.03)) : boxAround(p, 0.03)]);

/** A polygon whose 300 km south edge runs along 49° N, and probes 50 m and 500 m inside that edge. */
function longEdgeCase() {
  const west = [-125, 49];
  const dLon = 300000 / (M_PER_DEG_LAT * Math.cos(rad(49)));
  const ring = boxRing(west, dLon, 0.3);
  const mid = [west[0] + dLon / 2, 49];
  return { ring, probes: { in50m: point(northOf(mid, 50)), in500m: point(northOf(mid, 500)) } };
}

/** Every stored case: name, geometry and the probes ST_INTERSECTS should find it with. */
function storedCases() {
  const c4096 = [-123, 50];
  const probeBox = (p, d = 0.001) => polygon(boxRing([p[0] - d, p[1] - d], 2 * d, 2 * d));
  const longEdge = longEdgeCase();
  const sq = [-121, 51];
  const line1 = [[-120, 52], [-119.9, 52.05]];
  return [
    { name: 'polygon-4096', geometry: polygon(circleRing(c4096, 20000, 4096)), probes: { centre: point(c4096) } },
    { name: 'polygon-5000', geometry: polygon(circleRing([-122, 50], 20000, 5000)), probes: { centre: point([-122, 50]) } },
    {
      name: 'bow-tie',
      geometry: polygon([[-122, 51], [-121.9, 51.1], [-121.9, 51], [-122, 51.1], [-122, 51]]),
      probes: { leftLobe: point([-121.985, 51.05]) }
    },
    {
      name: 'clockwise-square',
      geometry: polygon([sq, [sq[0], sq[1] + 0.1], [sq[0] + 0.1, sq[1] + 0.1], [sq[0] + 0.1, sq[1]], sq]),
      probes: { insideDrawn: point([sq[0] + 0.05, sq[1] + 0.05]), farOutside: point([-100, 40]) }
    },
    { name: 'long-edge-raw', geometry: polygon(longEdge.ring), probes: longEdge.probes },
    { name: 'long-edge-densified', geometry: polygon(densifyRing(longEdge.ring)), probes: longEdge.probes },
    { name: 'linestring', geometry: { type: 'LineString', coordinates: line1 }, probes: { crossing: probeBox(line1[0]) } },
    {
      name: 'multilinestring',
      geometry: { type: 'MultiLineString', coordinates: [line1, [[-119.5, 52], [-119.4, 52.05]]] },
      probes: { firstPart: probeBox(line1[0]), secondPart: probeBox([-119.5, 52]) }
    },
    { name: 'point', geometry: point([-118, 52]), probes: { around: probeBox([-118, 52]) } },
    {
      name: 'multipoint',
      geometry: { type: 'MultiPoint', coordinates: [[-117, 52], [-116.5, 52]] },
      probes: { firstPart: probeBox([-117, 52]), secondPart: probeBox([-116.5, 52]) }
    },
    {
      name: 'multipolygon-two-parts',
      geometry: { type: 'MultiPolygon', coordinates: [[boxAround([-116, 51], 0.05)], [boxAround([-115.8, 51], 0.05)]] },
      probes: { firstPart: point([-116, 51]), secondPart: point([-115.8, 51]), between: point([-115.9, 51]) }
    },
    {
      name: 'polygon-hole-clockwise',
      geometry: { type: 'Polygon', coordinates: holedBox([-115, 51], true) },
      probes: { inHole: point([-115, 51]), inSolid: point([-115.07, 51]) }
    },
    {
      name: 'polygon-hole-counter-clockwise',
      geometry: { type: 'Polygon', coordinates: holedBox([-114.5, 51], false) },
      probes: { inHole: point([-114.5, 51]), inSolid: point([-114.57, 51]) }
    }
  ];
}

const INSIDE = [-115, 53];
const SECOND = [-114.8, 53];
const BETWEEN = [-114.9, 53];
const HOLE = [-114, 53];

/** Stored points the parameter cases probe, by row name. */
function parameterTargets() {
  const { probes } = longEdgeCase();
  return {
    'target-inside': point(INSIDE),
    'target-far': point([-100, 40]),
    'target-second': point(SECOND),
    'target-between': point(BETWEEN),
    'target-hole': point(HOLE),
    'target-solid': point([HOLE[0] - 0.07, HOLE[1]]),
    'target-edge-50m': probes.in50m,
    'target-edge-500m': probes.in500m
  };
}

/** Parameter geometries and the stored target each probe should (or should not) find. */
function parameterCases() {
  const box = boxAround(INSIDE, 0.05);
  const [x, y] = INSIDE;
  const { ring } = longEdgeCase();
  return [
    { name: 'parameter-counter-clockwise', geometry: polygon(box), targets: { inside: 'target-inside', farOutside: 'target-far' } },
    { name: 'parameter-clockwise', geometry: polygon(reversed(box)), targets: { inside: 'target-inside', farOutside: 'target-far' } },
    {
      // Lobes meet at x + 0.035; the target sits in the west lobe.
      name: 'parameter-bow-tie',
      geometry: polygon([[x - 0.015, y - 0.05], [x + 0.085, y + 0.05], [x + 0.085, y - 0.05], [x - 0.015, y + 0.05], [x - 0.015, y - 0.05]]),
      targets: { westLobe: 'target-inside', farOutside: 'target-far' }
    },
    { name: 'parameter-long-edge-raw', geometry: polygon(ring), targets: { in50m: 'target-edge-50m', in500m: 'target-edge-500m' } },
    { name: 'parameter-long-edge-densified', geometry: polygon(densifyRing(ring)), targets: { in50m: 'target-edge-50m', in500m: 'target-edge-500m' } },
    {
      name: 'parameter-multipolygon',
      geometry: { type: 'MultiPolygon', coordinates: [[boxAround(INSIDE, 0.05)], [boxAround(SECOND, 0.05)]] },
      targets: { firstPart: 'target-inside', secondPart: 'target-second', between: 'target-between', farOutside: 'target-far' }
    },
    { name: 'parameter-hole-clockwise', geometry: { type: 'Polygon', coordinates: holedBox(HOLE, true) }, targets: { inHole: 'target-hole', inSolid: 'target-solid' } },
    { name: 'parameter-hole-counter-clockwise', geometry: { type: 'Polygon', coordinates: holedBox(HOLE, false) }, targets: { inHole: 'target-hole', inSolid: 'target-solid' } }
  ];
}

/** Seeded 0..1 sequence, so the selections replay. */
function seeded(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

async function timed(fn) {
  const start = Date.now();
  try {
    const r = await fn();
    return { ok: true, ru: r.requestCharge, ms: Date.now() - start, resources: r.resources };
  } catch (err) {
    return { ok: false, ru: err.headers?.['x-ms-request-charge'] ? Number(err.headers['x-ms-request-charge']) : null, ms: Date.now() - start, error: err.message };
  }
}

const row = (loadId, name, geometry, kind = 'spike') =>
  ({ id: `${LAYER}:${loadId}:${name}`, layer: LAYER, loadId, sourceId: name, kind, read: [], geometry });

async function run(container, loadId) {
  const query = (sql, parameters) => timed(() => container.items.query({ query: sql, parameters }, { partitionKey: LAYER }).fetchAll());
  const hits = (id, g) => query('SELECT VALUE c.id FROM c WHERE c.id = @id AND ST_INTERSECTS(c.geometry, @g)',
    [{ name: '@id', value: id }, { name: '@g', value: g }]);
  const results = {};

  for (const c of storedCases()) {
    const item = row(loadId, c.name, c.geometry);
    const write = await timed(() => container.items.upsert(item));
    const valid = await query('SELECT VALUE ST_ISVALIDDETAILED(c.geometry) FROM c WHERE c.id = @id', [{ name: '@id', value: item.id }]);
    const found = {};
    for (const [probe, g] of Object.entries(c.probes)) {
      const q = await hits(item.id, g);
      found[probe] = { found: q.ok ? q.resources.length === 1 : null, ru: q.ru, error: q.error };
    }
    results[c.name] = { write: { ok: write.ok, ru: write.ru, error: write.error }, valid: valid.resources?.[0] ?? valid.error, found };
    logger.info(`${TAG} ${c.name} ${JSON.stringify(results[c.name])}`);
  }

  for (const positions of [4096, 4097]) {
    const q = await hits(row(loadId, 'point').id, polygon(circleRing([-118, 52], 5000, positions)));
    results[`parameter-polygon-${positions}`] = { ok: q.ok, found: q.ok ? q.resources.length === 1 : null, ru: q.ru, error: q.error };
    logger.info(`${TAG} parameter-polygon-${positions} ${JSON.stringify(results[`parameter-polygon-${positions}`])}`);
  }

  for (const [name, geometry] of Object.entries(parameterTargets())) {
    const write = await timed(() => container.items.upsert(row(loadId, name, geometry)));
    if (!write.ok) throw new Error(`${TAG} target ${name} not written: ${write.error}`);
  }
  for (const c of parameterCases()) {
    const found = {};
    for (const [probe, target] of Object.entries(c.targets)) {
      const q = await hits(row(loadId, target).id, c.geometry);
      found[probe] = { found: q.ok ? q.resources.length === 1 : null, ru: q.ru, error: q.error };
    }
    results[c.name] = { found };
    logger.info(`${TAG} ${c.name} ${JSON.stringify(results[c.name])}`);
  }

  // 2,000 one-km squares in a grid, then 50 sequential selections of about 5 km each.
  const origin = [-128, 54];
  const cell = 0.02;
  let writeRu = 0;
  for (let i = 0; i < SYNTHETIC; i += 50) {
    // Settle the whole batch first, so no write lands after the cleanup that a failure triggers.
    const batch = await Promise.allSettled(Array.from({ length: Math.min(50, SYNTHETIC - i) }, (_, k) => {
      const n = i + k;
      const sw = [origin[0] + (n % 50) * cell, origin[1] + Math.floor(n / 50) * cell];
      return container.items.upsert(row(loadId, `synthetic-${n}`, polygon(boxRing(sw, 0.012, 0.009)), 'synthetic'));
    }));
    const failed = batch.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    writeRu += batch.reduce((s, r) => s + r.value.requestCharge, 0);
  }
  const next = seeded(49);
  const selections = [];
  for (let s = 0; s < SELECTIONS; s++) {
    const sw = [origin[0] + next() * 50 * cell, origin[1] + next() * 40 * cell];
    selections.push(await query(
      "SELECT TOP 100 c.id FROM c WHERE c.layer = @layer AND c.loadId = @loadId AND c.kind = 'synthetic' AND ST_INTERSECTS(c.geometry, @g)",
      [{ name: '@layer', value: LAYER }, { name: '@loadId', value: loadId }, { name: '@g', value: polygon(boxRing(sw, 0.07, 0.045)) }]));
  }
  results.selections = {
    features: SYNTHETIC, writeRu,
    queries: selections.length, failed: selections.filter(q => !q.ok).length,
    totalRu: selections.reduce((s, q) => s + (q.ru ?? 0), 0),
    totalMs: selections.reduce((s, q) => s + q.ms, 0),
    matches: selections.map(q => q.resources?.length ?? null)
  };
  logger.info(`${TAG} selections ${JSON.stringify(results.selections)}`);
  return results;
}

/** Deletes every row under this run's loadId, including rows whose write reported an error. */
async function cleanup(container, loadId) {
  const { resources } = await container.items.query({
    query: 'SELECT VALUE c.id FROM c WHERE c.layer = @layer AND c.loadId = @loadId',
    parameters: [{ name: '@layer', value: LAYER }, { name: '@loadId', value: loadId }]
  }, { partitionKey: LAYER }).fetchAll();
  for (const id of resources) await container.item(id, LAYER).delete();
  logger.info(`${TAG} deleted ${resources.length} spike rows under ${loadId}`);
}

async function main({ container = getContainer(CONTAINER) } = {}) {
  if (!container) throw new Error(`${TAG} COSMOS_ENDPOINT is not set`);
  const loadId = `spike-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
  logger.info(`${TAG} writing under layer ${LAYER}, loadId ${loadId}`);
  try {
    const results = await run(container, loadId);
    logger.info(`${TAG} result ${JSON.stringify(results)}`);
  } finally {
    await cleanup(container, loadId);
  }
}

if (require.main === module) {
  main().catch((err) => {
    logger.error(`${TAG} failed`, { error: err.message, stack: err.stack });
    process.exitCode = 1;
  });
}

module.exports = { main, run, circleRing, longEdgeCase, storedCases, parameterTargets, parameterCases };
