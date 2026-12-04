'use strict';

// Only a TLS handshake: no HTTP request is sent, so it works for apps behind a login.
const tls = require('node:tls');
const { X509Certificate } = require('node:crypto');
const { centre } = require('./settings');

function handshake(host, port, timeoutMs, verify) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host, rejectUnauthorized: verify });
    socket.setTimeout(timeoutMs, () => socket.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    socket.once('secureConnect', () => {
      const { raw } = socket.getPeerCertificate();
      socket.destroy();
      resolve(raw);
    });
    // Node sets authorizationError before it drops a connection whose certificate failed validation.
    socket.on('error', err => reject(Object.assign(err, { untrusted: Boolean(socket.authorizationError) })));
  });
}

function connectionError(err) {
  if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return 'DNS lookup failed';
  if (err.code === 'ETIMEDOUT') return 'Timed out connecting';
  if (err.code === 'ECONNREFUSED') return 'Connection refused';
  if (err.library === 'SSL routines' || /^ERR_(SSL|TLS)_/.test(err.code || '')) return `TLS handshake failed: ${err.reason || err.message}`;
  return `Could not connect: ${err.message}`;
}

// The common name, else the whole name in RFC 4514 order (Node lists it the other way round).
function commonName(name) {
  const parts = name.split('\n').filter(Boolean);
  const cn = parts.find(part => part.startsWith('CN='));
  return cn ? cn.slice(3) : parts.reverse().join(',') || null;
}

/**
 * Handshake with host:port and read its certificate, even one that fails validation.
 * Never throws: a failed connection is a result with only `error` set.
 */
async function readCertificate(host, port, timeoutMs = centre.sslCheckTimeoutMs) {
  let error = null;
  let raw;
  try {
    try {
      raw = await handshake(host, port, timeoutMs, true);
    } catch (err) {
      if (!err.untrusted) throw err;
      // Read it anyway, so an expired or untrusted certificate still shows its date.
      error = `Not trusted: ${err.message}`;
      raw = await handshake(host, port, timeoutMs, false);
    }
    const cert = new X509Certificate(raw);
    return {
      expiresAt: new Date(cert.validTo).toISOString(),
      issuer: commonName(cert.issuer),
      subject: commonName(cert.subject),
      serialNumber: BigInt(`0x${cert.serialNumber}`).toString(16).toUpperCase(),
      fingerprintSha256: cert.fingerprint256.replace(/:/g, '').toLowerCase(),
      error
    };
  } catch (err) {
    return { expiresAt: null, issuer: null, subject: null, serialNumber: null, fingerprintSha256: null, error: connectionError(err) };
  }
}

module.exports = { readCertificate };
