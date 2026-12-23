'use strict';

const cosmos = require('../../src/db/cosmos-nosql');

/** In-memory serviceInventory: rows keyed by partition and id, an etag per write, 409 and 412 as Cosmos answers. */
function fakeStore(t) {
  const rows = new Map();
  let revision = 0;
  const key = (id, kind) => `${kind}|${id}`;
  const fail = code => Object.assign(new Error(`cosmos ${code}`), { code });
  const put = item => {
    const row = { ...item, _etag: String(++revision) };
    rows.set(key(row.id, row.kind), row);
    return { ...row };
  };
  const failingKinds = new Set();
  t.mock.method(cosmos, 'create', async (container, item) => {
    if (failingKinds.delete(item.kind)) throw fail(503);
    if (rows.has(key(item.id, item.kind))) throw fail(409);
    return put(item);
  });
  const writesAfterRead = new Map();
  t.mock.method(cosmos, 'readItem', async (container, id, kind) => {
    const row = rows.get(key(id, kind));
    const write = writesAfterRead.get(id);
    writesAfterRead.delete(id);
    if (write) put({ ...row, ...write });
    return row ? { ...row } : null;
  });
  t.mock.method(cosmos, 'replace', async (container, id, kind, item, etag) => {
    const current = rows.get(key(id, kind));
    if (!current) throw fail(404);
    if (etag && current._etag !== etag) throw fail(412);
    return put(item);
  });
  t.mock.method(cosmos, 'remove', async (container, id, kind, { etag } = {}) => {
    const current = rows.get(key(id, kind));
    if (current && etag && current._etag !== etag) throw fail(412);
    return rows.delete(key(id, kind));
  });
  t.mock.method(cosmos, 'query', async (container, spec, { partitionKey }) => {
    const inPartition = [...rows.values()].filter(row => row.kind === partitionKey).map(row => ({ ...row }));
    if (partitionKey === 'url') return { items: inPartition.filter(row => row.isActive === true) };
    const ids = spec.parameters[0].value;
    return { items: inPartition.filter(row => ids.includes(row.id)) };
  });
  /** Another writer stores `change` on row `id` right after its next read, as a write between read and save. */
  const writeAfterRead = (id, change) => writesAfterRead.set(id, change);
  const failNextCreate = kind => failingKinds.add(kind);
  return { rows, writeAfterRead, failNextCreate };
}

module.exports = { fakeStore };
