'use strict';

// Certificate rows hold the last check; their state is worked out whenever they are read.
const { centre } = require('./settings');

const EXPIRING_SOON_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

const CERT_STATUS = Object.freeze({
  UNKNOWN: 'Unknown',
  VALID: 'Valid',
  EXPIRING_SOON: 'Expiring Soon',
  EXPIRED: 'Expired',
  ERROR: 'Error'
});

function certificateStatus(cert, now = new Date()) {
  if (!cert.lastChecked) return CERT_STATUS.UNKNOWN;
  const left = cert.expiresAt ? Date.parse(cert.expiresAt) - now.getTime() : null;
  if (left !== null && left <= 0) return CERT_STATUS.EXPIRED;
  if (cert.checkError || left === null) return CERT_STATUS.ERROR;
  if (left <= EXPIRING_SOON_DAYS * DAY_MS) return CERT_STATUS.EXPIRING_SOON;
  return CERT_STATUS.VALID;
}

/** True for hosts whose certificates the platform renews; they get no notices. `host` is lower case, as stored. */
function isPlatformManaged(host, domains = centre.sslPlatformDomains) {
  return domains.some(domain => host === domain || host.endsWith(`.${domain}`));
}

/** Return the row with a `readCertificate` result applied. A failed connection keeps the last certificate details. */
function recordCheck(cert, reading, now = new Date()) {
  const checkedAt = now.toISOString();
  const details = reading.expiresAt
    ? {
      expiresAt: reading.expiresAt,
      issuer: reading.issuer,
      subject: reading.subject,
      serialNumber: reading.serialNumber,
      fingerprintSha256: reading.fingerprintSha256
    }
    : {};
  return {
    ...cert,
    ...details,
    checkError: reading.error || null,
    lastChecked: checkedAt,
    failingSince: reading.error ? cert.failingSince || checkedAt : null
  };
}

module.exports = { CERT_STATUS, certificateStatus, isPlatformManaged, recordCheck };
