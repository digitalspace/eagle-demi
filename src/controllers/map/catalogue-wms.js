'use strict';

const { BcgwError } = require('../../map/bcgw');
const { tile } = require('../../map/bcgw-wms');
const { serverError } = require('../../helpers/response');

const NO_STORE = 'private, no-store';
// No SLD_BODY, SLD or STYLES: the server builds the only style a tile may carry.
const ALLOWED = ['bbox', 'featureId', 'color'];

function fail(res, err) {
  res.set('cache-control', NO_STORE);
  if (!(err instanceof BcgwError)) return serverError(res, err, 'catalogue tile failed');
  if (err.reason === 'invalid') return res.status(400).json({ error: err.message });
  if (err.reason === 'unknown') return res.status(404).json({ error: 'No such catalogue layer.' });
  // bcgw-wms has logged the detail.
  return res.status(err.reason === 'timeout' ? 504 : 502).json({ error: 'The BC Geographic Warehouse did not answer.' });
}

/** GET /map/catalogue/:objectName/wms?bbox[&featureId&color] */
exports.wmsTile = async (req, res) => {
  const unknown = Object.keys(req.query || {}).find(name => !ALLOWED.includes(name));
  if (unknown) return res.set('cache-control', NO_STORE).status(400).json({ error: `unknown parameter: ${unknown}` });
  const { bbox, featureId, color } = req.query;
  try {
    const png = await tile(req.params.objectName, { bbox, featureId, color });
    res.set('content-type', 'image/png');
    res.set('cache-control', 'private, max-age=86400');
    return res.send(png);
  } catch (err) {
    return fail(res, err);
  }
};
