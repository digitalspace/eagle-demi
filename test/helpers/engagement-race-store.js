'use strict';

// `mirrorStore` for cascade races: a query answers only the columns it selects, aliases included, and a test can
// run another writer just before a chosen Cosmos call.

const cosmos = require('../../src/db/cosmos-nosql');
const aiSearch = require('../../src/search/ai-search');
const syncOut = require('../../src/sync-out');
const { logger } = require('../../src/utils/logger');
const { runCascade } = require('../../src/domain/project-cascade');
const { mirrorStore } = require('./mirror-store');

const COLUMN = /^c\.([\w.]+)(?: AS (\w+))?$/;

/** `row` as a `SELECT c.a, c.b.c AS d` list answers it: a missing path is left out. */
function project(row, query) {
  const [, select] = /^SELECT (.+?) FROM c\b/s.exec(query);
  if (!select.startsWith('c.')) return row;
  return Object.fromEntries(select.split(',').map((column) => {
    const [, path, alias] = COLUMN.exec(column.trim());
    return [alias || path, path.split('.').reduce((value, key) => value?.[key], row)];
  }).filter(([, value]) => value !== undefined));
}

/**
 * `mirrorStore`'s result plus `row(container, id)`, `calls(call, container)`, a count, and
 * `before(call, container, writer)`: `writer` runs once, ahead of the next such call; several take one call each.
 */
function engagementRaceStore(t, rows) {
  const store = mirrorStore(t, rows);
  const waiting = [];
  const made = [];
  const intercept = (call, answer = result => result) => {
    const real = cosmos[call];
    t.mock.method(cosmos, call, async (container, ...args) => {
      made.push(`${call} ${container}`);
      const at = waiting.findIndex(w => w.call === call && w.container === container);
      // Taken off first: the writer makes calls of its own.
      if (at >= 0) await waiting.splice(at, 1)[0].writer();
      return answer(await real(container, ...args), ...args);
    });
  };
  for (const call of ['bulkVerified', 'readItem', 'create', 'replace', 'upsert', 'remove']) intercept(call);
  intercept('query', ({ items, ...page }, spec) => ({ ...page, items: items.map(row => project(row, spec.query)) }));
  return {
    ...store,
    row: (container, id) => store.rows(container).find(row => row.id === id),
    before: (call, container, writer) => { waiting.push({ call, container, writer }); },
    calls: (call, container) => made.filter(name => name === `${call} ${container}`).length
  };
}

const PUBLIC = Object.freeze(['staff', 'idir', 'public']);
const STAFF_ONLY = Object.freeze(['staff']);
const OWN_PUBLIC = Object.freeze(['public', 'staff', 'sysadmin']);

const withRead = (read, row) => ({ ...row, read: [...read], isPublished: read.includes('public') });

/** A project, a period and a comment in one line, each stored at `read`; the last two hold public as their own read. */
const projectRow = (read, over = {}) => withRead(read, { container: 'projects', id: '207', ...over });
const periodRow = (read, over = {}) => withRead(read, {
  container: 'commentPeriods', id: 'cp1', projectId: '207', sourceSystem: 'demi', sources: { demi: { read: OWN_PUBLIC } }, ...over
});
const commentRow = (read, over = {}) => withRead(read, {
  container: 'comments', id: 'c1', periodId: 'cp1', projectId: '207', sourceSystem: 'demi', eaoStatus: 'Published',
  sources: { demi: { read: OWN_PUBLIC } }, ...over
});

/**
 * `engagementRaceStore` with search, sync-out and the logger doubled. `queued` holds the rows sent to sync-out, `warned`
 * each warn call; `setProject(read)` is the other writer: it stores the project at `read` and runs its cascade.
 */
function writeRaceStore(t, rows) {
  const queued = [];
  const warned = [];
  t.mock.method(aiSearch, 'writeAcls', async () => 1);
  t.mock.method(syncOut, 'enqueueQuietly', async (row) => { queued.push(row); return []; });
  for (const level of ['info', 'error']) t.mock.method(logger, level, () => {});
  t.mock.method(logger, 'warn', (message, fields) => { warned.push([message, fields]); });
  const store = engagementRaceStore(t, rows);
  const setProject = async (read) => {
    const saved = await cosmos.upsert('projects', withRead(read, store.row('projects', '207')));
    const failure = await runCascade(saved);
    if (failure) throw new Error(failure);
  };
  return { ...store, queued, warned, setProject };
}

module.exports = {
  engagementRaceStore, writeRaceStore, projectRow, periodRow, commentRow, PUBLIC, STAFF_ONLY, OWN_PUBLIC
};
