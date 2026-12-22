'use strict';

// Map routes. Format: test/controllers/route-inventory.test.js.
module.exports = {
  'POST /map/whats-here': { exempt: 'read-only spatial query; POST only because the body holds geometry' },
  'POST /map/catalogue/identify': { exempt: 'read-only catalogue lookup; POST only because the body holds the layer list and bbox' },
  'POST /admin/map/layers/:key/deliveries': { action: 'map.delivery.create' },
  'POST /admin/map/layers/:key/rebuild': { action: 'map.layer.rebuild' },
  'PUT /admin/map/layers/:key/style': { action: 'map.layer.style' },
  'POST /map/imports': { action: 'map.import.create' },
  'PUT /map/imports/:id': { action: 'map.import.update' },
  'DELETE /map/imports/:id': { action: 'map.import.delete' },
  'PUT /map/state': { action: 'map.state.update' }
};
