'use strict';

// One saved map state per staff user, row `map:state` in the caller's `sub` partition. Each save after
// the first needs the ETag last read, so two browsers cannot silently undo each other.

const userdata = require('../../repositories/userdata');
const { serverError } = require('../../helpers/response');
const audit = require('../../utils/audit');
const { ownerOf, isName, MAX_NAME } = require('./imports');

const ID = 'map:state';
const MAX_APPLIED = 50;
const MAX_FAVOURITES = 200;
const MAX_FOLDERS = 50;
const MAX_BYTES = 96 * 1024;
const FIELDS = ['applied', 'favourites', 'folders'];
// A hosted layer key, a catalogue object name or an import id.
const LAYER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const FOLDER_ID = /^[A-Za-z0-9-]{1,64}$/;
const EMPTY = Object.freeze({ applied: [], favourites: [], folders: [], updatedAt: null });

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value, keys) => isObject(value) && Object.keys(value).sort().join() === [...keys].sort().join();
const isLayer = value => typeof value === 'string' && LAYER.test(value);
const isOpacity = value => typeof value === 'number' && value >= 0 && value <= 1;
const duplicateOf = values => values.find((value, i) => values.indexOf(value) !== i);

/** The error a PUT body is refused with, or null. */
function stateError(body) {
  if (!hasKeys(body, FIELDS)) return 'The body must be exactly {applied, favourites, folders}.';
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BYTES) return `The state must be at most ${MAX_BYTES} bytes.`;
  const { applied, favourites, folders } = body;
  if (!Array.isArray(applied) || applied.length > MAX_APPLIED) return `applied must be a list of at most ${MAX_APPLIED} layers.`;
  if (!Array.isArray(favourites) || favourites.length > MAX_FAVOURITES) return `favourites must be a list of at most ${MAX_FAVOURITES} layers.`;
  if (!Array.isArray(folders) || folders.length > MAX_FOLDERS) return `folders must be a list of at most ${MAX_FOLDERS} folders.`;
  if (!applied.every(item => hasKeys(item, ['layer', 'opacity']) && isLayer(item.layer) && isOpacity(item.opacity))) {
    return 'Each applied entry must be exactly {layer, opacity}, opacity from 0 to 1.';
  }
  if (!folders.every(item => hasKeys(item, ['id', 'name']) && typeof item.id === 'string' && FOLDER_ID.test(item.id) && isName(item.name))) {
    return `Each folder must be exactly {id, name}, id of letters, digits or dashes, name 1 to ${MAX_NAME} characters.`;
  }
  const folderIds = folders.map(item => item.id);
  if (!favourites.every(item => hasKeys(item, ['layer', 'folder']) && isLayer(item.layer) && (item.folder === null || folderIds.includes(item.folder)))) {
    return 'Each favourite must be exactly {layer, folder}, folder null or the id of a listed folder.';
  }
  const repeated = duplicateOf(applied.map(item => item.layer)) || duplicateOf(favourites.map(item => item.layer)) || duplicateOf(folderIds);
  if (repeated) return `${repeated} is listed twice.`;
  return null;
}

/** The stored row as served, with its revision in the ETag header. */
function send(res, status, row) {
  if (row._etag) res.set('ETag', row._etag);
  return res.status(status).json({ applied: row.applied, favourites: row.favourites, folders: row.folders, updatedAt: row.updatedAt });
}

exports.getMapState = async (req, res) => {
  const owner = ownerOf(req, res);
  if (!owner) return undefined;
  try {
    const row = await userdata.getItem(owner, ID);
    return row ? send(res, 200, row) : res.status(200).json(EMPTY);
  } catch (err) {
    return serverError(res, err, '[map] state read failed');
  }
};

exports.putMapState = async (req, res) => {
  const owner = ownerOf(req, res);
  if (!owner) return undefined;
  const error = stateError(req.body);
  if (error) return res.status(400).json({ error });
  const { applied, favourites, folders } = req.body;
  const row = {
    id: ID, type: ID, applied, favourites, updatedAt: new Date().toISOString(),
    folders: folders.map(folder => ({ id: folder.id, name: folder.name.trim() }))
  };
  const ifMatch = req.headers && req.headers['if-match'];
  try {
    const saved = ifMatch ? await userdata.replace(owner, row, ifMatch) : await userdata.create(owner, row);
    audit.auditEvent(req, {
      action: 'map.state.update', targetType: 'mapState', targetId: ID,
      detail: { applied: applied.length, favourites: favourites.length, folders: folders.length }
    });
    return send(res, ifMatch ? 200 : 201, saved);
  } catch (err) {
    if (!ifMatch && err.code === 409) {
      return res.status(428).json({ error: 'A saved state exists: send If-Match with the ETag from GET /map/state.' });
    }
    // A 404 here means the revision the caller named is gone, which is a failed precondition too.
    if (ifMatch && (err.code === 412 || err.code === 404)) {
      return res.status(412).json({ error: 'The saved state changed since it was read: get it again.' });
    }
    return serverError(res, err, '[map] state save failed');
  }
};
