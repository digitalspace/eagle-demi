'use strict';

// A user delegation key the SDK can sign with: the SAS is a real HMAC over `value`, and the dates are
// Date objects because generateBlobSASQueryParameters calls toISOString() on them.

const { BlobServiceClient } = require('@azure/storage-blob');

function fakeDelegationKey(startsOn = new Date('2026-07-30T00:00:00Z'), expiresOn = new Date('2026-07-30T01:00:00Z')) {
  return {
    signedObjectId: '00000000-0000-0000-0000-000000000001',
    signedTenantId: '00000000-0000-0000-0000-000000000002',
    signedStartsOn: startsOn,
    signedExpiresOn: expiresOn,
    signedService: 'b',
    signedVersion: '2024-11-04',
    value: Buffer.from('not-a-real-key').toString('base64')
  };
}

/** Answers every key request with a key valid for the dates asked; `fetches` and `startsOn` record the requests. */
function stubDelegationKeys(t) {
  const seen = { fetches: 0, startsOn: [] };
  t.mock.method(BlobServiceClient.prototype, 'getUserDelegationKey', async (startsOn, expiresOn) => {
    seen.fetches++;
    seen.startsOn.push(startsOn);
    return fakeDelegationKey(startsOn, expiresOn);
  });
  return seen;
}

module.exports = { fakeDelegationKey, stubDelegationKeys };
