'use strict';

// The field redactor, run at the response boundary and never in a repository read: controllers spread
// what they read back into an upsert (/demi/decisions/adr-010-attribute-level-access-control/ "Decision").

const { catalogFor, CATALOGS } = require('./catalog');
const { LEVELS, levelOf } = require('./level');
const PREDICATES = require('./predicates');
const config = require('../config');
const { levelOfRead, LEVEL_TOKENS } = require('../helpers/access-sql');

// `highlighted` is search markup a reader binds as HTML; `readLevel` is derived from `read[]` per response.
const ALWAYS_REFUSED = ['vis', 'highlighted', 'readLevel'];

// A `when` naming a predicate that does not exist would widen nothing and say nothing. Throwing at
// load stops a renamed or half-shipped predicate from silently pinning a field to `defaultVis`.
for (const [entity, catalog] of Object.entries(CATALOGS)) {
  for (const [field, entry] of Object.entries(catalog)) {
    if (entry && entry.when !== undefined && !Object.hasOwn(PREDICATES, entry.when)) {
      throw new Error(`[vis] unknown predicate "${entry.when}" on ${entity}.${field}`);
    }
    // A broken `dialOf` chain would throw on every response holding the key.
    const seen = new Set([field]);
    for (let next = entry && entry.dialOf; next !== undefined; next = catalog[next].dialOf) {
      if (!Object.hasOwn(catalog, next) || seen.has(next)) {
        throw new Error(`[vis] dialOf on ${entity}.${field} names no field or loops`);
      }
      seen.add(next);
    }
  }
}

/**
 * The ONLY place the level order is assumed (/demi/access/attribute-level-access/ "Catalog").
 */
function visible(level, effVis) {
  return level <= effVis;
}

/**
 * A dial restricts below `defaultVis` and never above `maxVis`; anything else falls back. A dial
 * beats the predicate: a classified field stays classified whatever the record says.
 */
function effectiveVis(entry, dial, record) {
  if (LEVELS.includes(dial)) return Math.min(dial, entry.maxVis);
  if (entry.when && PREDICATES[entry.when](record || {})) return entry.maxVis;
  return entry.defaultVis;
}

/** `read[]` is authoritative and `isPublished` mirrors it — same rule as repositories/projects.js. */
function derivePublished(doc) {
  if (Array.isArray(doc.read) && doc.read.length) return doc.read.includes('public');
  return doc.isPublished === true;
}

/** The row's ladder level by name, or undefined with no ACL to read; level 0 is the sealed compartment. */
function deriveReadLevel(doc) {
  if (!Array.isArray(doc.read)) return undefined;
  const level = levelOfRead(doc.read);
  return level === 0 ? 'sealed' : LEVEL_TOKENS[level];
}

/** Fields computed from the row, never copied: a stored value under one of these names is dropped. */
const DERIVED = {
  isPublished: derivePublished,
  pinsPublished: PREDICATES.pinsPublished,
  readLevel: deriveReadLevel
};

/** A key's level under its own dial and those of the fields it stands in for (`dialOf`, followed down). */
function fieldVis(catalog, dials, key, record) {
  const entry = catalog[key];
  const own = effectiveVis(entry, dials[key], record);
  return entry.dialOf ? Math.min(own, fieldVis(catalog, dials, entry.dialOf, record)) : own;
}

/** A child's level under every dial that reaches it, the strictest winning, its parent's included. */
function childVis(catalog, dials, key, catalogKey, record) {
  const own = fieldVis(catalog, dials, catalogKey, record);
  return LEVELS.includes(dials[key]) ? Math.min(own, dials[key]) : own;
}

/** The listed children of a dotted catalog key, for a parent the caller cannot see whole. */
function visibleChildren(catalog, dials, level, key, value, record) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const prefix = `${key}.`;
  const out = {};
  for (const catalogKey of Object.keys(catalog)) {
    if (!catalogKey.startsWith(prefix)) continue;
    const child = catalogKey.slice(prefix.length);
    if (!(child in value)) continue;
    // `sources.*` leaves the API only for the keys ENRICHMENT_SOURCES names; prod lists only the map
    // layers eao-project-features and pip-consultation-areas, so no `sources` key leaves there.
    if (key === 'sources' && !config.enrichmentSources.includes(child)) continue;
    if (visible(level, childVis(catalog, dials, key, catalogKey, record))) out[child] = value[child];
  }

  return Object.keys(out).length ? out : null;
}

/**
 * One record as this caller may see it. `catalogFor` runs first for EVERY caller, level 0 included,
 * so an unknown entity throws instead of returning an unfiltered record.
 */
function redactForAccess(entity, doc, access) {
  const catalog = catalogFor(entity);
  if (!doc || typeof doc !== 'object') return doc;

  const level = levelOf(access);
  const dials = doc.vis && typeof doc.vis === 'object' ? doc.vis : {};

  const out = {};
  for (const [key, value] of Object.entries(doc)) {
    if (Object.hasOwn(DERIVED, key)) continue;

    // Object.hasOwn: a stored key named constructor/toString must not hit Object.prototype.
    const entry = Object.hasOwn(catalog, key) ? catalog[key] : undefined;
    if (!entry) continue;

    if (visible(level, fieldVis(catalog, dials, key, doc))) {
      out[key] = value;
      continue;
    }

    const children = visibleChildren(catalog, dials, level, key, value, doc);
    if (children) out[key] = children;
  }

  // `highlighted` copies the fields it names, and `markedField` falls back to the whole raw value
  // when there is no fragment, so it keeps only fields the row still holds.
  if (out.highlighted && typeof out.highlighted === 'object') {
    out.highlighted = Object.fromEntries(
      Object.entries(out.highlighted).filter(([field]) => Object.hasOwn(out, field)));
  }

  for (const [field, derive] of Object.entries(DERIVED)) {
    if (!catalog[field] || !visible(level, effectiveVis(catalog[field], dials[field], doc))) continue;
    const value = derive(doc);
    if (value !== undefined) out[field] = value;
  }

  return out;
}

function redactAllForAccess(entity, docs, access) {
  if (!Array.isArray(docs)) return docs;
  return docs.map(doc => redactForAccess(entity, doc, access));
}

/**
 * Refuses ALWAYS_REFUSED at every level, anything uncatalogued, anything the caller cannot see on the
 * existing row (/demi/access/attribute-level-access/ "Registered entities").
 */
function refusedWriteKeys(entity, changes, access, existing) {
  const catalog = catalogFor(entity);
  const dials = existing && existing.vis && typeof existing.vis === 'object' ? existing.vis : {};
  const level = levelOf(access);
  return Object.keys(changes).filter(key => ALWAYS_REFUSED.includes(key) || !Object.hasOwn(catalog, key) ||
    !visible(level, fieldVis(catalog, dials, key, existing)));
}

module.exports = { visible, effectiveVis, redactForAccess, redactAllForAccess, refusedWriteKeys };
