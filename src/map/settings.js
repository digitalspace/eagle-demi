'use strict';

// Kept out of src/config.js, which is at its size ceiling. config.js never requires this file.
const config = require('../config');

/**
 * Hosted layers the build job knows (`map-build/specs.py`). `requiredMapLevel` is the map entitlement on
 * top of the row ACL; `trackLinked` layers carry Track ids that `link.json` maps to projects.
 */
const LAYERS = Object.freeze({
  'eao-project-features': Object.freeze({ requiredMapLevel: 0, trackLinked: true }),
  'pip-consultation-areas': Object.freeze({ requiredMapLevel: 1, trackLinked: false })
});

// Layers that may hold a style. Never a `trackLinked` one: a style names features, hidden projects' too.
const STYLED_LAYERS = Object.freeze(['pip-consultation-areas']);

// The job fixes the queue name (`map-build/job.py`); it lives on the Flex host account.
const BUILD_QUEUE = 'map-build';
const INCOMING_CONTAINER = 'incoming';
const QUARANTINE_CONTAINER = 'quarantine';
const SOURCES_CONTAINER = 'sources';
const BUILDS_CONTAINER = 'builds';
const TILES_CONTAINER = 'tiles';
const IMPORTS_CONTAINER = 'imports';
const LOAD_ID = /^[A-Za-z0-9-]{1,64}$/;
// The import job takes only a lower-case UUID (`map-build/imports.py`); `crypto.randomUUID` makes one.
const IMPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const IN_FLIGHT = Object.freeze(['scanning', 'building', 'committing']);
const FINISHED = Object.freeze(['committed', 'refused', 'failed', 'superseded']);

// Long enough for a large layer's row writes; a redelivery after the 1-hour visibility timeout finds it expired.
const COMMIT_LEASE_MS = 40 * 60 * 1000;
// A load with fewer rows than this share of the current version is refused unless the load allows it.
const SHRINK_FLOOR = 0.9;

const map = {
  // Empty: no map account, so the commit cannot read build output or start a rebuild.
  get storageAccount() { return config.envTrim('MAP_STORAGE_ACCOUNT'); },
  get commitQueue() { return config.envTrim('MAP_COMMIT_QUEUE'); },
  // Empty: imports are off. The import job reads `map-import`, so this must name that queue.
  get importQueue() { return config.envTrim('MAP_IMPORT_QUEUE'); }
};

/** A known layer that ENRICHMENT_SOURCES lists; any other key answers as if it did not exist. */
const isListed = layer => Object.hasOwn(LAYERS, layer) && config.enrichmentSources.includes(layer);

module.exports = {
  map,
  LAYERS,
  STYLED_LAYERS,
  BUILD_QUEUE,
  INCOMING_CONTAINER,
  QUARANTINE_CONTAINER,
  SOURCES_CONTAINER,
  BUILDS_CONTAINER,
  TILES_CONTAINER,
  IMPORTS_CONTAINER,
  LOAD_ID,
  IMPORT_ID,
  IN_FLIGHT,
  FINISHED,
  COMMIT_LEASE_MS,
  SHRINK_FLOOR,
  isListed
};
