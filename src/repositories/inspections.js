'use strict';

/**
 * Eagle `Inspection`, `InspectionElement` and `InspectionItem` rows by `kind`, partitioned by `/inspection`, so
 * an inspection and its children share a partition. `projectId` is the scope axis; null hides it from scoped callers.
 */

const cosmos = require('../db/cosmos-nosql');
const { constrainToProject, DELETED_CEILING } = require('./documents');
const { canRead, levelOfRead, sameAccess, systemAccess } = require('../helpers/access-sql');
const { cascadeAcl } = require('../helpers/acl-cascade');
const { logger } = require('../utils/logger');
const {
  eq, selectWhere, selectFor, pageOptions, upsertItem, readForWriteIn, fetchAll
} = require('./_sql');

const CONTAINER = 'inspections';
const PARTITION_FIELD = 'inspection';
const SCOPE_FIELD = 'projectId';
const ACL_SELECT = 'c.id, c.read, c.isDeleted, c.sources.eagle.read AS eagleRead';

const KINDS = Object.freeze({
  INSPECTION: 'Inspection',
  ELEMENT: 'InspectionElement',
  ITEM: 'InspectionItem'
});

/** vis catalog entity per kind. */
const ENTITY = Object.freeze({
  [KINDS.INSPECTION]: 'inspections',
  [KINDS.ELEMENT]: 'inspectionElements',
  [KINDS.ITEM]: 'inspectionItems'
});

/** The parent kind and the array on it that lists a child's id. */
const PARENT = Object.freeze({
  [KINDS.ELEMENT]: { kind: KINDS.INSPECTION, field: 'elements' },
  [KINDS.ITEM]: { kind: KINDS.ELEMENT, field: 'items' }
});

/** Point read with the inspection; without it, the predicate runs in a cross-partition query. */
async function getById(access, kind, id, inspectionId) {
  if (inspectionId) {
    const item = await cosmos.readItem(CONTAINER, String(id), String(inspectionId));
    return item && item.kind === kind && canRead(item, access, SCOPE_FIELD) ? item : null;
  }
  const spec = selectWhere({
    access,
    partitionField: SCOPE_FIELD,
    criteria: [eq('kind', kind, '@kind'), eq('id', String(id), '@id')]
  });
  return cosmos.queryFirst(CONTAINER, spec, {});
}

/** The stored row, unfiltered: a mirror write asks whether it exists, not who may read it. */
async function readForWrite(id, inspectionId) {
  return readForWriteIn(CONTAINER, id, inspectionId, PARTITION_FIELD);
}

/**
 * The stored parent whose `elements[]` or `items[]` lists this child, unfiltered — Eagle links
 * downward only. Two claimants: the narrower one, so a child is never stored wider than either.
 */
async function findParent(childKind, childId) {
  const parent = PARENT[childKind];
  const { items } = await cosmos.query(CONTAINER, {
    query: `SELECT * FROM c WHERE c.kind = @kind AND ARRAY_CONTAINS(c.${parent.field}, @child)`,
    parameters: [{ name: '@kind', value: parent.kind }, { name: '@child', value: String(childId) }]
  });
  if (items.length === 0) return null;
  return items.reduce((a, b) => (levelOfRead(b.read) < levelOfRead(a.read) ? b : a));
}

function criteriaFor(kind, { projectId, inspectionId, elementId }) {
  const criteria = [eq('kind', kind, '@kind')];
  if (projectId) criteria.push(eq(SCOPE_FIELD, String(projectId), '@projectId'));
  if (inspectionId) criteria.push(eq(PARTITION_FIELD, String(inspectionId), '@inspection'));
  if (elementId) criteria.push(eq('element', String(elementId), '@element'));
  return criteria;
}

function visibleSpec(access, kind, filters) {
  return selectWhere({
    access,
    partitionField: SCOPE_FIELD,
    criteria: criteriaFor(kind, filters),
    select: selectFor(ENTITY[kind], access, SCOPE_FIELD),
    orderBy: 'c.id ASC'
  });
}

const partitionOf = (inspectionId) => (inspectionId ? String(inspectionId) : undefined);

/** One page of one kind this caller may read, single-partition when `inspectionId` is given. */
async function listVisible(access, kind, { projectId, inspectionId, elementId, pageSize, continuationToken } = {}) {
  return cosmos.query(CONTAINER, visibleSpec(access, kind, { projectId, inspectionId, elementId }), pageOptions({
    pageSize, continuationToken, partitionKey: partitionOf(inspectionId)
  }));
}

/** Whole-item write. A child moved to another inspection changes partition — see `upsertItem`. */
async function upsert(item, existing) {
  return upsertItem(CONTAINER, PARTITION_FIELD, item, existing);
}

/** Removes the row a child moved to another inspection left in its old partition. */
async function deleteById(id, inspectionId) {
  return cosmos.remove(CONTAINER, String(id), String(inspectionId));
}

/** The ACL inputs a cascade derives from. systemAccess skips a sealed row, as the comment cascade does. */
function aclSpec(criteria) {
  return selectWhere({ access: systemAccess(), partitionField: SCOPE_FIELD, criteria, select: `c._etag, ${ACL_SELECT}` });
}

/** The ACL inputs of one kind in one inspection, optionally under one element or while in one project. */
async function aclRows(inspectionId, kind, { elementId, projectId } = {}) {
  const spec = aclSpec(criteriaFor(kind, { inspectionId, elementId, projectId }));
  const { items } = await cosmos.query(CONTAINER, spec, { partitionKey: String(inspectionId) });
  return items;
}

function sum(a, b) {
  return { succeeded: a.succeeded + b.succeeded, failed: a.failed + b.failed };
}

/**
 * Re-derive one level of children from their parent's ACL. No etag shows a parent that closed since `read` was worked
 * out, so it is read after the patch, as `comments.setAclForPeriod` does. That only narrows; a parent gone allows staff.
 */
async function cascadeUnderParent(inspectionId, parentId, readRows, read) {
  const cascadeUnder = parentRead => cascadeAcl(CONTAINER, inspectionId, readRows, parentRead);
  const first = await cascadeUnder(read);
  if (first.rows.length === 0) return first;
  try {
    const parent = await cosmos.readItem(CONTAINER, String(parentId), String(inspectionId));
    const cap = parent && parent.read && parent.read.length ? parent.read : DELETED_CEILING;
    // The unchanged read is kept as given: capping a sealed read by itself can change its tokens.
    const narrowed = sameAccess(cap, read) ? read : constrainToProject(read, cap);
    if (sameAccess(narrowed, read)) return first;
    logger.warn('[inspections] parent is narrower than the read its children got, narrowing them', { inspectionId, parentId });
    // One more only: whoever closes the parent after this read runs its own cascade.
    return await cascadeUnder(narrowed);
  } catch (err) {
    logger.error('[inspections] parent not checked after its cascade', { inspectionId, parentId, error: err.message, stack: err.stack });
    return { ...first, succeeded: 0, failed: first.rows.length };
  }
}

/** Re-derive the items of one element from the element's ACL. */
async function setAclForElement(inspectionId, elementId, read) {
  const { succeeded, failed } = await cascadeUnderParent(inspectionId, elementId,
    () => aclRows(inspectionId, KINDS.ITEM, { elementId }), read);
  return { succeeded, failed };
}

/** Re-derive every element from the inspection's ACL, then every item from its element's new one. */
async function setAclForInspection(inspectionId, read) {
  const elements = await cascadeUnderParent(inspectionId, inspectionId, () => aclRows(inspectionId, KINDS.ELEMENT), read);
  let total = { succeeded: elements.succeeded, failed: elements.failed };
  for (const element of elements.rows) {
    total = sum(total, await setAclForElement(inspectionId, element.id, element.read));
  }
  return total;
}

/**
 * Re-derive every inspection of one project from the project's ACL, then the chain under each.
 * Cross-partition: one partition per inspection, and a project holds few.
 */
async function setAclForProject(projectId, read) {
  const { items } = await cosmos.query(CONTAINER, aclSpec(criteriaFor(KINDS.INSPECTION, { projectId })));
  let total = { succeeded: 0, failed: 0 };
  for (const { id } of items) {
    const own = await cascadeAcl(CONTAINER, id, () => aclRows(id, KINDS.INSPECTION, { projectId }), read);
    total = sum(total, own);
    // No row when the inspection has gone or left the project since the list was read.
    for (const inspection of own.rows) total = sum(total, await setAclForInspection(id, inspection.read));
  }
  return total;
}

/** Every row of all three kinds with its ACL inputs and parent links — for the reconcile only. */
async function listAclRows(access) {
  return fetchAll(CONTAINER, selectWhere({
    access,
    partitionField: SCOPE_FIELD,
    select: `${ACL_SELECT}, c.kind, c.projectId, c.inspection, c.element, c.isPublished, c.sealedAt`
  }));
}

module.exports = {
  listAclRows,
  CONTAINER,
  PARTITION_FIELD,
  SCOPE_FIELD,
  KINDS,
  ENTITY,
  getById,
  readForWrite,
  findParent,
  listVisible,
  upsert,
  deleteById,
  setAclForElement,
  setAclForInspection,
  setAclForProject
};
