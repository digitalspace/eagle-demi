'use strict';

/**
 * The copies a move to another parent leaves across partitions, for the Eagle mirror's write side only:
 * no ACL predicate, so nothing read here may reach a response. The decision lives in `domain/eagle-push`.
 */

const cosmos = require('../db/cosmos-nosql');

/** The stored field naming the partition a moved row left: `projectId` -> `movedFromProjectId`. */
function markField(partitionField) {
  return `movedFrom${partitionField[0].toUpperCase()}${partitionField.slice(1)}`;
}

/** Of two copies, the one whose mark names the other's partition; null for any other set. */
function markedCopy(items, partitionField) {
  if (items.length !== 2 || !partitionField) return null;
  const field = markField(partitionField);
  return items.find((row, i) => row[field] != null &&
    String(row[field]) === String(items[1 - i][partitionField])) || null;
}

/** Every row stored under `id`, in any partition. Bounded by how many partitions hold the id. */
async function copiesById(container, id) {
  const { items } = await cosmos.query(container,
    { query: 'SELECT * FROM c WHERE c.id = @id', parameters: [{ name: '@id', value: String(id) }] });
  return items;
}

function readCopyIn(container, id, partitionKey) {
  return cosmos.readItem(container, String(id), String(partitionKey));
}

/** Lands only on the revision in `row._etag`: a copy written since answers 412. */
function removeCopy(container, partitionField, row) {
  return cosmos.remove(container, String(row.id), String(row[partitionField]), { etag: row._etag });
}

/** Sets the mark to null at `row._etag` and returns the row as stored now. */
async function clearMark(container, partitionField, row) {
  const field = markField(partitionField);
  const patched = await cosmos.patch(container, String(row.id), String(row[partitionField]),
    [{ op: 'set', path: `/${field}`, value: null }], undefined, row._etag);
  return { ...row, [field]: null, _etag: patched ? patched._etag : row._etag };
}

module.exports = { markField, markedCopy, copiesById, readCopyIn, removeCopy, clearMark };
