'use strict';

// eagle-api's `/search` and comment endpoints as the backfill reads them, with no network.

const assert = require('node:assert');

const sources = require('../../src/seed/sources');

const BASE = 'https://eagle-test.example/api/public';
const PAGE_SIZE = 2;

/**
 * `src/seed/sources.js` with real count helpers and stubbed fetches: `fetchAllPages` page by page,
 * `fetchJsonWithHeaders` for the comment endpoint, whose total lives in the header.
 */
function stubSources({ datasets = {}, commentItems = [], commentTotal = null } = {}) {
  const urls = [];
  return {
    EAGLE_API_BASE: BASE,
    PAGE_SIZE,
    freshById: sources.freshById,
    settledTotal: sources.settledTotal,
    urls,
    fetchAllPages: async (base, dataset, opts = {}) => {
      assert.strictEqual(base, BASE);
      const rows = datasets[dataset] || [];
      if (opts.accumulate === false) {
        for (let i = 0; i < rows.length; i += PAGE_SIZE) {
          await opts.onPage(rows.slice(i, i + PAGE_SIZE));
        }
        return { count: rows.length, total: rows.length };
      }
      return rows;
    },
    fetchJsonWithHeaders: async (url) => {
      urls.push(url);
      const pageNum = Number(new URL(url).searchParams.get('pageNum'));
      const total = commentTotal === null ? commentItems.length : commentTotal;
      return {
        body: commentItems.slice(pageNum * PAGE_SIZE, (pageNum + 1) * PAGE_SIZE),
        headers: new Headers({ 'x-total-count': String(total) })
      };
    }
  };
}

module.exports = { BASE, stubSources };
