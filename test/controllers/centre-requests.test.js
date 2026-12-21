'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/config');
const cosmos = require('../../src/db/cosmos-nosql');
const keycloakAdmin = require('../../src/centre/keycloak-admin');
const mail = require('../../src/centre/mail');
const audit = require('../../src/utils/audit');
const { logger } = require('../../src/utils/logger');
const { mockRes } = require('../helpers/mock-res');
const { useEnv } = require('../helpers/sync-out-eagle');
const { requestCatalog, createAccessRequest } = require('../../src/controllers/centre-requests');

const SUB = '00000000-0000-4000-8000-000000000001';
// The eagle-admin-console mapper puts the first name in preferred_username.
const CALLER = { sub: SUB, preferred_username: 'Pat', name: 'Pat Lee', azp: 'eagle-admin-console' };
const KC_USER = { id: SUB, username: 'plee@idir', firstName: 'Pat', lastName: 'Lee', email: 'pat@example.ca' };
const DST = 'dst@example.ca';

const group = (path, attributes = {}) => ({
  name: path.split('/').pop(),
  path: `/${path}`,
  attributes: Object.fromEntries(Object.entries(attributes).map(([k, v]) => [k, [v]]))
});

/** Read client on, an in-memory accessRequests container keyed on (appName, id), Keycloak stubbed. */
function setup(t, { env = {}, groups = [], members = [{ email: 'admin@example.ca' }, { email: DST }] } = {}) {
  useEnv(t, { DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read', DEMI_CENTRE_DST_EMAIL: DST, ...env });
  const store = new Map();
  const key = (appName, id) => `${appName}/${id}`;
  t.mock.method(cosmos, 'readItem', async (container, id, pk) => store.get(key(pk, id)) || null);
  t.mock.method(cosmos, 'create', async (container, item) => {
    if (store.has(key(item.appName, item.id))) throw Object.assign(new Error('conflict'), { code: 409 });
    store.set(key(item.appName, item.id), item);
    return item;
  });
  t.mock.method(cosmos, 'query', async (container, spec) => {
    const want = Object.fromEntries(spec.parameters.map(p => [p.name.slice(1), p.value]));
    return { items: [...store.values()].filter(row => Object.entries(want).every(([f, v]) => row[f] === v)) };
  });
  const lookups = [];
  t.mock.method(keycloakAdmin, 'userGroups', async () => groups);
  t.mock.method(keycloakAdmin, 'getUser', async () => KC_USER);
  t.mock.method(keycloakAdmin, 'appGroup', async (name) => ({ id: `g-${name}`, subGroups: [{ id: `g-${name}-admins`, name: 'INSTANCE_ADMIN' }] }));
  t.mock.method(keycloakAdmin, 'groupMembers', async (id) => { lookups.push(id); return members; });
  const audits = [];
  t.mock.method(audit, 'auditEvent', (req, event) => { audits.push(event); });
  t.mock.method(logger, 'info', () => {});
  t.mock.method(logger, 'warn', () => {});
  return { store, lookups, audits };
}

/** Records `<template> <to>` per send; `data` gets each send's template data. */
function recordMail(t, data = []) {
  const sent = [];
  t.mock.method(mail, 'sendMail', async (templateId, to, values) => { sent.push(`${templateId} ${to}`); data.push(values); return 'sent'; });
  return sent;
}

const post = async (app, user = CALLER) => {
  const res = mockRes();
  await createAccessRequest({ user, params: { app } }, res);
  return res;
};

test('the catalog leaves out unrequestable apps and marks each app accessed, pending or not requested', async (t) => {
  // A subgroup's numeric level with no display name still counts as access; a level on the app's own group does not.
  setup(t, { groups: [group('TRACK/EAO_VIEWER', { level: '1' }), group('SUBMIT', { level: '1', display_name: 'Submit' })] });
  assert.strictEqual((await post('epic_public')).statusCode, 201);

  const res = mockRes();
  await requestCatalog({ user: CALLER }, res);

  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(Object.fromEntries(res.body.map(row => [row.name, row.status])), {
    condition_repository: 'not_requested',
    epic_track: 'accessed',
    epic_public: 'pending',
    epic_submit: 'not_requested',
    epic_engage: 'not_requested',
    epic_map: 'not_requested'
  });
  assert.deepStrictEqual(Object.keys(res.body[0]), ['name', 'title', 'description', 'status']);
});

test('a Keycloak failure on the catalog answers 502', async (t) => {
  setup(t);
  t.mock.method(keycloakAdmin, 'userGroups', async () => { throw Object.assign(new Error('centre keycloak user-groups failed status=503'), { status: 503 }); });
  const res = mockRes();
  await requestCatalog({ user: CALLER }, res);
  assert.strictEqual(res.statusCode, 502);
  assert.ok(res.body.error);
});

test('an app outside the request catalog takes no request', async (t) => {
  const { store } = setup(t);
  const sent = recordMail(t);
  for (const app of ['epic_compliance', 'epic_centre', 'document_search', 'intranet', 'eagle_centre']) {
    const res = await post(app);
    assert.strictEqual(res.statusCode, 400, app);
    assert.ok(res.body.error, app);
  }
  assert.strictEqual(store.size, 0);
  assert.deepStrictEqual(sent, []);
});

test('a request mails the requester, the DST address and the app admins once; a repeat returns it unchanged', async (t) => {
  const { store, audits } = setup(t, { env: { DEMI_CENTRE_MAIL: 'true' } });
  const sent = recordMail(t);

  const first = await post('epic_track');
  assert.strictEqual(first.statusCode, 201);
  assert.deepStrictEqual(Object.keys(first.body).sort(), ['appName', 'createdAt', 'id', 'status']);
  assert.strictEqual(first.body.status, 'PENDING');
  assert.deepStrictEqual(sent.sort(), [
    'centre-access-request-received admin@example.ca',
    `centre-access-request-received ${DST}`,
    'centre-access-request-submitted pat@example.ca'
  ]);
  const [row] = store.values();
  assert.strictEqual(row.userId, SUB);
  assert.strictEqual(row.username, 'plee@idir');
  assert.deepStrictEqual(audits.map(event => event.action), ['centre.access-request.create']);

  const second = await post('epic_track');
  assert.strictEqual(second.statusCode, 200);
  assert.deepStrictEqual(second.body, first.body);
  assert.strictEqual(store.size, 1);
  assert.strictEqual(sent.length, 3, 'no mail for the repeat');
  assert.strictEqual(audits.length, 1);
});

test('a failed admin lookup skips only the admins\' mail', async (t) => {
  setup(t, { env: { DEMI_CENTRE_MAIL: 'true' } });
  t.mock.method(keycloakAdmin, 'groupMembers', async () => { throw new Error('centre keycloak group-members failed status=500'); });
  const sent = recordMail(t);

  const res = await post('epic_track');

  assert.strictEqual(res.statusCode, 201);
  assert.deepStrictEqual(sent.sort(), [
    `centre-access-request-received ${DST}`,
    'centre-access-request-submitted pat@example.ca'
  ]);
});

test('with mail off a request is saved and nothing is looked up or sent', async (t) => {
  const { store, lookups } = setup(t, { env: { DEMI_CENTRE_MAIL: '' } });
  // Everything a send needs is set, so only the off switch stops it.
  const realBase = config.notifyApiBase;
  config.notifyApiBase = 'https://notify.example';
  t.after(() => { config.notifyApiBase = realBase; });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => { calls.push(url); return new Response(null, { status: 202 }); });

  const res = await post('epic_track');

  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(store.size, 1);
  assert.deepStrictEqual(calls, []);
  assert.deepStrictEqual(lookups, []);
});

test('without the read client both routes answer 503', async (t) => {
  setup(t, { env: { DEMI_CENTRE_KC_READ_CLIENT_ID: '' } });
  const catalog = mockRes();
  await requestCatalog({ user: CALLER }, catalog);
  assert.strictEqual(catalog.statusCode, 503);
  assert.strictEqual((await post('epic_track')).statusCode, 503);
});

test('when the Keycloak user read fails the request stands on the token\'s name and address', async (t) => {
  const { store } = setup(t, { env: { DEMI_CENTRE_MAIL: 'true' } });
  t.mock.method(keycloakAdmin, 'getUser', async () => { throw new Error('centre keycloak user failed status=500'); });
  const data = [];
  const sent = recordMail(t, data);

  const res = await post('epic_track', { ...CALLER, email: 'token@example.ca' });

  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual([...store.values()][0].username, '');
  assert.ok(sent.includes('centre-access-request-submitted token@example.ca'));
  assert.ok(data.every(values => values.userName === 'Pat Lee'));
});

test('a user Keycloak does not know and a token without name or email still makes a request', async (t) => {
  setup(t, { env: { DEMI_CENTRE_MAIL: 'true' } });
  t.mock.method(keycloakAdmin, 'getUser', async () => null);
  const data = [];
  const sent = recordMail(t, data);

  const res = await post('epic_track', { sub: SUB });

  assert.strictEqual(res.statusCode, 201);
  assert.ok(!sent.some(line => line.startsWith('centre-access-request-submitted')), 'no address, no requester mail');
  assert.ok(data.length > 0 && data.every(values => values.userName === ''));
});

test('a Keycloak user without first or last name is named by their username', async (t) => {
  setup(t, { env: { DEMI_CENTRE_MAIL: 'true' } });
  t.mock.method(keycloakAdmin, 'getUser', async () => ({ id: SUB, username: 'plee@idir', email: 'pat@example.ca' }));
  const data = [];
  recordMail(t, data);

  const res = await post('epic_track', { sub: SUB });

  assert.strictEqual(res.statusCode, 201);
  assert.ok(data.length > 0 && data.every(values => values.userName === 'plee@idir'));
});

test('the Keycloak first and last name win over the token\'s name', async (t) => {
  setup(t, { env: { DEMI_CENTRE_MAIL: 'true' } });
  const data = [];
  recordMail(t, data);

  const res = await post('epic_track', { ...CALLER, name: 'Token Name' });

  assert.strictEqual(res.statusCode, 201);
  assert.ok(data.length > 0 && data.every(values => values.userName === 'Pat Lee'));
});

test('a caller who already holds a level gets 409, even with a request pending, and nothing is saved or sent', async (t) => {
  const { store, audits } = setup(t, { env: { DEMI_CENTRE_MAIL: 'true' } });
  const sent = recordMail(t);
  assert.strictEqual((await post('epic_track')).statusCode, 201);
  sent.length = 0;
  t.mock.method(keycloakAdmin, 'userGroups', async () => [group('TRACK/EAO_VIEWER', { level: '1' })]);

  const res = await post('epic_track');

  assert.strictEqual(res.statusCode, 409);
  assert.ok(res.body.error);
  assert.strictEqual(store.size, 1);
  assert.deepStrictEqual(sent, []);
  assert.strictEqual(audits.length, 1);
});

test('a level in another app does not stop a request', async (t) => {
  setup(t, { groups: [group('SUBMIT/STAFF', { level: '1' })] });
  assert.strictEqual((await post('epic_track')).statusCode, 201);
});

test('when the caller\'s groups cannot be read the level check is skipped and the request is made', async (t) => {
  const { store } = setup(t);
  t.mock.method(keycloakAdmin, 'userGroups', async () => { throw Object.assign(new Error('centre keycloak user-groups failed status=503'), { status: 503 }); });

  const res = await post('epic_track');

  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(store.size, 1);
});
