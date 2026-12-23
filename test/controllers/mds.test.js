'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const jwt = require('jsonwebtoken');

const config = require('../../src/config');
const cosmos = require('../../src/db/cosmos-nosql');
const apiKeys = require('../../src/repositories/api-keys');
const { generateKey } = require('../../src/helpers/api-key');
const credentials = require('../../src/repositories/credentials');
const { forgetCachedKey } = require('../../src/helpers/auth');
const { forgetCachedParty } = require('../../src/middleware/credentials');
const { useConfig } = require('../helpers/use-config');
const { evaluate } = require('../helpers/updates-store');
const { withServer } = require('../helpers/with-server');

const EAGLE_ID = '5c1a2b3c4d5e6f7a8b9c0d1e';
const PROJECTS = {
  P: { id: 'P', eagleId: EAGLE_ID, read: ['public'] },
  hidden: { id: 'hidden', read: ['eao'] }
};
const ROWS = {
  mines: [
    { id: 'g1:P', projectId: 'P', name: 'Red Chris', source: { system: 'nrpti' }, read: ['public'] },
    {
      id: 'core-0101102:P', projectId: 'P', mineNo: '0101102', name: 'Red Chris Mine',
      permits: [{ permitNo: 'M-240', permittee: 'A Person' }], source: { system: 'core' }, read: ['staff', 'sysadmin']
    }
  ],
  regulatoryRecords: [{
    id: 'nrpti-1', projectId: 'P', kind: 'order', title: 'Order 1', issuedTo: 'A Person',
    source: { system: 'nrpti', upstream: 'bcmi', id: '1' }, read: ['public']
  }]
};

/** Stored projects and rows, matched by the SQL each list sends; records the project id each list was asked for. */
function stubStore(t, { sources = ['wildfire', 'nrpti'] } = {}) {
  useConfig(t, { enrichmentSources: sources, keycloakEnabled: false });

  const listedFor = [];
  t.mock.method(cosmos, 'readItem', async (container, id) => (container === 'projects' ? PROJECTS[id] || null : null));
  t.mock.method(cosmos, 'query', async (container, spec) => {
    const params = Object.fromEntries(spec.parameters.map(p => [p.name, p.value]));
    if (container === 'projects') return { items: Object.values(PROJECTS).filter(p => p.eagleId === params['@eagleId']) };
    // Key auth runs its own lookups; only the two lists are recorded.
    if (!ROWS[container]) return { items: [] };
    listedFor.push(params['@projectId']);
    const [, where] = /WHERE (.+) ORDER BY/.exec(spec.query);
    // `evaluate` reads neither a field IN list nor a bare `false`, so both are spelled out.
    const predicate = where.replace(/(c\.[\w.]+) IN \(([^)]*)\)/g,
      (_, field, names) => `(${names.split(', ').map(name => `${field} = ${name}`).join(' OR ')})`)
      .replace(/^false$/, 'IS_DEFINED(c.neverStored)');
    return { items: ROWS[container].filter(row => evaluate(predicate, row, params)) };
  });
  return { listedFor };
}

async function get(path, headers = {}) {
  let result;
  await withServer(async (call) => {
    const res = await call(`/api${path}`, { headers });
    result = { status: res.status, body: await res.json() };
  });
  return result;
}

const bearer = claims => ({ authorization: `Bearer ${jwt.sign({ sub: 'kc-mines', ...claims }, 'suite-only')}` });
const STAFF = bearer({ realm_access: { roles: ['staff'] } });

test('GET /projects/:id/mines is 404 while ENRICHMENT_SOURCES lists neither nrpti nor core', async (t) => {
  const { listedFor } = stubStore(t, { sources: ['wildfire'] });

  const res = await get('/projects/P/mines');

  assert.strictEqual(res.status, 404);
  assert.deepStrictEqual(listedFor, []);
});

test('GET /projects/:id/regulatory-records is 404 for a project the caller cannot read', async (t) => {
  const { listedFor } = stubStore(t);

  const res = await get('/projects/hidden/regulatory-records');

  assert.strictEqual(res.status, 404);
  assert.deepStrictEqual(listedFor, []);
});

test('GET /projects/:id/mines is 404 for a key scoped to another project', async (t) => {
  const { listedFor } = stubStore(t);
  const { keyId, plaintext, hash } = generateKey(config.environmentName);
  forgetCachedKey(keyId);
  t.after(() => forgetCachedKey(keyId));
  t.mock.method(apiKeys, 'getById', async () => ({
    id: keyId, name: 'scoped-to-q', hash, roles: ['public'], projectScope: ['Q'], expiresAt: null, revokedAt: null
  }));
  t.mock.method(apiKeys, 'touchLastUsed', async () => {});

  const res = await get('/projects/P/mines', { 'X-Api-Key': plaintext });

  assert.strictEqual(res.status, 404);
  assert.deepStrictEqual(listedFor, []);
});

test('GET /projects/:id/mines with the Eagle id lists the same rows as the DEMI id', async (t) => {
  const { listedFor } = stubStore(t);

  const byDemiId = await get('/projects/P/mines');
  const byEagleId = await get(`/projects/${EAGLE_ID}/mines`);

  assert.deepStrictEqual(listedFor, ['P', 'P']);
  assert.deepStrictEqual(byEagleId.body, byDemiId.body);
  assert.deepStrictEqual(byDemiId.body.map(row => row.name), ['Red Chris']);
});

test('GET /projects/:id/mines is 400 for an unknown parameter and lists nothing', async (t) => {
  const { listedFor } = stubStore(t);

  const res = await get('/projects/P/mines?pageSze=500');

  assert.strictEqual(res.status, 400);
  assert.strictEqual(res.body.error, 'unknown parameter: pageSze');
  assert.deepStrictEqual(listedFor, []);
});

test('GET /projects/:id/regulatory-records anonymous leaves out issuedTo, source and read', async (t) => {
  stubStore(t);

  const res = await get('/projects/P/regulatory-records');

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body[0].title, 'Order 1');
  assert.deepStrictEqual(['issuedTo', 'source', 'read'].filter(field => field in res.body[0]), []);
});

test('with only core listed, staff get CORE permits, no stored NRPTI row, and no regulatory records', async (t) => {
  stubStore(t, { sources: ['core'] });

  const mines = await get('/projects/P/mines', STAFF);
  const records = await get('/projects/P/regulatory-records', STAFF);

  assert.strictEqual(mines.status, 200);
  assert.deepStrictEqual(mines.body.map(row => row.id), ['core-0101102:P']);
  assert.strictEqual(mines.body[0].permits[0].permitNo, 'M-240');
  assert.strictEqual(records.status, 404);
});

test('with only nrpti listed, a stored CORE row is not returned to staff', async (t) => {
  stubStore(t, { sources: ['nrpti'] });

  const res = await get('/projects/P/mines', STAFF);

  assert.deepStrictEqual(res.body.map(row => row.id), ['g1:P']);
});

test('a CORE row reaches no caller below staff', async (t) => {
  stubStore(t, { sources: ['nrpti', 'core'] });
  t.mock.method(credentials, 'listForParty', async party => (['bceid-holder', 'idir-holder'].includes(party) ? [{
    id: 'cred-1', party: { type: 'user', id: party }, scope: { type: 'project', ids: ['P'] }, levels: [1, 2],
    start: new Date(Date.now() - 86400000).toISOString(), end: new Date(Date.now() + 86400000).toISOString(),
    revokedAt: null
  }] : []));
  t.after(() => ['idir-user', 'bceid-holder', 'idir-holder', 'kc-mines'].forEach(forgetCachedParty));

  const callers = {
    anonymous: {},
    'an IDIR login with no staff role': bearer({ sub: 'idir-user', identity_provider: 'idir', realm_access: { roles: [] } }),
    'a holder of a staff-level credential on the project': bearer({ sub: 'bceid-holder', realm_access: { roles: [] } }),
    'an IDIR login holding that credential': bearer({ sub: 'idir-holder', identity_provider: 'idir', realm_access: { roles: [] } })
  };
  for (const [caller, headers] of Object.entries(callers)) {
    const res = await get('/projects/P/mines', headers);
    assert.deepStrictEqual(res.body.map(row => row.id), ['g1:P'], caller);
  }

  const staff = await get('/projects/P/mines', STAFF);
  assert.deepStrictEqual(staff.body.map(row => row.id), ['g1:P', 'core-0101102:P']);
});

test('GET /projects/:id/mines answers an anonymous caller an empty list while only core is listed', async (t) => {
  stubStore(t, { sources: ['core'] });

  const res = await get('/projects/P/mines');

  assert.deepStrictEqual([res.status, res.body], [200, []]);
});
