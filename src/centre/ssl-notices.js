'use strict';

// Which renewal notices a certificate is due, and the digest one recipient gets (C13).
const crypto = require('node:crypto');
const { centre } = require('./settings');
const { isPlatformManaged } = require('./cert-status');

const TEMPLATE_ID = 'centre-ssl-renewal';
const NOTICE = Object.freeze({ EXPIRED: 'expired', CHECK_FAILING: 'check_failing' });
const RENEWAL_LABELS = Object.freeze({
  NONE: 'No action yet',
  TICKET_CREATED: 'Ticket created',
  ORDERED: 'Certificate ordered',
  PLANNED: 'Installation planned'
});
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const EXPIRY_DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });

const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const iso = value => new Date(value).toISOString();

/** Notice rows store and look up the recipient by this hash, never the address. */
const recipientHash = recipient => sha256(String(recipient).trim().toLowerCase());

/** One row per (certificate, notice, occurrence, recipient), so a create's 409 means already sent. */
function noticeId(certificateId, notice, occurrence, recipient) {
  return `notice:${sha256([certificateId, notice, occurrence, recipientHash(recipient)].join('\n'))}`;
}

/**
 * The notices `cert` is due at `now`, sent or not. The occurrence is EPIC.centre's: the UTC expiry
 * date, or the failure start to the second, so notices it imported are not sent again.
 */
function dueNotices(cert, now = new Date(), {
  noticeDays = centre.sslNoticeDays,
  failingHours = centre.sslFailingNoticeHours,
  platformDomains = centre.sslPlatformDomains
} = {}) {
  if (isPlatformManaged(cert.host, platformDomains)) return [];
  const notices = [];
  const due = (notice, occurrence) => notices.push({ certificate: cert, notice, occurrence });
  const left = cert.expiresAt ? Date.parse(cert.expiresAt) - now.getTime() : null;
  const expired = left !== null && left <= 0;
  if (expired) due(NOTICE.EXPIRED, iso(cert.expiresAt).slice(0, 10));
  const within = left === null || expired ? [] : noticeDays.filter(days => left <= days * DAY_MS);
  if (within.length) due(`expires_within_${Math.min(...within)}`, iso(cert.expiresAt).slice(0, 10));
  // An expired certificate fails its check too; the expiry notice covers it.
  if (!expired && cert.failingSince && now.getTime() - Date.parse(cert.failingSince) >= failingHours * HOUR_MS) {
    due(NOTICE.CHECK_FAILING, iso(cert.failingSince).slice(0, 19));
  }
  return notices;
}

function describe({ certificate: cert, notice }, now, apps) {
  let headline = 'has expired';
  let rank = [0, 0];
  if (notice === NOTICE.CHECK_FAILING) {
    headline = 'can\'t be checked';
    rank = [1, 0];
  } else if (notice !== NOTICE.EXPIRED) {
    const days = Math.max(Math.floor((Date.parse(cert.expiresAt) - now.getTime()) / DAY_MS), 0);
    headline = days === 0 ? 'expires within a day' : `expires in ${days} day${days === 1 ? '' : 's'}`;
    rank = [2, days];
  }
  return {
    rank,
    host: cert.port === 443 ? cert.host : `${cert.host}:${cert.port}`,
    headline,
    urgent: rank[0] < 2 || rank[1] <= 7,
    expiresOn: cert.expiresAt ? EXPIRY_DAY.format(new Date(cert.expiresAt)) : null,
    checkError: notice === NOTICE.CHECK_FAILING ? cert.checkError : null,
    apps,
    renewal: RENEWAL_LABELS[cert.renewalStatus] || cert.renewalStatus,
    ticketReference: cert.ticketReference || null
  };
}

const byRank = (a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1];

/** Mail data for `centre-ssl-renewal`: one recipient's pending notices, most urgent first. `urls` are the active URLs. */
function digest(notices, urls, now = new Date()) {
  const appsOf = id => [...new Set(urls.filter(url => url.certificateId === id)
    .map(url => `${url.appName} ${url.environment}`))].sort();
  return {
    items: notices.map(notice => describe(notice, now, appsOf(notice.certificate.id))).sort(byRank),
    pageUrl: `${centre.webUrl}/application-urls`,
    noticeDays: centre.sslNoticeDays
  };
}

module.exports = { TEMPLATE_ID, recipientHash, noticeId, dueNotices, digest };
