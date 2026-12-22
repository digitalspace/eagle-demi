'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const { isIdirSignIn } = require('../../src/helpers/idir');

const iss = 'https://keycloak.example.test/realms/sample';
const GUID = '00000000000000000000000000000001';

for (const [name, claims, expected] of [
  ['loginSource IDIR, in any case', { iss, loginSource: 'IDIR' }, true],
  ['identity_provider idir with no loginSource', { iss, identity_provider: 'idir' }, true],
  ['idir_user_guid with no loginSource and no identity_provider', { iss, idir_user_guid: GUID }, true],
  ['an identity_provider that is not idir, over an idir_user_guid', { iss, identity_provider: 'bceidbasic', idir_user_guid: GUID }, false],
  ['a loginSource that is not IDIR, over every other IDIR claim', { iss, loginSource: 'bceid', identity_provider: 'idir', idir_user_guid: GUID }, false],
  ['an empty loginSource, over an IDIR identity_provider', { iss, loginSource: '', identity_provider: 'idir' }, false],
  ['a loginSource listing several sources', { iss, loginSource: ['idir'], identity_provider: 'idir' }, false],
  ['an identity_provider that is not idir', { iss, identity_provider: 'bceidbasic' }, false],
  ['an empty idir_user_guid', { iss, idir_user_guid: ' ' }, false],
  ['only a preferred_username ending in @idir', { iss, preferred_username: 'sample@idir' }, false],
  ['no identity claim', { iss, sub: 's-1' }, false],
  ['IDIR claims with no issuer', { loginSource: 'idir', identity_provider: 'idir', idir_user_guid: GUID }, false],
  ['no caller', undefined, false]
]) {
  test(`${name}: ${expected ? 'an' : 'not an'} IDIR sign-in`, () => {
    assert.strictEqual(isIdirSignIn(claims), expected);
  });
}
