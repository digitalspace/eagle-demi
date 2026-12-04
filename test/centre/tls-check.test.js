'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const { X509Certificate } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { readCertificate } = require('../../src/centre/tls-check');

function listen(server) {
  return new Promise(resolve => server.listen(0, () => resolve(server.address().port)));
}

function closeAll(server, sockets) {
  for (const socket of sockets) socket.destroy();
  return new Promise(resolve => server.close(resolve));
}

async function startTlsServer(subject, serial) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-check-'));
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', keyFile, '-out', certFile, '-days', '90', '-set_serial', serial,
    '-subj', subject, '-addext', 'subjectAltName=DNS:localhost'
  ], { stdio: 'ignore' });
  const pem = fs.readFileSync(certFile, 'utf8');
  const server = tls.createServer({ key: fs.readFileSync(keyFile), cert: pem });
  const port = await listen(server);
  fs.rmSync(dir, { recursive: true, force: true });
  return { pem, server, port };
}

let certPem;
let tlsServer;
let tlsPort;

test.before(async () => {
  ({ pem: certPem, server: tlsServer, port: tlsPort } = await startTlsServer('/O=Test Org/CN=localhost', '0x0abc'));
});

test.after(() => new Promise(resolve => tlsServer.close(resolve)));

test('an untrusted certificate is still read, with the reason it is not trusted', async () => {
  const reading = await readCertificate('localhost', tlsPort, 5000);
  const cert = new X509Certificate(certPem);
  assert.strictEqual(reading.expiresAt, new Date(cert.validTo).toISOString());
  assert.strictEqual(reading.subject, 'localhost');
  assert.strictEqual(reading.issuer, 'localhost');
  assert.strictEqual(reading.serialNumber, 'ABC');
  assert.strictEqual(reading.fingerprintSha256, cert.fingerprint256.replace(/:/g, '').toLowerCase());
  assert.match(reading.error, /^Not trusted: self[- ]signed certificate/);
});

test('a name with no common name reads as the whole name, most specific part first', async (t) => {
  const { server, port } = await startTlsServer('/C=CA/O=Test Org', '1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const reading = await readCertificate('localhost', port, 5000);
  assert.strictEqual(reading.subject, 'O=Test Org,C=CA');
});

test('a trusted certificate reads with no error', async (t) => {
  const defaults = tls.getCACertificates('default');
  tls.setDefaultCACertificates([...defaults, certPem]);
  t.after(() => tls.setDefaultCACertificates(defaults));
  const reading = await readCertificate('localhost', tlsPort, 5000);
  assert.strictEqual(reading.error, null);
  assert.ok(reading.expiresAt);
});

test('a closed port is a result, not a throw', async () => {
  const server = net.createServer();
  const port = await listen(server);
  await closeAll(server, []);
  const reading = await readCertificate('localhost', port, 5000);
  assert.strictEqual(reading.error, 'Connection refused');
  assert.strictEqual(reading.expiresAt, null);
});

test('a server that never answers the handshake times out', async (t) => {
  const sockets = [];
  const server = net.createServer(socket => sockets.push(socket));
  const port = await listen(server);
  t.after(() => closeAll(server, sockets));
  const reading = await readCertificate('localhost', port, 200);
  assert.strictEqual(reading.error, 'Timed out connecting');
});

test('a server that does not speak TLS is a handshake failure', async (t) => {
  const sockets = [];
  const server = net.createServer(socket => {
    sockets.push(socket);
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });
  const port = await listen(server);
  t.after(() => closeAll(server, sockets));
  const reading = await readCertificate('localhost', port, 5000);
  assert.match(reading.error, /^TLS handshake failed: /);
});
