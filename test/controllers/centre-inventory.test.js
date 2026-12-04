'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const cosmos = require('../../src/db/cosmos-nosql');
const { logger } = require('../../src/utils/logger');
const { mockRes } = require('../helpers/mock-res');
const { useEnv } = require('../helpers/sync-out-eagle');
const { createInventoryController } = require('../../src/controllers/centre-inventory');

const EDITOR = ['edit_app_url'];
const VIEWER = ['view_ssl_info'];
const USER = { sub: 'f3a1', preferred_username: 'abc@idir' };
const IN_A_YEAR = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();

/** In-memory serviceInventory: rows keyed by partition and id, an etag per write, 409 and 412 as Cosmos answers. */
function fakeStore(t) {
  const rows = new Map();
  let revision = 0;
  const key = (id, kind) => `${kind}|${id}`;
  const fail = code => Object.assign(new Error(`cosmos ${code}`), { code });
  const put = item => {
    const row = { ...item, _etag: String(++revision) };
    rows.set(key(row.id, row.kind), row);
    return { ...row };
  };
  t.mock.method(cosmos, 'create', async (container, item) => {
    if (rows.has(key(item.id, item.kind))) throw fail(409);
    return put(item);
  });
  t.mock.method(cosmos, 'readItem', async (container, id, kind) => {
    const row = rows.get(key(id, kind));
    return row ? { ...row } : null;
  });
  t.mock.method(cosmos, 'replace', async (container, id, kind, item, etag) => {
    const current = rows.get(key(id, kind));
    if (!current) throw fail(404);
    if (etag && current._etag !== etag) throw fail(412);
    return put(item);
  });
  t.mock.method(cosmos, 'remove', async (container, id, kind) => rows.delete(key(id, kind)));
  t.mock.method(cosmos, 'query', async (container, spec, { partitionKey }) => {
    const inPartition = [...rows.values()].filter(row => row.kind === partitionKey).map(row => ({ ...row }));
    if (partitionKey === 'url') return { items: inPartition.filter(row => row.isActive === true) };
    const ids = spec.parameters[0].value;
    return { items: inPartition.filter(row => ids.includes(row.id)) };
  });
  return rows;
}

function setup(t, { roles = EDITOR, reading } = {}) {
  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read' });
  t.mock.method(logger, 'warn', () => {});
  const rows = fakeStore(t);
  const reads = [];
  const readCert = async (host, port) => {
    reads.push(`${host}:${port}`);
    return reading || { expiresAt: IN_A_YEAR, issuer: 'R3', subject: host, serialNumber: '1A', fingerprintSha256: 'ab', error: null };
  };
  const api = createInventoryController({ readCert, clientRoles: async () => roles, clock: () => 1_000_000 });
  const call = async (name, { body, params = {} } = {}) => {
    const res = mockRes();
    await api[name]({ user: USER, body, params }, res);
    return res;
  };
  const addUrl = (appName, environment, url) => call('createUrl', { body: { appName, environment, url } });
  return { rows, reads, call, addUrl };
}

test('a second active URL for one app and environment is a 409, whatever the case', async (t) => {
  const { addUrl } = setup(t);
  assert.strictEqual((await addUrl('Track', 'test', 'https://track.example.ca/')).statusCode, 201);
  const second = await addUrl('TRACK', 'TEST', 'https://other.example.ca/');
  assert.strictEqual(second.statusCode, 409);
  assert.strictEqual(second.body.error, 'Track already has a TEST URL. Edit that one instead.');
});

test('a new URL for a known app keeps the first spelling of its name', async (t) => {
  const { addUrl } = setup(t);
  await addUrl('Track', 'TEST', 'https://track.example.ca/');
  const prod = await addUrl('TRACK', 'prod', 'https://track.gov.bc.ca/');
  assert.strictEqual(prod.body.appName, 'Track');
  assert.strictEqual(prod.body.environment, 'PROD');
});

test('delete keeps the row, inactive, and drops it from the list', async (t) => {
  const { rows, call, addUrl } = setup(t);
  const { body: created } = await addUrl('Track', 'TEST', 'https://track.example.ca/');
  const res = await call('deleteUrl', { params: { id: created.id } });
  assert.strictEqual(res.statusCode, 204);
  assert.strictEqual(rows.get(`url|${created.id}`).isActive, false);
  assert.deepStrictEqual((await call('listUrls')).body, []);
});

test('an http URL gets no certificate', async (t) => {
  const { rows, addUrl } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'http://track.example.ca/');
  assert.strictEqual(body.certificateId, null);
  assert.deepStrictEqual([...rows.values()].filter(row => row.kind === 'cert'), []);
});

test('two URLs on one host share one certificate', async (t) => {
  const { call, addUrl } = setup(t);
  const a = await addUrl('Track', 'TEST', 'https://shared.example.ca/track');
  const b = await addUrl('Submit', 'TEST', 'https://SHARED.example.ca:443/submit');
  assert.strictEqual(a.body.certificateId, 'cert:shared.example.ca:443');
  assert.strictEqual(b.body.certificateId, a.body.certificateId);
  const certs = (await call('listCertificates')).body;
  assert.deepStrictEqual(certs.map(cert => cert.origin), ['https://shared.example.ca:443']);
});

test('a URL moved to another host leaves its old certificate out of the list', async (t) => {
  const { call, addUrl } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'https://old.example.ca/');
  await call('updateUrl', { params: { id: body.id }, body: { url: 'https://new.example.ca/' } });
  const certs = (await call('listCertificates')).body;
  assert.deepStrictEqual(certs.map(cert => cert.id), ['cert:new.example.ca:443']);
});

test('check-now stores the reading and answers the worked-out status', async (t) => {
  const { reads, call, addUrl } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'https://track.example.ca:8443/');
  const res = await call('checkCertificate', { params: { id: body.certificateId } });
  assert.deepStrictEqual(reads, ['track.example.ca:8443']);
  assert.strictEqual(res.body.status, 'Valid');
  assert.strictEqual((await call('listCertificates')).body[0].expiresAt, IN_A_YEAR);
});

test('the 11th check in a minute is a 429', async (t) => {
  const { call, addUrl } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'https://track.example.ca/');
  const statuses = [];
  for (let i = 0; i < 10; i++) statuses.push((await call('checkCertificate', { params: { id: body.certificateId } })).statusCode);
  const eleventh = await call('checkCertificate', { params: { id: body.certificateId } });
  assert.deepStrictEqual(statuses, Array(10).fill(200));
  assert.strictEqual(eleventh.statusCode, 429);
});

test('renewal PATCH stores the fields, blanks as null', async (t) => {
  const { call, addUrl } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'https://track.example.ca/');
  const res = await call('updateRenewal', {
    params: { id: body.certificateId },
    body: { ticketReference: ' INC-42 ', renewalStatus: 'ORDERED', renewalComments: '  ' }
  });
  assert.strictEqual(res.body.ticketReference, 'INC-42');
  assert.strictEqual(res.body.renewalStatus, 'ORDERED');
  assert.strictEqual(res.body.renewalComments, null);
});

test('a caller with only ssl-view cannot write', async (t) => {
  const editor = setup(t);
  const { body: url } = await editor.addUrl('Track', 'TEST', 'https://track.example.ca/');
  const viewer = createInventoryController({ clientRoles: async () => VIEWER, readCert: async () => assert.fail('no check') });
  const as = async (name, request) => {
    const res = mockRes();
    await viewer[name]({ user: USER, params: {}, ...request }, res);
    return res.statusCode;
  };
  const before = JSON.stringify([...editor.rows.values()]);
  const statuses = await Promise.all([
    as('createUrl', { body: { appName: 'Submit', environment: 'TEST', url: 'https://submit.example.ca/' } }),
    as('updateUrl', { params: { id: url.id }, body: { url: 'https://moved.example.ca/' } }),
    as('deleteUrl', { params: { id: url.id } }),
    as('updateRenewal', { params: { id: url.certificateId }, body: { renewalStatus: 'ORDERED' } }),
    as('checkCertificate', { params: { id: url.certificateId } })
  ]);
  assert.deepStrictEqual(statuses, [403, 403, 403, 403, 403]);
  assert.strictEqual(JSON.stringify([...editor.rows.values()]), before);
  assert.strictEqual(await as('listUrls', {}), 200);
});

test('routes answer 503 while the read client is not configured', async (t) => {
  const { call } = setup(t);
  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: '' });
  const res = await call('listUrls');
  assert.strictEqual(res.statusCode, 503);
});
