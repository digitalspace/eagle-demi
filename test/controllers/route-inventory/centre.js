'use strict';

// Centre routes. Format: test/controllers/route-inventory.test.js.
module.exports = {
  'POST /eao-analytics': { exempt: 'overwrites the caller\'s own last-login time for one app; no record data changes' },
  'PUT /centre/search-view/columns/:group': { action: 'centre.search.columns' },
  'PUT /centre/search-view/default': { action: 'centre.search.default' },
  'PUT /centre/searches': { action: 'centre.search.save' },
  'PUT /centre/searches/:slug': { action: 'centre.search.update' },
  'DELETE /centre/searches/:slug': { action: 'centre.search.delete' },
  'POST /centre/exports': { action: 'centre.search.export' }
};
