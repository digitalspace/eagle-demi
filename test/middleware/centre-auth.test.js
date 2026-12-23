'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { mockRes } = require('../helpers/mock-res');
const config = require('../../src/config');
const { logger } = require('../../src/utils/logger');
const { centreSession, centreIngest } = require('../../src/middleware/centre-auth');

// Real signatures and real claim checks; only the JWKS lookup is swapped for this key pair.
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const realVerify = jwt.verify;

function token(claims, aud = 'demi-api') {
  return jwt.sign({ sub: 'f3a1', realm_access: { roles: [] }, ...claims }, privateKey,
    { algorithm: 'RS256', keyid: 'k1', issuer: config.ssoIssuer, audience: aud, expiresIn: 300 });
}

const IDIR = { azp: 'epic-submit', preferred_username: 'abc123@idir', identity_provider: 'idir' };
// Realm-local user: eagle-admin-console puts the first name in preferred_username, so only sub tells users apart.
const LOCAL = { azp: 'epic-submit', preferred_username: 'Automated', sub: 'b60d1a25-6386-4a5c-bb3c-263a81ff95aa' };

/** Resolves with `passed` true when the guard called next(), else with the answered status. */
function run(guard, headers) {
  return new Promise((resolve) => {
    const req = { header: (name) => headers[name] || null, body: {} };
    const res = mockRes();
    res.json = (body) => { res.body = body; resolve({ passed: false, status: res.statusCode, req }); return res; };
    guard(req, res, () => resolve({ passed: true, req }));
  });
}
const bearer = (t) => ({ Authorization: `Bearer ${t}` });

test('centre guards', async (t) => {
  const saved = {};
  const settings = {
    keycloakEnabled: true, ssoAudience: 'demi-api', centreEnabled: true, allowedClients: ['eagle-admin-console'],
    centreClients: ['epic-submit'], centreAudiences: ['epic-centre'], centreLocalUsers: []
  };
  let warnings;

  t.beforeEach(() => {
    for (const [k, v] of Object.entries(settings)) { saved[k] = config[k]; config[k] = v; }
    warnings = [];
    t.mock.method(logger, 'warn', (line) => { warnings.push(line); });
    t.mock.method(jwt, 'verify', (tok, getKey, options, callback) => realVerify(tok, publicKey, options, callback));
  });
  t.afterEach(() => {
    Object.assign(config, saved);
    t.mock.restoreAll();
  });

  await t.test('ingest admits an IDIR token from a listed client with an extra audience', async () => {
    const out = await run(centreIngest, bearer(token(IDIR, 'epic-centre')));
    assert.strictEqual(out.passed, true);
    assert.strictEqual(out.req.user.preferred_username, 'abc123@idir');
  });

  await t.test('ingest refuses a client not in DEMI_CENTRE_CLIENTS, with one reason line', async () => {
    const out = await run(centreIngest, bearer(token({ ...IDIR, azp: 'eagle-admin-console' })));
    assert.strictEqual(out.passed, false);
    assert.strictEqual(out.status, 401);
    assert.deepStrictEqual(warnings,
      ['[demi-api] centre centreIngest refused sub=f3a1 reason=azp-not-listed']);
  });

  await t.test('ingest refuses an audience that is not configured', async () => {
    const out = await run(centreIngest, bearer(token(IDIR, 'epic-other')));
    assert.strictEqual(out.status, 401);
    assert.match(warnings.join('\n'), /reason=audience$/);
  });

  await t.test('ingest refuses a non-IDIR token unless DEMI_CENTRE_LOCAL_USERS lists its sub', async () => {
    const refused = await run(centreIngest, bearer(token(LOCAL)));
    assert.strictEqual(refused.status, 403);
    assert.deepStrictEqual(warnings,
      [`[demi-api] centre centreIngest refused sub=${LOCAL.sub} reason=not-idir`]);

    config.centreLocalUsers = ['automated'];
    assert.strictEqual((await run(centreIngest, bearer(token(LOCAL)))).status, 403, 'a listed preferred_username is not enough');

    config.centreLocalUsers = [LOCAL.sub];
    assert.strictEqual((await run(centreIngest, bearer(token({ ...LOCAL, sub: LOCAL.sub.toUpperCase() })))).passed, true);
  });

  await t.test('an IDIR token without sub is refused', async () => {
    const out = await run(centreSession, bearer(token({ ...IDIR, azp: 'eagle-admin-console', sub: undefined })));
    assert.strictEqual(out.status, 403);
    assert.match(warnings.join('\n'), /refused sub=unknown reason=no-sub$/);
  });

  await t.test('loginSource IDIR alone counts as IDIR, in any case', async () => {
    const out = await run(centreIngest, bearer(token({ ...LOCAL, loginSource: 'IDIR' })));
    assert.strictEqual(out.passed, true);
  });

  await t.test('a non-IDIR loginSource or identity_provider is refused as not-idir', async () => {
    const out = await run(centreIngest, bearer(token({ ...LOCAL, loginSource: 'bceid', identity_provider: 'bceidbasic' })));
    assert.strictEqual(out.status, 403);
    assert.match(warnings.join('\n'), /reason=not-idir/);
  });

  await t.test('ingest answers 503 while DEMI_CENTRE_CLIENTS is empty', async () => {
    // Empty is permissive inside isAllowedClient, so it must never reach authenticate.
    config.centreClients = [];
    assert.strictEqual((await run(centreIngest, bearer(token(IDIR)))).status, 503);
  });

  await t.test('session admits a role-less IDIR token from a DEMI_ALLOWED_CLIENTS client', async () => {
    const out = await run(centreSession, bearer(token({ ...IDIR, azp: 'eagle-admin-console' })));
    assert.strictEqual(out.passed, true);
  });

  await t.test('session refuses a non-IDIR login whose first name ends in @idir, and logs no name', async () => {
    const out = await run(centreSession, bearer(token({ ...LOCAL, azp: 'eagle-admin-console', preferred_username: 'Pat@idir' })));
    assert.strictEqual(out.status, 403);
    assert.deepStrictEqual(warnings, [`[demi-api] centre centreSession refused sub=${LOCAL.sub} reason=not-idir`]);
  });

  await t.test('a listed local sub without an issuer is refused as not-idir', async () => {
    // Keycloak off takes claims unverified, the one way a sub without iss reaches the guard.
    config.keycloakEnabled = false;
    config.centreLocalUsers = [LOCAL.sub];
    const noIss = jwt.sign({ ...LOCAL, realm_access: { roles: [] } }, privateKey, { algorithm: 'RS256', keyid: 'k1' });
    const out = await run(centreSession, bearer(noIss));
    assert.strictEqual(out.status, 403);
    assert.deepStrictEqual(warnings,
      [`[demi-api] centre centreSession refused sub=${LOCAL.sub} reason=not-idir`]);
  });
});
