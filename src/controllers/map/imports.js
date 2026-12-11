'use strict';

// GET and POST /map/imports, PUT and DELETE /map/imports/:id. Staff users only, each seeing only their
// own imports: the owner is the token `sub`, which is also the partition every read goes to.

const imports = require('../../map/imports');
const settings = require('../../map/settings');
const { resolveAccess } = require('../../helpers/access-sql');
const { serverError } = require('../../helpers/response');
const { holdsStaffTiles } = require('./layers');
const audit = require('../../utils/audit');
const { logger } = require('../../utils/logger');

// Ends the blob name, so no path separator; the extension picks the import job's reader.
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.(geojson|json|kml|gpkg|zip)$/i;
const MAX_NAME = 120;
const CREATE_FIELDS = new Set(['fileName', 'size', 'name']);
const NO_STORE = 'private, no-store';
const NOT_FOUND = { error: 'Import not found.' };

const isName = value => typeof value === 'string' && value.trim() !== '' && value.length <= MAX_NAME;

/** The owner, or null after answering: a project-scoped key, a non-staff caller or a token with no `sub`. */
function ownerOf(req, res) {
  res.set('Cache-Control', NO_STORE);
  const unknown = Object.keys(req.query || {})[0];
  if (unknown) return void res.status(400).json({ error: `unknown parameter: ${unknown}` });
  if (!holdsStaffTiles(resolveAccess(req))) return void res.status(403).json({ error: 'Forbidden. Staff only.' });
  const sub = req.user && req.user.sub;
  if (typeof sub !== 'string' || sub === '') return void res.status(403).json({ error: 'Forbidden. Map data belongs to a signed-in user.' });
  return sub;
}

exports.ownerOf = ownerOf;
exports.isName = isName;
exports.MAX_NAME = MAX_NAME;

/** The `:id` param when it is an import id; any other value cannot name an import. */
const importIdOf = req => {
  const id = String((req.params && req.params.id) || '');
  return settings.IMPORT_ID.test(id) ? id : null;
};

function createError(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'The body must be a JSON object.';
  const unknown = Object.keys(body).find(key => !CREATE_FIELDS.has(key));
  if (unknown) return `unknown field: ${unknown}`;
  if (typeof body.fileName !== 'string' || !FILE_NAME.test(body.fileName)) {
    return 'fileName must end .geojson, .json, .kml, .gpkg or .zip and use only letters, digits, dot, dash or underscore.';
  }
  if (!Number.isInteger(body.size) || body.size < 1 || body.size > imports.MAX_BYTES) {
    return `size must be a whole number of bytes from 1 to ${imports.MAX_BYTES}.`;
  }
  if (body.name !== undefined && !isName(body.name)) return `name must be 1 to ${MAX_NAME} characters.`;
  return null;
}

exports.listImports = async (req, res) => {
  const owner = ownerOf(req, res);
  if (!owner) return undefined;
  try {
    return res.status(200).json({ imports: await imports.listImports(owner) });
  } catch (err) {
    return serverError(res, err, '[map] import list failed');
  }
};

exports.createImport = async (req, res) => {
  const owner = ownerOf(req, res);
  if (!owner) return undefined;
  const error = createError(req.body);
  if (error) return res.status(400).json({ error });
  if (!settings.map.storageAccount || !settings.map.importQueue) return res.status(503).json({ error: 'Map imports are not configured.' });
  try {
    const { fileName, size, name } = req.body;
    const created = await imports.createImport(owner, { fileName, size, name: name && name.trim() });
    if (created.status) return res.status(created.status).json({ error: created.error });
    audit.auditEvent(req, { action: 'map.import.create', targetType: 'mapImport', targetId: created.id, detail: { fileName, size } });
    logger.info('[map] import link issued', { importId: created.id, expiresAt: created.expiresAt });
    return res.status(201).json(created);
  } catch (err) {
    return serverError(res, err, '[map] import link failed');
  }
};

exports.updateImport = async (req, res) => {
  const owner = ownerOf(req, res);
  if (!owner) return undefined;
  const body = req.body;
  const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : null;
  if (!keys || keys.join() !== 'name' || !isName(body.name)) {
    return res.status(400).json({ error: `The body must be exactly {name}, 1 to ${MAX_NAME} characters.` });
  }
  const importId = importIdOf(req);
  if (!importId) return res.status(404).json(NOT_FOUND);
  try {
    const updated = await imports.renameImport(owner, importId, body.name.trim());
    if (!updated) return res.status(404).json(NOT_FOUND);
    audit.auditEvent(req, { action: 'map.import.update', targetType: 'mapImport', targetId: importId, detail: { name: updated.name } });
    return res.status(200).json(updated);
  } catch (err) {
    return serverError(res, err, '[map] import rename failed');
  }
};

exports.deleteImport = async (req, res) => {
  const owner = ownerOf(req, res);
  if (!owner) return undefined;
  const importId = importIdOf(req);
  if (!importId) return res.status(404).json(NOT_FOUND);
  if (!settings.map.storageAccount) return res.status(503).json({ error: 'Map imports are not configured.' });
  try {
    if (!await imports.deleteImport(owner, importId)) return res.status(404).json(NOT_FOUND);
    audit.auditEvent(req, { action: 'map.import.delete', targetType: 'mapImport', targetId: importId });
    logger.info('[map] import deleted', { importId });
    return res.status(204).send('');
  } catch (err) {
    return serverError(res, err, '[map] import delete failed');
  }
};
