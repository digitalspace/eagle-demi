'use strict';

// Kept out of src/config.js, which is at its size ceiling. config.js never requires this file.
const config = require('../config');

/**
 * Hosted layers the build job knows (`map-build/specs.py`). `requiredMapLevel` is the map entitlement a
 * caller needs on top of the row ACL: consultation areas need `MAP/CONSULTATION` or better.
 */
const LAYERS = Object.freeze({
  'eao-project-features': Object.freeze({ requiredMapLevel: 0 }),
  'pip-consultation-areas': Object.freeze({ requiredMapLevel: 1 })
});

// The job fixes the queue name (`map-build/job.py`); it lives on the Flex host account.
const BUILD_QUEUE = 'map-build';
const BUILDS_CONTAINER = 'builds';
const TILES_CONTAINER = 'tiles';
const LOAD_ID = /^[A-Za-z0-9-]{1,64}$/;

// Long enough for a large layer's row writes; a redelivery after the 1-hour visibility timeout finds it expired.
const COMMIT_LEASE_MS = 40 * 60 * 1000;
// A load with fewer rows than this share of the current version is refused unless the load allows it.
const SHRINK_FLOOR = 0.9;

const map = {
  // Empty: no map account, so the commit cannot read build output or start a rebuild.
  get storageAccount() { return config.envTrim('MAP_STORAGE_ACCOUNT'); }
};

module.exports = {
  map,
  LAYERS,
  BUILD_QUEUE,
  BUILDS_CONTAINER,
  TILES_CONTAINER,
  LOAD_ID,
  COMMIT_LEASE_MS,
  SHRINK_FLOOR
};
