'use strict';

// GET /map/projects/:id/works, called as a handler. Track and Keycloak are faked; fixtures are synthetic.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/config');
const cosmos = require('../../src/db/cosmos-nosql');
const trackWorks = require('../../src/map/track-works');
const { mockRes } = require('../helpers/mock-res');
const { getProjectWorks } = require('../../src/controllers/map/project-works');

const TOKEN_URL = `${config.keycloakIssuer}/protocol/openid-connect/token`;
const PROJECTS = [
  { id: '42', read: ['staff'], trackProjectId: 42 },
  { id: 'eagle-only', read: ['staff'] },
  { id: '43', read: ['team'], trackProjectId: 43 }
];
const STAFF = { realm_access: { roles: ['staff'] } };

/** Leaves the Track client out of config when `configured` is false; nothing answers until a test fakes fetch. */
function world(t, { configured = true } = {}) {
  const held = { base: config.trackApiBase, id: config.trackClientId, secret: config.trackClientSecret };
  Object.assign(config, configured
    ? { trackApiBase: 'https://track.example', trackClientId: 'map-client', trackClientSecret: 'fake' }
    : { trackApiBase: '', trackClientId: '', trackClientSecret: '' });
  const timeouts = { ...trackWorks.TIMEOUTS };
  t.after(() => {
    Object.assign(config, { trackApiBase: held.base, trackClientId: held.id, trackClientSecret: held.secret });
    Object.assign(trackWorks.TIMEOUTS, timeouts);
  });
  trackWorks.reset();
  t.mock.method(cosmos, 'readItem', async (_container, id) => structuredClone(PROJECTS.find(p => p.id === id) || null));
}

/**
 * A fetch that never answers on its own, only when its timeout signal fires, as undici does. The
 * interval stands in for the open socket: AbortSignal.timeout alone does not keep the process alive.
 */
const hang = init => new Promise((_resolve, reject) => {
  const socket = setInterval(() => {}, 1000);
  init.signal.addEventListener('abort', () => {
    clearInterval(socket);
    reject(init.signal.reason);
  });
});

function fakeFetch(t, { token = () => Response.json({ access_token: 'tok', expires_in: 300 }), works }) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push(url);
    return url === TOKEN_URL ? token(init) : works(init);
  });
  return calls;
}

async function read(id, user = STAFF, query = {}) {
  const res = mockRes();
  await getProjectWorks({ user, query, params: { id } }, res);
  return res;
}

test('a staff caller gets the mapped works of the project', async (t) => {
  world(t);
  fakeFetch(t, { works: () => Response.json([{ id: 7, work_type: { id: 14, name: 'Exemption Order' }, simple_title: 'Mine', work_state: 'IN_PROGRESS' }]) });
  const res = await read('42');
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.headers['cache-control'], 'private, no-store');
  assert.deepStrictEqual(res.body.works.map(w => [w.id, w.title]), [[7, 'Exemption Order - Mine']]);
  assert.strictEqual(res.body.trackProjectId, 42);
});

test('non-staff caller gets 403 and Track is never called', async (t) => {
  world(t);
  const calls = fakeFetch(t, { works: () => Response.json([]) });
  assert.strictEqual((await read('42', { identity_provider: 'idir', realm_access: { roles: [] } })).statusCode, 403);
  assert.strictEqual((await read('42', null)).statusCode, 403);
  assert.deepStrictEqual(calls, []);
});

test('an unknown project, one the caller cannot read, or one with no Track id is 404', async (t) => {
  world(t);
  const calls = fakeFetch(t, { works: () => Response.json([]) });
  for (const id of ['nope', '43', 'eagle-only']) assert.strictEqual((await read(id)).statusCode, 404, id);
  assert.deepStrictEqual(calls, []);
});

test('an unknown query parameter is 400', async (t) => {
  world(t);
  assert.strictEqual((await read('42', STAFF, { all: 'true' })).statusCode, 400);
});

test('the Track feed not configured answers 503', async (t) => {
  world(t, { configured: false });
  assert.strictEqual((await read('42')).statusCode, 503);
});

test('Track error answers 502 and nothing is cached', async (t) => {
  world(t);
  let status = 500;
  const calls = fakeFetch(t, { works: () => (status === 200 ? Response.json([]) : new Response('down', { status })) });
  assert.strictEqual((await read('42')).statusCode, 502);
  status = 200;
  assert.strictEqual((await read('42')).statusCode, 200);
  assert.strictEqual(calls.filter(url => url !== TOKEN_URL).length, 2);
});

test('bad JSON from Track answers 502', async (t) => {
  world(t);
  fakeFetch(t, { works: () => new Response('<html>', { status: 200 }) });
  assert.strictEqual((await read('42')).statusCode, 502);
});

test('a Track call that never answers gives 504 once its timeout fires, and nothing is cached', async (t) => {
  world(t);
  trackWorks.TIMEOUTS.worksMs = 20;
  let answers = false;
  const calls = fakeFetch(t, { works: init => (answers ? Response.json([]) : hang(init)) });
  assert.strictEqual((await read('42')).statusCode, 504);
  answers = true;
  assert.strictEqual((await read('42')).statusCode, 200);
  assert.strictEqual(calls.filter(url => url !== TOKEN_URL).length, 2);
});

test('a token call that never answers gives 504', async (t) => {
  world(t);
  trackWorks.TIMEOUTS.tokenMs = 20;
  const calls = fakeFetch(t, { token: hang, works: () => Response.json([]) });
  assert.strictEqual((await read('42')).statusCode, 504);
  assert.deepStrictEqual(calls, [TOKEN_URL]);
});

test('a failed project read answers 500 without calling Track', async (t) => {
  world(t);
  t.mock.method(cosmos, 'readItem', async () => { throw new Error('cosmos down'); });
  const calls = fakeFetch(t, { works: () => Response.json([]) });
  assert.strictEqual((await read('42')).statusCode, 500);
  assert.deepStrictEqual(calls, []);
});
