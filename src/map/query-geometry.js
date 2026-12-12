'use strict';

// Query geometry for Cosmos ST_INTERSECTS. Cosmos reads a clockwise outer ring as the rest of the globe
// and tests polygon edges as great circles, so every parameter polygon is normalised here first.

const EARTH_RADIUS_M = 6371008.8;
const M_PER_DEG = (EARTH_RADIUS_M * Math.PI) / 180;
// As map-build/geometry.py SEGMENT_DEG: a degree of longitude is never longer than one of latitude, so a
// piece this many degrees long is at most 10 km on the ground in any direction.
const SEGMENT_DEG = (10000 - 50) / M_PER_DEG;

const sameSpot = (a, b) => a[0] === b[0] && a[1] === b[1];
const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

/** Twice the ring's signed area; positive when its vertices run counter-clockwise. */
function signedArea(vertices) {
  return vertices.reduce((sum, [x, y], i) => {
    const [nextX, nextY] = vertices[(i + 1) % vertices.length];
    return sum + x * nextY - nextX * y;
  }, 0);
}

/** The ring without its closing position. */
const openRing = ring => (ring.length > 1 && sameSpot(ring[0], ring[ring.length - 1]) ? ring.slice(0, -1) : ring);

/** The ring closed and running counter-clockwise when `outer`, clockwise when not; its first vertex stays first. */
function orientRing(ring, outer) {
  const vertices = openRing(ring);
  if (vertices.length === 0) return ring;
  const area = signedArea(vertices);
  const ordered = area !== 0 && (area > 0) !== outer ? [vertices[0], ...vertices.slice(1).reverse()] : vertices;
  return [...ordered, ordered[0]];
}

const orientPolygon = rings => rings.map((ring, i) => orientRing(ring, i === 0));

/** A Polygon or MultiPolygon with outer rings counter-clockwise, holes clockwise, every ring closed; other types as given. */
function normalise(geometry) {
  if (geometry.type === 'Polygon') return { type: 'Polygon', coordinates: orientPolygon(geometry.coordinates) };
  if (geometry.type === 'MultiPolygon') return { type: 'MultiPolygon', coordinates: geometry.coordinates.map(orientPolygon) };
  return geometry;
}

/** The closed ring with every edge cut into equal pieces of at most SEGMENT_DEG along the drawn line. */
function densifyRing(ring) {
  const out = [ring[0]];
  for (let i = 1; i < ring.length; i++) {
    const [a, b] = [ring[i - 1], ring[i]];
    const pieces = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / SEGMENT_DEG));
    for (let k = 1; k < pieces; k++) out.push([a[0] + ((b[0] - a[0]) * k) / pieces, a[1] + ((b[1] - a[1]) * k) / pieces]);
    out.push(b);
  }
  return out;
}

const within = (p, a, b) => Math.min(a[0], b[0]) <= p[0] && p[0] <= Math.max(a[0], b[0]) &&
  Math.min(a[1], b[1]) <= p[1] && p[1] <= Math.max(a[1], b[1]);

/** Do segments ab and cd cross or touch? */
function segmentsMeet(a, b, c, d) {
  const [d1, d2, d3, d4] = [cross(c, d, a), cross(c, d, b), cross(a, b, c), cross(a, b, d)];
  if (d1 * d2 < 0 && d3 * d4 < 0) return true;
  return (d1 === 0 && within(a, c, d)) || (d2 === 0 && within(b, c, d)) || (d3 === 0 && within(c, a, b)) || (d4 === 0 && within(d, a, b));
}

/** Does the open ring (no repeated neighbours) cross, touch or fold back on itself? */
function selfCrosses(vertices) {
  const n = vertices.length;
  const at = i => vertices[i % n];
  for (let i = 0; i < n; i++) {
    const [a, b, c] = [at(i), at(i + 1), at(i + 2)];
    if (cross(a, b, c) === 0 && (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) < 0) return true;
    for (let j = i + 2; j < n - (i === 0 ? 1 : 0); j++) {
      if (segmentsMeet(a, b, at(j), at(j + 1))) return true;
    }
  }
  return false;
}

module.exports = { SEGMENT_DEG, sameSpot, signedArea, openRing, normalise, densifyRing, selfCrosses };
