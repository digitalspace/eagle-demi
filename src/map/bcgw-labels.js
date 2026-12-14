'use strict';

/**
 * Names of warehouse features, built from the columns the layer's published style labels them with on the map.
 * Takes bcgw's `call` as an argument, so this module never requires bcgw.js.
 */

const STYLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STYLE_BYTES = 512 * 1024;
// With less budget left than this, the answer goes out without names.
const MIN_BUDGET_MS = 2000;
// A label built from more columns is a description, not a name.
const MAX_LABEL_COLUMNS = 3;
const LABEL = /<(?:\w+:)?Label>([\s\S]*?)<\/(?:\w+:)?Label>/g;
const LABEL_PROPERTY = /<(?:\w+:)?PropertyName>\s*([A-Za-z0-9_]+)\s*<\/(?:\w+:)?PropertyName>/g;

const kept = new Map();

function columnsOf(style) {
  for (const [, label] of style.matchAll(LABEL)) {
    const columns = [...new Set([...label.matchAll(LABEL_PROPERTY)].map(found => found[1]))];
    // Later rules draw the same layer at other scales; a name takes the first label.
    if (columns.length > 0) return columns.slice(0, MAX_LABEL_COLUMNS);
  }
  return [];
}

/** Columns the layer's style labels features with, kept 7 days; [] when it labels nothing or cannot be read in time. */
function labelColumns(objectName, call, deadline) {
  const known = kept.get(objectName);
  if (known && known.expiresAt > Date.now()) return known.columns;
  if (deadline - Date.now() < MIN_BUDGET_MS) return Promise.resolve([]);
  const entry = { expiresAt: Date.now() + STYLE_TTL_MS };
  const params = { service: 'WMS', version: '1.1.1', request: 'GetStyles', layers: `pub:${objectName}` };
  entry.columns = call(objectName, 'labels', params, { maxBytes: MAX_STYLE_BYTES, deadline }).then(columnsOf, () => {
    // A failed read says nothing about the style, so the next request tries again. `call` has logged it.
    if (kept.get(objectName) === entry) kept.delete(objectName);
    return [];
  });
  kept.set(objectName, entry);
  return entry.columns;
}

/** The label columns' values joined by a space, or null when none has a value. */
function nameOf(columns, properties) {
  const values = columns
    .map(column => properties[column])
    .filter(value => value !== null && value !== undefined)
    .map(value => String(value).trim())
    .filter(Boolean);
  return values.length > 0 ? values.join(' ') : null;
}

module.exports = { labelColumns, nameOf };
