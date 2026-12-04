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
  const failingKinds = new Set();
  t.mock.method(cosmos, 'create', async (container, item) => {
    if (failingKinds.delete(item.kind)) throw fail(503);
    if (rows.has(key(item.id, item.kind))) throw fail(409);
    return put(item);
  });
  const writesAfterRead = new Map();
  t.mock.method(cosmos, 'readItem', async (container, id, kind) => {
    const row = rows.get(key(id, kind));
    const write = writesAfterRead.get(id);
    writesAfterRead.delete(id);
    if (write) put({ ...row, ...write });
    return row ? { ...row } : null;
  });
  t.mock.method(cosmos, 'replace', async (container, id, kind, item, etag) => {
    const current = rows.get(key(id, kind));
    if (!current) throw fail(404);
    if (etag && current._etag !== etag) throw fail(412);
    return put(item);
  });
  t.mock.method(cosmos, 'remove', async (container, id, kind, { etag } = {}) => {
    const current = rows.get(key(id, kind));
    if (current && etag && current._etag !== etag) throw fail(412);
    return rows.delete(key(id, kind));
  });
  t.mock.method(cosmos, 'query', async (container, spec, { partitionKey }) => {
    const inPartition = [...rows.values()].filter(row => row.kind === partitionKey).map(row => ({ ...row }));
    if (partitionKey === 'url') return { items: inPartition.filter(row => row.isActive === true) };
    const ids = spec.parameters[0].value;
    return { items: inPartition.filter(row => ids.includes(row.id)) };
  });
  /** Another writer stores `change` on row `id` right after its next read, as a write between read and save. */
  const writeAfterRead = (id, change) => writesAfterRead.set(id, change);
  const failNextCreate = kind => failingKinds.add(kind);
  return { rows, writeAfterRead, failNextCreate };
}

function setup(t, { roles = EDITOR, reading } = {}) {
  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read' });
  t.mock.method(logger, 'warn', () => {});
  t.mock.method(logger, 'error', () => {});
  const { rows, writeAfterRead, failNextCreate } = fakeStore(t);
  let now = 1_000_000;
  const reads = [];
  const readCert = async (host, port) => {
    reads.push(`${host}:${port}`);
    return reading || { expiresAt: IN_A_YEAR, issuer: 'R3', subject: host, serialNumber: '1A', fingerprintSha256: 'ab', error: null };
  };
  const api = createInventoryController({ readCert, clientRoles: async () => roles, clock: () => now });
  const call = async (name, { body, params = {} } = {}) => {
    const res = mockRes();
    await api[name]({ user: USER, body, params }, res);
    return res;
  };
  const addUrl = (appName, environment, url) => call('createUrl', { body: { appName, environment, url } });
  return { rows, reads, call, addUrl, writeAfterRead, failNextCreate, advance: ms => { now += ms; } };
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

test('two creates at once for one app and environment store one active URL', async (t) => {
  const { call, addUrl } = setup(t);
  const results = await Promise.all([
    addUrl('Track', 'TEST', 'https://a.example.ca/'),
    addUrl('Track', 'TEST', 'https://b.example.ca/')
  ]);
  assert.deepStrictEqual(results.map(res => res.statusCode).sort(), [201, 409]);
  assert.strictEqual((await call('listUrls')).body.length, 1);
});

test('after a delete, a new URL for that app and environment is accepted', async (t) => {
  const { call, addUrl } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'https://old.example.ca/');
  await call('deleteUrl', { params: { id: body.id } });
  assert.strictEqual((await addUrl('Track', 'TEST', 'https://new.example.ca/')).statusCode, 201);
});

test('a failed URL write frees the slot for the next create', async (t) => {
  const { addUrl, failNextCreate } = setup(t);
  failNextCreate('url');
  assert.strictEqual((await addUrl('Track', 'TEST', 'https://track.example.ca/')).statusCode, 500);
  assert.strictEqual((await addUrl('Track', 'TEST', 'https://track.example.ca/')).statusCode, 201);
});

test('a slot older than a minute with no active URL is taken over', async (t) => {
  const { rows, addUrl } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'https://track.example.ca/');
  const [slotKey, slot] = [...rows.entries()].find(([key]) => key.startsWith('slot|'));
  rows.delete(`url|${body.id}`);
  rows.set(slotKey, { ...slot, claimedAt: new Date(Date.now() - 2 * 60 * 1000).toISOString() });
  assert.strictEqual((await addUrl('Track', 'TEST', 'https://new.example.ca/')).statusCode, 201);
});

test('a renewal PATCH that loses a race to another write is a 409 and stores nothing', async (t) => {
  const { rows, call, addUrl, writeAfterRead } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'https://track.example.ca/');
  writeAfterRead(body.certificateId, { renewalStatus: 'PLANNED' });
  const res = await call('updateRenewal', { params: { id: body.certificateId }, body: { renewalStatus: 'ORDERED' } });
  assert.strictEqual(res.statusCode, 409);
  assert.strictEqual(rows.get(`cert|${body.certificateId}`).renewalStatus, 'PLANNED');
});

test('a check that races another write re-reads the row and keeps that write', async (t) => {
  const { rows, call, addUrl, writeAfterRead } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'https://track.example.ca/');
  writeAfterRead(body.certificateId, { renewalStatus: 'PLANNED' });
  const res = await call('checkCertificate', { params: { id: body.certificateId } });
  assert.strictEqual(res.statusCode, 200);
  const stored = rows.get(`cert|${body.certificateId}`);
  assert.strictEqual(stored.renewalStatus, 'PLANNED');
  assert.strictEqual(stored.expiresAt, IN_A_YEAR);
});

test('a certificate no active URL uses is a 404 for renewal and check-now', async (t) => {
  const { reads, call, addUrl } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'https://track.example.ca/');
  await call('deleteUrl', { params: { id: body.id } });
  const renewal = await call('updateRenewal', { params: { id: body.certificateId }, body: { renewalStatus: 'ORDERED' } });
  const check = await call('checkCertificate', { params: { id: body.certificateId } });
  assert.deepStrictEqual([renewal.statusCode, check.statusCode], [404, 404]);
  assert.deepStrictEqual(reads, []);
});

test('ticketReference takes 50 characters and refuses 51', async (t) => {
  const { call, addUrl } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'https://track.example.ca/');
  const patch = ticketReference => call('updateRenewal', { params: { id: body.certificateId }, body: { ticketReference } });
  assert.strictEqual((await patch('x'.repeat(50))).statusCode, 200);
  assert.strictEqual((await patch('x'.repeat(51))).statusCode, 400);
});

test('renewalComments takes 2000 characters and refuses 2001', async (t) => {
  const { call, addUrl } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'https://track.example.ca/');
  const patch = renewalComments => call('updateRenewal', { params: { id: body.certificateId }, body: { renewalComments } });
  assert.strictEqual((await patch('x'.repeat(2000))).statusCode, 200);
  assert.strictEqual((await patch('x'.repeat(2001))).statusCode, 400);
});

test('a null renewal field clears it and a non-text one is a 400', async (t) => {
  const { call, addUrl } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'https://track.example.ca/');
  const patch = renewalComments => call('updateRenewal', { params: { id: body.certificateId }, body: { renewalComments } });
  await patch('waiting on vendor');
  const cleared = await patch(null);
  assert.strictEqual(cleared.body.renewalComments, null);
  assert.strictEqual((await patch(42)).statusCode, 400);
});

test('appName takes 100 characters and refuses 101', async (t) => {
  const { addUrl } = setup(t);
  assert.strictEqual((await addUrl('a'.repeat(100), 'TEST', 'https://a.example.ca/')).statusCode, 201);
  assert.strictEqual((await addUrl('b'.repeat(101), 'TEST', 'https://b.example.ca/')).statusCode, 400);
});

test('a check is allowed again once the minute has passed', async (t) => {
  const { call, addUrl, advance } = setup(t);
  const { body } = await addUrl('Track', 'TEST', 'https://track.example.ca/');
  const check = () => call('checkCertificate', { params: { id: body.certificateId } });
  for (let i = 0; i < 10; i++) await check();
  advance(60 * 1000);
  assert.strictEqual((await check()).statusCode, 200);
});
