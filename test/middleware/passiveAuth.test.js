'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { SUITE_KEY } = require('../helpers/suite-key');
const jwt = require('jsonwebtoken');
const passiveAuthMiddleware = require('../../src/middleware/passiveAuth');
const { makeRes } = require('../../src/http/router');
const { resolveAccess, TIER } = require('../../src/helpers/access-sql');
const { filterFor } = require('../../src/helpers/access-odata');
const config = require('../../src/config');
const { logger } = require('../../src/utils/logger');
const apiKeys = require('../../src/repositories/api-keys');
const { generateKey } = require('../../src/helpers/api-key');

test('Passive Auth Middleware Tests', async (t) => {

  t.afterEach(() => {
    t.mock.restoreAll();
    config.keycloakEnabled = true;
  });

  await t.test('calls next() and populates req.user when valid X-Api-Key is provided', () => {
    const req = {
      header: (name) => {
        if (name === 'X-Api-Key') return SUITE_KEY;
        return null;
      }
    };
    let nextCalled = false;
    const next = () => {
      nextCalled = true;
    };
    const res = {};

    passiveAuthMiddleware(req, res, next);

    assert.ok(nextCalled);
    assert.ok(req.user);
    assert.strictEqual(req.user.preferred_username, 'internal-service');
    assert.ok(req.user.realm_access.roles.includes('sysadmin'));
  });

  await t.test('calls next() but does NOT populate req.user when invalid X-Api-Key is provided', () => {
    const req = {
      header: (name) => {
        if (name === 'X-Api-Key') return 'wrong-api-key';
        return null;
      }
    };
    let nextCalled = false;
    const next = () => {
      nextCalled = true;
    };
    const res = {};

    passiveAuthMiddleware(req, res, next);

    assert.ok(nextCalled);
    assert.strictEqual(req.user, undefined);
  });

  await t.test('decodes without verification when Keycloak is disabled and valid Bearer is provided', () => {
    config.keycloakEnabled = false;

    const mockPayload = {
      preferred_username: 'test-user',
      realm_access: { roles: ['demi-admin'] }
    };

    t.mock.method(jwt, 'decode', () => mockPayload);

    const req = {
      header: (name) => {
        if (name === 'Authorization') return 'Bearer mock-jwt-token';
        return null;
      }
    };

    let nextCalled = false;
    const next = () => {
      nextCalled = true;
    };
    const res = {};

    passiveAuthMiddleware(req, res, next);

    assert.ok(nextCalled);
    assert.ok(req.user);
    assert.strictEqual(req.user.preferred_username, 'test-user');
    assert.ok(req.user.realm_access.roles.includes('demi-admin'));
  });

  // A 403 from `authenticate()` for a non-privileged token would leave passiveAuth anonymous,
  // `req.user` unset and the scoped tier unreachable.
  await t.test('populates req.user for a verified token that is NOT privileged', () => {
    config.keycloakEnabled = true;

    t.mock.method(jwt, 'decode', () => ({ header: { kid: 'key-id' } }));
    t.mock.method(jwt, 'verify', (token, getKey, options, callback) => {
      callback(null, {
        preferred_username: 'scoped-user',
        realm_access: { roles: ['compliance', 'project:207'] }
      });
    });

    const req = {
      header: (name) => (name === 'Authorization' ? 'Bearer mock-token' : null)
    };
    let nextCalled = false;
    const next = () => {
      nextCalled = true;
    };

    passiveAuthMiddleware(req, {}, next);

    assert.ok(nextCalled);
    assert.ok(req.user, 'a verified non-privileged token must still populate req.user');
    assert.strictEqual(req.user.preferred_username, 'scoped-user');
    assert.deepStrictEqual(req.user.realm_access.roles, ['compliance', 'project:207']);
  });

  // The payoff, end to end: a populated req.user is only useful if it reaches the ACL. This is the
  // seam that was dead — `project:` roles did nothing at all.
  await t.test('a non-privileged token reaches the ACL as a team grant', () => {
    config.keycloakEnabled = true;

    t.mock.method(jwt, 'decode', () => ({ header: { kid: 'key-id' } }));
    t.mock.method(jwt, 'verify', (token, getKey, options, callback) => {
      callback(null, { realm_access: { roles: ['compliance', 'project:207'] } });
    });

    const req = {
      header: (name) => (name === 'Authorization' ? 'Bearer mock-token' : null)
    };
    passiveAuthMiddleware(req, {}, () => {});

    const access = resolveAccess(req);
    // A realm project role GRANTS a team. It never restricts, so this caller is not scoped.
    assert.strictEqual(access.tier, TIER.PUBLIC);
    assert.strictEqual(access.projectScope, null);
    assert.deepStrictEqual(access.teams, ['207']);
    // `project:207` is the team dimension; it must NOT leak into the role list.
    assert.ok(access.roles.includes('compliance'));
    assert.ok(!access.roles.some(r => r.startsWith('project:')));

    const { filter, empty } = filterFor(access);
    assert.strictEqual(empty, false);
    assert.match(filter, /read\/any\(r: search\.in\(r, 'public,compliance', ','\)\)/);
    assert.match(filter, / or \(read\/any\(r: r eq 'team'\) and search\.in\(projectId, '207', ','\)\)/);
  });

  await t.test('calls next() without user when Bearer token decoding fails', () => {
    config.keycloakEnabled = false;

    t.mock.method(jwt, 'decode', () => {
      throw new Error('Invalid token format');
    });

    const req = {
      header: (name) => {
        if (name === 'Authorization') return 'Bearer bad-token';
        return null;
      }
    };

    let nextCalled = false;
    const next = () => {
      nextCalled = true;
    };
    const res = {};

    passiveAuthMiddleware(req, res, next);

    assert.ok(nextCalled);
    assert.strictEqual(req.user, undefined);
  });
  // Native kind routes: a token that fails verification is a 401 the client can refresh on, not a
  // public page under a 200 that looks like missing data.
  await t.test('strict: an expired Bearer answers 401 and never reaches the handler', () => {
    config.keycloakEnabled = true;
    t.mock.method(jwt, 'decode', () => ({ header: { kid: 'key-id' } }));
    t.mock.method(jwt, 'verify', (token, getKey, options, callback) => callback(new Error('jwt expired')));

    const req = { header: (name) => (name === 'Authorization' ? 'Bearer expired-token' : null) };
    const res = makeRes('req-1');
    let nextCalled = false;

    passiveAuthMiddleware.strict(req, res, () => { nextCalled = true; });

    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 401);
    assert.match(JSON.parse(res.body).error, /JWT verification failed/);
  });

  await t.test('a rejected credential on suggest logs the path, not the typed prefix', () => {
    config.keycloakEnabled = true;
    t.mock.method(jwt, 'decode', () => ({ header: { kid: 'key-id' } }));
    t.mock.method(jwt, 'verify', (token, getKey, options, callback) => callback(new Error('jwt expired')));
    const warn = t.mock.method(logger, 'warn', () => {});

    const req = {
      method: 'GET',
      originalUrl: '/api/suggest?kind=projects&q=secret',
      header: (name) => (name === 'Authorization' ? 'Bearer expired-token' : null)
    };
    passiveAuthMiddleware.strict(req, makeRes('req-3'), () => {});

    const lines = warn.mock.calls.map(call => JSON.stringify(call.arguments));
    assert.ok(lines.some(line => line.includes('Rejected credential on GET /api/suggest (')), lines.join('\n'));
    assert.ok(!lines.some(line => /q=|secret/.test(line)), lines.join('\n'));
  });

  await t.test('a key lookup outage is not served the anonymous view', async () => {
    const { plaintext } = generateKey(config.environmentName);
    t.mock.method(apiKeys, 'getById', async () => { throw Object.assign(new Error('busy'), { code: 429 }); });
    t.mock.method(logger, 'error', () => {});
    t.mock.method(logger, 'warn', () => {});
    const req = { header: (name) => (name === 'X-Api-Key' ? plaintext : null) };
    const res = makeRes('req-outage');
    let nextCalled = false;

    passiveAuthMiddleware(req, res, () => { nextCalled = true; });
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 503);
  });

  await t.test('a key id Cosmos could never store reads the anonymous view, not a 503', async () => {
    t.mock.method(apiKeys, 'getById', async () => { throw new Error('Illegal characters in Resource ID'); });
    t.mock.method(logger, 'warn', () => {});
    for (const keyId of ['a#b', ' ', '\t', '.', '..', ' ']) {
      const key = `demi_${config.environmentName}_${keyId}_x`;
      const req = { header: (name) => (name === 'X-Api-Key' ? key : null) };
      const res = makeRes('req-illegal-id');
      let nextCalled = false;

      passiveAuthMiddleware(req, res, () => { nextCalled = true; });
      await new Promise(resolve => setImmediate(resolve));

      assert.strictEqual(nextCalled, true, JSON.stringify(keyId));
      assert.notStrictEqual(res.statusCode, 503, JSON.stringify(keyId));
      assert.strictEqual(req.user, undefined, JSON.stringify(keyId));
    }
    assert.strictEqual(apiKeys.getById.mock.callCount(), 0);
  });

  // Real jwt.verify and getKey; only the JWKS fetch is faked. An unknown kid is a bad token (401,
  // anonymous on passiveAuth); a key set that cannot be fetched is an outage the client retries.
  const { privateKey: signingKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const tokenWithKid = (kid) =>
    jwt.sign({ preferred_username: 'kid-user' }, signingKey, { algorithm: 'RS256', keyid: kid, issuer: config.ssoIssuer });
  const jwksAnswers = (t, reply) => t.mock.method(https, 'request', (options, onResponse) => {
    const request = new EventEmitter();
    request.destroy = () => {};
    request.end = () => {
      setImmediate(() => reply(request, onResponse));
      return request;
    };
    return request;
  });
  const jwksDown = (request) => request.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
  const jwksWithoutKid = (request, onResponse) => {
    const response = Readable.from([JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'real-kid' }] })]);
    response.statusCode = 200;
    onResponse(response);
  };
  /** Resolves once the middleware either calls next() or answers. */
  const settle = (middleware, token) => new Promise((resolve) => {
    const req = { header: (name) => (name === 'Authorization' ? `Bearer ${token}` : null) };
    const res = makeRes('req-jwks');
    res._done = () => resolve({ res, req, nextCalled: false });
    middleware(req, res, () => resolve({ res, req, nextCalled: true }));
  });

  for (const [name, middleware] of [['passiveAuth', passiveAuthMiddleware], ['strict', passiveAuthMiddleware.strict]]) {
    await t.test(`${name}: a JWKS fetch failure answers 503, not 401 or the anonymous view`, async (t) => {
      config.keycloakEnabled = true;
      jwksAnswers(t, jwksDown);
      t.mock.method(logger, 'warn', () => {});
      t.mock.method(logger, 'error', () => {});

      const { res, nextCalled } = await settle(middleware, tokenWithKid(`outage-kid-${name}`));

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(res.statusCode, 503);
      assert.match(JSON.parse(res.body).error, /Retry/);
    });
  }

  await t.test('strict: a well-formed token with an unknown kid answers 401', async (t) => {
    config.keycloakEnabled = true;
    jwksAnswers(t, jwksWithoutKid);
    t.mock.method(logger, 'warn', () => {});

    const { res, nextCalled } = await settle(passiveAuthMiddleware.strict, tokenWithKid('made-up-kid-strict'));

    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 401);
  });

  await t.test('passiveAuth: a well-formed token with an unknown kid reads the anonymous view', async (t) => {
    config.keycloakEnabled = true;
    jwksAnswers(t, jwksWithoutKid);
    t.mock.method(logger, 'warn', () => {});

    const { req, nextCalled } = await settle(passiveAuthMiddleware, tokenWithKid('made-up-kid-passive'));

    assert.strictEqual(nextCalled, true);
    assert.strictEqual(req.user, undefined);
  });

  // Spends the shared 30-a-minute JWKS fetch limit, so it runs after every other JWKS test here.
  await t.test('strict: a flood of unknown kids past the fetch limit never answers 503', async (t) => {
    config.keycloakEnabled = true;
    jwksAnswers(t, jwksWithoutKid);
    t.mock.method(logger, 'warn', () => {});
    t.mock.method(logger, 'error', () => {});

    // One after another: the limiter refuses at once only when the minute's count is spent, while
    // concurrent calls queue on its bucket and never trip it.
    const statuses = new Set();
    for (let i = 0; i < 35; i++) {
      statuses.add((await settle(passiveAuthMiddleware.strict, tokenWithKid(`flood-kid-${i}`))).res.statusCode);
    }

    assert.deepStrictEqual([...statuses], [401]);
  });

  await t.test('strict: no credential still continues as anonymous', () => {
    const req = { header: () => null };
    let nextCalled = false;

    passiveAuthMiddleware.strict(req, makeRes('req-2'), () => { nextCalled = true; });

    assert.ok(nextCalled);
    assert.strictEqual(req.user, undefined);
  });
});
