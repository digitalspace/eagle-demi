'use strict';

// Sync-out consumer: organizations created in DEMI, written into Eagle through eagle-api. A row with an
// `eagleId` is PUT; one Eagle lacks is POSTed under a minted id once SYNC_OUT_EAGLE_NATIVE_ENABLED is on.

const settings = require('../config').syncOut;
const lists = require('../repositories/lists');
const { SCHEMA } = require('../domain/organization-fields');
const { logger } = require('../utils/logger');
const { isScanCleared } = require('../repositories/documents');
const {
  requireSettings, call, failure, claimHeld, createMinted, refuseStray, setPublished, syncLevel, isPublic, mirrorRowUnder
} = require('./eagle');

const NAME = 'eagle';
const KIND = 'organization';
const NATIVE = 'demi';

const pathOf = eagleId => `/organization/${encodeURIComponent(eagleId)}`;

/**
 * The Eagle id of the organization a row names by DEMI id or, after an echo, by Eagle id; `noOrg` when no row
 * matches. Throws without either: eagle-api's PUT writes the body as sent, so a null would clear the link in Eagle.
 */
async function organizationEagleId(id, what, logFields, noOrg = null) {
  const org = id ? await lists.readForWrite(id, lists.KINDS.ORGANIZATION)
    || await lists.readForWriteByEagleId(id, lists.KINDS.ORGANIZATION) : null;
  if (org && org.eagleId) return String(org.eagleId);
  if (!org && noOrg) return noOrg;
  logger.error(`[sync-out eagle] ${what} has no eagleId, nothing sent`, { ...logFields, organizationId: id ?? null });
  throw new Error(`${what} has no eagleId`);
}

/** eagle-api's organization body: the fields its POST copies. `parentCompany` names the parent's Eagle id. */
async function bodyFor(row, logFields) {
  const body = {};
  for (const field of Object.keys(SCHEMA)) {
    if (row[field] !== undefined) body[field] = row[field];
  }
  if (row.parentCompany) {
    body.parentCompany = await organizationEagleId(row.parentCompany,
      `parent ${row.parentCompany} of organization ${row.id}`, logFields);
  }
  return body;
}

/** PUT the row's fields: the saved organization, false when Eagle has none under the id. */
async function put(s, eagleId, body, logFields) {
  const path = pathOf(eagleId);
  const res = await call(s, 'PUT', path, body, logFields);
  if (res.status === 404) return false;
  if (!res.ok) throw failure('PUT', path, res);
  if (res.body === null) {
    // eagle-api's findOneAndUpdate answers an unknown id with 200 and no document.
    logger.warn(`[sync-out eagle] PUT ${path} answered 200 with no organization, read as missing`,
      { ...logFields, eagleId });
    return false;
  }
  return res.body;
}

/** Organizations created in DEMI; one with no Eagle id only once SYNC_OUT_EAGLE_NATIVE_ENABLED is on. */
const owned = row => Boolean(row && row.sourceSystem === NATIVE && row.isDeleted !== true && isScanCleared(row));
const wants = row => owned(row) && Boolean(row.eagleId || settings.eagle.nativeEnabled);

/** Write the row to its Eagle organization, creating it when Eagle has none. `update` is the engine's guarded write. */
async function send(row, { update }) {
  if (!owned(row)) return { status: 'skipped' };
  const s = requireSettings({ milestone: false });
  refuseStray(row);
  // Held, not skipped: a skip records the version as sent, so the row would never go once the switch is on.
  if (!row.eagleId && !settings.eagle.nativeEnabled) return { status: 'held' };
  const logFields = { rowId: row.id, eagleId: row.eagleId || null, kind: KIND };
  const body = await bodyFor(row, logFields);
  const published = isPublic(row.read);
  const toRowLevel = (eagleId, fields, saved) => syncLevel(s, pathOf(eagleId), saved, published, fields);

  const updated = row.eagleId && await put(s, String(row.eagleId), body, logFields);
  if (updated) {
    await toRowLevel(row.eagleId, logFields, updated);
    return { status: 'sent', eagleId: String(row.eagleId) };
  }
  if (!settings.eagle.nativeEnabled) return { status: 'held' };

  return createMinted(s, row, body, update, logFields, {
    kind: KIND,
    path: '/organization',
    noun: 'organization',
    put: (eagleId, fields) => put(s, eagleId, body, fields),
    unknownId: () => ({ line: 'Eagle stored the organization under an unknown id; find it by name', fields: { name: body.name } }),
    // The mirror reads by id first, so a row already stored under the id would take every echo for good.
    heldByMirror: mirroredAsEagleRow,
    twinOf: mirroredAsEagleRow,
    afterCreate: toRowLevel,
    // eagle-api's POST publishes every new organization, the stray one included.
    ...(published ? {} : { onStray: (eagleId, fields) => setPublished(s, pathOf(eagleId), false, fields) })
  });
}

const mirroredAsEagleRow = mirrorRowUnder(eagleId => lists.readForWrite(eagleId, lists.KINDS.ORGANIZATION));

module.exports = {
  name: NAME,
  enabled: () => settings.eagle.enabled && settings.eagle.organizationEnabled,
  enableSettings: Object.freeze(['SYNC_OUT_EAGLE_ENABLED', 'SYNC_OUT_EAGLE_ORGANIZATION_ENABLED']),
  wants,
  inFlight: entry => Boolean(claimHeld(entry, Date.now())),
  send,
  bodyFor,
  organizationEagleId
};
