'use strict';

// One document, its chunks and its project behind the real repositories: queries run their WHERE clause,
// and a patch whose etag or condition does not hold is refused, as Cosmos does.

const cosmos = require('../../src/db/cosmos-nosql');
const chunks = require('../../src/repositories/chunks');
const { evaluate } = require('./updates-store');

const refused = () => Object.assign(new Error('precondition failed'), { code: 412 });
const holds = (row, condition) => !condition || evaluate(condition.replace('FROM c WHERE ', ''), row, {});

function patched(row, operations) {
  const next = { ...row };
  for (const { op, path, value } of operations) {
    const field = path.slice(1);
    next[field] = op === 'incr' ? (next[field] || 0) + value : value;
  }
  return next;
}

/** The rows a query answers, whole, or their ids for `SELECT VALUE c.id`. */
function answer(rows, { query, parameters }) {
  const [, where] = /\bWHERE (.+?)(?: ORDER BY .+)?$/s.exec(query) || [];
  const params = Object.fromEntries(parameters.map(p => [p.name, p.value]));
  return rows.filter(row => !where || evaluate(where, row, params))
    .map(row => (query.includes('VALUE c.id') ? row.id : structuredClone(row)));
}

/** A chunk that holds what `row` says, unless `overrides` says otherwise. */
const chunkOf = (row, overrides) => ({ id: 'c0', documentId: row.id, ...chunks.walkFieldsOf(row), ...overrides });

/**
 * @param {{project?: object, beforePatch?: (n: number, store: object) => Promise<void>}} [options]
 *   `beforePatch` runs before the nth patch of the document is judged, where another write can land
 * @returns {{document: object, chunks: object[], project: object, patches: number, reads: string[], write: (fields: object) => void}}
 */
function documentChunksStore(t, document, chunkRows, { project = null, beforePatch = async () => {} } = {}) {
  let revision = 0;
  const store = { document: null, chunks: chunkRows, project, patches: 0, reads: [] };
  store.write = (fields) => { store.document = { ...store.document, ...fields, _etag: `"${++revision}"` }; };
  if (document) store.write(document);
  const rowsOf = container => ({ documents: [store.document], projects: [store.project], chunks: store.chunks }[container] || [])
    .filter(Boolean);
  const patchDocument = (operations, etag, condition) => {
    if ((etag && etag !== store.document._etag) || !holds(store.document, condition)) throw refused();
    store.write(patched(store.document, operations));
  };

  t.mock.method(cosmos, 'readItem', async (container) => {
    store.reads.push(container);
    return structuredClone(rowsOf(container)[0] ?? null);
  });
  t.mock.method(cosmos, 'query', async (container, spec) => ({ items: answer(rowsOf(container), spec) }));
  t.mock.method(cosmos, 'queryFirst', async (container, spec) => answer(rowsOf(container), spec)[0] ?? null);
  t.mock.method(cosmos, 'patch', async (_container, _id, _pk, operations, condition, etag) => {
    await beforePatch(++store.patches, store);
    patchDocument(operations, etag, condition);
    return structuredClone(store.document);
  });
  t.mock.method(cosmos, 'upsert', async (_container, { _etag, ...item }, { etag }) => {
    if (etag !== store.document._etag) throw refused();
    store.write(item);
    return structuredClone(store.document);
  });
  t.mock.method(cosmos, 'bulkVerified', async (container, operations) => {
    const skippedIds = [];
    for (const { id, ifMatch, resourceBody } of operations) {
      if (container === 'documents') {
        patchDocument(resourceBody.operations, ifMatch);
      } else {
        const at = store.chunks.findIndex(chunk => chunk.id === id);
        if (holds(store.chunks[at], resourceBody.condition)) store.chunks[at] = patched(store.chunks[at], resourceBody.operations);
        else skippedIds.push(id);
      }
    }
    return { succeeded: operations.length - skippedIds.length, failed: 0, failedIds: [], skippedIds, statusCounts: {}, requestCharge: 0 };
  });
  return store;
}

module.exports = { documentChunksStore, chunkOf };
