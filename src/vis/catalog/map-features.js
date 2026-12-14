'use strict';

// Field visibility for a hosted map row (`map-build` row contract). Descriptive fields follow the row's
// own `read[]`; Nation contacts and the GIS comment stay staff only.
module.exports = {
  id: { defaultVis: 4, maxVis: 4 },
  layer: { defaultVis: 4, maxVis: 4 },
  loadId: { defaultVis: 4, maxVis: 4 },
  sourceId: { defaultVis: 4, maxVis: 4 },
  part: { defaultVis: 4, maxVis: 4 },
  projectId: { defaultVis: 4, maxVis: 4 },
  trackId: { defaultVis: 4, maxVis: 4 },
  kind: { defaultVis: 4, maxVis: 4 },
  label: { defaultVis: 4, maxVis: 4 },
  geometry: { defaultVis: 4, maxVis: 4 },
  geometryTolerance: { defaultVis: 4, maxVis: 4 },
  geometryValid: { defaultVis: 4, maxVis: 4 },
  bbox: { defaultVis: 4, maxVis: 4 },

  // Footprints.
  sourceLayer: { defaultVis: 4, maxVis: 4 },
  projectName: { defaultVis: 4, maxVis: 4 },
  proponent: { defaultVis: 4, maxVis: 4 },
  category: { defaultVis: 4, maxVis: 4 },
  subcategory: { defaultVis: 4, maxVis: 4 },
  componentType: { defaultVis: 4, maxVis: 4 },
  amendmentNumber: { defaultVis: 4, maxVis: 4 },
  comment: { defaultVis: 4, maxVis: 4 },
  sourceOfSpatial: { defaultVis: 4, maxVis: 4 },
  sensitive: { defaultVis: 4, maxVis: 4 },
  adjusted: { defaultVis: 4, maxVis: 4 },
  dateReceived: { defaultVis: 4, maxVis: 4 },
  gisComment: { defaultVis: 2, maxVis: 2 },

  // Consultation areas.
  areaLabel: { defaultVis: 4, maxVis: 4 },
  mapSource: { defaultVis: 4, maxVis: 4 },
  verified: { defaultVis: 4, maxVis: 4 },
  lowConfidence: { defaultVis: 4, maxVis: 4 },
  sensitivity: { defaultVis: 4, maxVis: 4 },
  assertedAggregate: { defaultVis: 4, maxVis: 4 },
  updateDate: { defaultVis: 4, maxVis: 4 },
  contactType: { defaultVis: 4, maxVis: 4 },
  featureCode: { defaultVis: 4, maxVis: 4 },
  areaSqm: { defaultVis: 4, maxVis: 4 },
  perimeterM: { defaultVis: 4, maxVis: 4 },
  // Personal data: read only through consultation-area detail, each read audited.
  contacts: { defaultVis: 2, maxVis: 2 },

  // Lets an unchanged feature be told apart across loads; bookkeeping, no response carries it.
  contentHash: { defaultVis: 0, maxVis: 0 },
  read: { defaultVis: 0, maxVis: 0 },
  vis: { defaultVis: 0, maxVis: 0 },

  _rid: { defaultVis: 0, maxVis: 0 },
  _self: { defaultVis: 0, maxVis: 0 },
  _attachments: { defaultVis: 0, maxVis: 0 },
  _ts: { defaultVis: 0, maxVis: 0 },
  // Unlike writable entities: only the build job writes map rows, so no caller needs the concurrency token.
  _etag: { defaultVis: 0, maxVis: 0 }
};
