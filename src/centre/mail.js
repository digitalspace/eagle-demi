'use strict';

const config = require('../config');
const { centre } = require('./settings');
const { render } = require('./mail-templates');
const { clientCredentialsToken } = require('../services/keycloak-client-token');
const { logger } = require('../utils/logger');

const TIMEOUT_MS = 10000;

const OUTCOME = Object.freeze({ SENT: 'sent', OFF: 'off', FAILED: 'failed' });

function outcome(result, templateId, status, ...meta) {
  const level = result === OUTCOME.FAILED ? 'warn' : 'info';
  logger[level](`[demi-api] centre mail ${result} template=${templateId} status=${status}`, ...meta);
  return result;
}

/**
 * Mails one address through eagle-notify `POST /api/messages`, as the centre read client. Never
 * throws: only a 202 is `sent`. `status=0` in the log line means no answer from eagle-notify.
 *
 * @returns {Promise<'sent'|'off'|'failed'>}
 */
async function sendMail(templateId, to, data, { fetch: get = globalThis.fetch } = {}) {
  if (!centre.mail) return outcome(OUTCOME.OFF, templateId, 0);

  try {
    if (typeof to !== 'string' || !to.trim()) throw new Error('one recipient address is required');
    if (!config.notifyApiBase) throw new Error('NOTIFY_API_BASE is not set');
    if (!centre.kcReadClientId) throw new Error('the centre read client is not configured');

    const { subject, body } = render(templateId, data);
    const { accessToken } = await clientCredentialsToken({
      issuer: config.keycloakIssuer,
      clientId: centre.kcReadClientId,
      clientSecret: centre.kcReadClientSecret,
      timeoutMs: TIMEOUT_MS,
      fetch: get
    });
    const res = await get(`${config.notifyApiBase.replace(/\/+$/, '')}/api/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ to: [to.trim()], bodyType: 'html', subject, body, template_id: templateId, args: {} }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    return outcome(res.status === 202 ? OUTCOME.SENT : OUTCOME.FAILED, templateId, res.status);
  } catch (err) {
    return outcome(OUTCOME.FAILED, templateId, 0, { error: err.message, stack: err.stack });
  }
}

module.exports = { OUTCOME, sendMail };
