'use strict';

// The stored style of a hosted line layer: colour and width, each a MapLibre `match` on one feature
// field. The tiles carry that field as `label`, so the stored matches read `label`.

const TILE_FIELD = 'label';
const MAX_CLASSES = 400;
const MAX_BYTES = 256 * 1024;
const MAX_FIELD = 64;
const MAX_LABEL = 200;
const MAX_WIDTH = 20;
const MAX_ZOOM = 24;
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

const isColour = value => typeof value === 'string' && HEX.test(value);
const isWidth = value => typeof value === 'number' && value >= 0 && value <= MAX_WIDTH;
const isLabel = value => typeof value === 'string' && value.length <= MAX_LABEL;
const hasExactly = (object, keys) =>
  object !== null && typeof object === 'object' && !Array.isArray(object) &&
  Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));

/** Field name of `["match", ["get", field], label, output, ..., fallback]`, or null when the shape is wrong. */
function matchField(expr, isOutput) {
  if (!Array.isArray(expr) || expr[0] !== 'match' || expr.length < 5 || expr.length % 2 === 0) return null;
  if ((expr.length - 3) / 2 > MAX_CLASSES) return null;
  const [, input] = expr;
  if (!Array.isArray(input) || input.length !== 2 || input[0] !== 'get') return null;
  if (typeof input[1] !== 'string' || input[1].length === 0 || input[1].length > MAX_FIELD) return null;
  if (!isOutput(expr.at(-1))) return null;
  const labels = expr.slice(2, -1).filter((_, i) => i % 2 === 0);
  const outputs = expr.slice(2, -1).filter((_, i) => i % 2 === 1);
  // MapLibre refuses the whole layer on a repeated label.
  if (!labels.every(isLabel) || new Set(labels).size !== labels.length || !outputs.every(isOutput)) return null;
  return input[1];
}

const onLabel = expr => ['match', ['get', TILE_FIELD], ...expr.slice(2)];

/**
 * `{style, classes}` for a `{paint, minZoom}` body, or `{error}`. Error texts are fixed: they never
 * repeat any part of the body, which names consultation areas.
 */
function parseStyle(body) {
  if (!hasExactly(body, ['paint', 'minZoom'])) return { error: 'The body must be {paint, minZoom}.' };
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BYTES) return { error: `The style must be at most ${MAX_BYTES} bytes.` };
  const { paint, minZoom } = body;
  if (typeof minZoom !== 'number' || minZoom < 0 || minZoom > MAX_ZOOM) {
    return { error: `minZoom must be a number from 0 to ${MAX_ZOOM}.` };
  }
  if (!hasExactly(paint, ['line-color', 'line-width'])) return { error: 'paint must hold line-color and line-width only.' };
  const field = matchField(paint['line-color'], isColour);
  if (!field) {
    return {
      error: `line-color must be a match on one feature field: up to ${MAX_CLASSES} unique labels of up to ` +
        `${MAX_LABEL} characters, each with a #rgb or #rrggbb colour, then a fallback colour.`
    };
  }
  if (matchField(paint['line-width'], isWidth) !== field) {
    return {
      error: `line-width must be a match on the same field as line-color: up to ${MAX_CLASSES} unique labels, ` +
        `each with a width from 0 to ${MAX_WIDTH}, then a fallback width.`
    };
  }
  const style = { paint: { 'line-color': onLabel(paint['line-color']), 'line-width': onLabel(paint['line-width']) }, minZoom };
  return { style, classes: (paint['line-color'].length - 3) / 2 };
}

module.exports = { parseStyle, MAX_CLASSES };
