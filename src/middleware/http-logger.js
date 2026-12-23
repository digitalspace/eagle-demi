'use strict';

const { logger } = require('../utils/logger');
const { callerIp } = require('../utils/caller-ip');
const config = require('../config');

/** Fixed text so one KQL `has` filter finds every line; the variable parts go in path and reason. */
const EDGE_GATE_MESSAGE = '[demi-api] edge gate: request did not come through Front Door';

/**
 * The part of a URL that may be logged: the path, with a bulk-download job id masked out.
 *
 * The query string never is: search terms are caller-typed text about people, and demi-logs-<env> has
 * a wider read grant and no masking — the same reason src/utils/audit.js strips names out of a
 * dropped audit row. A job id is a bearer capability, so it is masked wherever it appears. The
 * Functions host's own request telemetry is not covered here.
 */
function maskIds(url) {
  return String(url).split('?')[0].replace(/\/bulk-downloads\/[^/]+/, '/bulk-downloads/<id>');
}

// Called by the dispatcher once the response is complete;
// there is no ServerResponse under the Functions host.
function logRequest(req, res, durationMs) {
  const timeMs = Number(durationMs).toFixed(2);
  const { method } = req;
  const originalUrl = maskIds(req.originalUrl);
  // Same resolver the audit trail keys on, so the two can never disagree about who a caller is.
  const ip = callerIp(req);
  const { statusCode } = res;
  // A HEAD's Content-Length is the size of the file it describes; nothing was sent.
  const contentLength = method === 'HEAD' ? 0 : (res.get('Content-Length') || 0);

  // keyId is the public half of a registry key;
  // anonymous logs as 'anonymous' so an absent user is visible.
  const principal = (req.user && req.user.preferred_username) || 'anonymous';
  const credential = req.user && req.user.keyId
    ? ` key=${req.user.keyId}`
    : (req.user && req.user.azp ? ` client=${req.user.azp}` : '');

  // winston treats % printf tokens as splat markers and drops the meta object, so escape %.
  const message = (`${method} ${originalUrl} ${statusCode} - ${contentLength} B - ${timeMs}ms ` +
    `(IP: ${ip}, as: ${principal}${credential})`).replace(/%/g, '%25');

  // OTel winston instrumentation copies these into AppTraces.Properties as KQL columns.
  const meta = {
    evt: 'request',
    method,
    path: originalUrl,
    status: statusCode,
    durationMs: Number(timeMs),
    bytes: Number(contentLength),
    ip,
    principal
  };
  if (req.user && req.user.keyId) meta.keyId = req.user.keyId;
  if (req.user && req.user.azp) meta.client = req.user.azp;
  if (req.edgeGate) meta.edgeGate = req.edgeGate;
  // A caller the guards verified is already named here; enforce mode already refused (403, or 503 when
  // the key registry was down) and needs no warn.
  if (req.edgeGate && config.edgeGate === 'log' && !req.user) {
    logger.warn(EDGE_GATE_MESSAGE, { evt: 'edge-gate', path: meta.path, reason: req.edgeGate });
  }

  // `evt` is set on every branch, so failed requests land in the same panel as successful ones.
  // A usage report that silently dropped failures would overstate how well the API is working.
  if (statusCode >= 500) {
    logger.error(message, meta);
  } else if (statusCode >= 400) {
    logger.warn(message, meta);
  } else {
    logger.info(message, meta);
  }
}

module.exports = { logRequest, maskIds };
