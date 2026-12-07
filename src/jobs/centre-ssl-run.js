'use strict';

// The daily certificate run: check every certificate an active URL uses, then mail the notices due.

const crypto = require('node:crypto');
const inventory = require('../repositories/service-inventory');
const { readCertificate } = require('../centre/tls-check');
const { sendMail, OUTCOME } = require('../centre/mail');
const { centre } = require('../centre/settings');
const { TEMPLATE_ID, dueNotices, digest, noticeId, recipientHash } = require('../centre/ssl-notices');
const { logger } = require('../utils/logger');
const { mapLimit } = require('../utils/worker-pool');

const CONCURRENCY = 8;
// Far longer than a run (a few hundred hosts, 8 at a time, two 10 s handshakes at most each), far shorter than a day.
const LEASE_MS = 30 * 60 * 1000;

/** Check and store each certificate. A failed handshake is a result; a failed save is counted and logged. */
async function checkAll(certs, readCert, now) {
  let failed = 0;
  const checked = await mapLimit(certs, CONCURRENCY, async (cert) => {
    try {
      const saved = await inventory.checkCertificate(cert, readCert, now());
      if (saved.checkError) failed++;
      return saved;
    } catch (err) {
      failed++;
      logger.warn(`[demi-api] centre ssl check not saved cert=${cert.id}`, { error: err.message, stack: err.stack });
      return cert;
    }
  });
  return { checked, failed };
}

/** Mail `recipient` the due notices not yet sent to them; log each only after notify accepted the mail. */
async function notify(recipient, due, urls, send, at) {
  const pending = [];
  for (const notice of due) {
    const id = noticeId(notice.certificate.id, notice.notice, notice.occurrence, recipient);
    if (!(await inventory.noticeSent(id))) pending.push({ ...notice, id });
  }
  if (!pending.length) return null;
  const result = await send(TEMPLATE_ID, recipient, digest(pending, urls, at));
  if (result !== OUTCOME.SENT) return result;
  const hash = recipientHash(recipient);
  for (const { id, certificate, notice, occurrence } of pending) {
    try {
      await inventory.recordNotice({ id, certificateId: certificate.id, notice, occurrence, recipientHash: hash, messageId: null, sentAt: at.toISOString() });
    } catch (err) {
      logger.error(`[demi-api] centre ssl notice not logged, resent next run recipient=${hash} cert=${certificate.id} notice=${notice}`,
        { error: err.message, stack: err.stack });
    }
  }
  return result;
}

async function checkAndNotify(deps, summary) {
  const certs = await inventory.listCertificatesInUse();
  const { checked, failed } = await checkAll(certs, deps.readCert, deps.now);
  summary.checked = checked.length;
  summary.failed = failed;

  const at = deps.now();
  const due = checked.flatMap(cert => dueNotices(cert, at));
  summary.due = due.length;
  const recipients = centre.sslRecipients;
  if (!due.length || !recipients.length) return;
  const urls = await inventory.listActiveUrls();
  for (const recipient of recipients) {
    const result = await notify(recipient, due, urls, deps.send, at);
    if (result === OUTCOME.SENT) summary.sent++;
    if (result === OUTCOME.FAILED) summary.mailFailed++;
  }
}

/**
 * One run under the `ssl-run` lease; a run that finds the lease held does nothing. `deps` lets tests
 * pass a certificate reader, a mail sender and a clock.
 */
async function run(_opts = {}, deps = {}) {
  const ctx = {
    readCert: deps.readCert || readCertificate,
    send: deps.send || sendMail,
    now: deps.now || (() => new Date())
  };
  const holder = crypto.randomUUID();
  const summary = { checked: 0, failed: 0, due: 0, sent: 0, mailFailed: 0, lease: 'skipped' };
  const line = () => `[demi-api] centre ssl run checked=${summary.checked} failed=${summary.failed} due=${summary.due} ` +
    `sent=${summary.sent} mailFailed=${summary.mailFailed} lease=${summary.lease}`;

  if (!(await inventory.takeLease(holder, LEASE_MS, ctx.now()))) {
    logger.info(line());
    return summary;
  }
  summary.lease = 'taken';
  try {
    await checkAndNotify(ctx, summary);
  } finally {
    logger.info(line());
    await inventory.releaseLease(holder).catch(err =>
      logger.warn(`[demi-api] centre ssl lease release failed holder=${holder}`, { error: err.message, stack: err.stack }));
  }
  return summary;
}

module.exports = { run };
