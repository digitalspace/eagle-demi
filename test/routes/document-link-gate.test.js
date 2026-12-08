'use strict';

// Under a notification the caller cannot read, the file link alone opens a public document. The real
// routes, controllers and document repository run over a fake Cosmos.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const { Readable } = require('stream');

const cosmos = require('../../src/db/cosmos-nosql');
const storage = require('../../src/storage');
const notify = require('../../src/services/notify');
const updates = require('../../src/repositories/updates');
const { forgetParents } = require('../../src/repositories/parent-gate');
const { announce } = require('../../src/domain/update-announce');
const { useConfig } = require('../helpers/use-config');
const { withServer } = require('../helpers/with-server');
const { BYTES, STAT } = require('../helpers/download-stream');

// Hidden from staff too: the chunk route lets in no caller below staff.
const NOTIFICATION = { id: 'n1', read: ['sysadmin'] };
const FILE = { projectId: 'n1', s3Key: 'etl/n1/report.pdf', mimeType: 'application/pdf', displayName: 'Report' };
const PUBLIC_DOC = { ...FILE, id: 'd-public', read: ['staff', 'idir', 'public'], isPublished: true };
const IDIR_DOC = { ...FILE, id: 'd-idir', read: ['staff', 'idir'], ownRead: ['staff', 'idir', 'public'], isPublished: false };
const DOCS = [PUBLIC_DOC, IDIR_DOC, { ...PUBLIC_DOC, id: 'd-image', mimeType: 'image/png' }];

const bearer = claims => ({ authorization: `Bearer ${jwt.sign({ sub: 'kc-1', ...claims }, 'suite-only')}` });
// Level 3 comes from the identity provider claim, never from a realm role.
const IDIR = bearer({ identity_provider: 'idir', realm_access: { roles: [] } });
const STAFF = bearer({ realm_access: { roles: ['staff'] } });

/** The id query as Cosmos answers it: `read` must hold a bound role. A privileged query binds none. */
function admitted(spec) {
  const id = spec.parameters.find(p => p.name === '@id')?.value;
  const roles = spec.parameters.filter(p => /^@role\d+$/.test(p.name)).map(p => p.value);
  return DOCS.find(doc => doc.id === id && (!roles.length || doc.read.some(role => roles.includes(role))));
}

function world(t) {
  forgetParents();
  t.after(() => forgetParents());
  useConfig(t, { keycloakEnabled: false });
  t.mock.method(cosmos, 'query', async container => ({ items: container === 'notifications' ? [NOTIFICATION] : [] }));
  t.mock.method(cosmos, 'queryFirst', async (container, spec) =>
    (container === 'documents' ? structuredClone(admitted(spec)) ?? null : null));
  t.mock.method(cosmos, 'readItem', async (container, id) =>
    (container === 'documents' ? structuredClone(DOCS.find(doc => doc.id === id)) ?? null : null));
  t.mock.method(storage, 'getDownloadUrl', async () => 'https://store.example/signed');
  t.mock.method(storage, 'statObject', async () => STAT);
  t.mock.method(storage, 'getObjectStream', async (_key, { offset, length }) =>
    Readable.from([BYTES.subarray(offset, offset + length)]));
}

async function call(path, init) {
  let answer;
  await withServer(async (request) => {
    const res = await request(`/api${path}`, init);
    answer = { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
  });
  return answer;
}

const json = answer => JSON.parse(answer.bytes.toString());

test('an anonymous GET by id alone opens a public document', async (t) => {
  world(t);
  const answer = await call('/documents/d-public/download');
  assert.strictEqual(answer.status, 200);
  assert.strictEqual(json(answer).url, 'https://store.example/signed');
});

test('an anonymous GET naming the parent opens it too', async (t) => {
  world(t);
  assert.strictEqual((await call('/documents/d-public/download?project=n1')).status, 200);
});

test('an anonymous HEAD opens it', async (t) => {
  world(t);
  assert.strictEqual((await call('/documents/d-public/download', { method: 'HEAD' })).status, 200);
});

test('an anonymous inline view gets its bytes', async (t) => {
  world(t);
  const answer = await call('/documents/d-public/download?inline=1');
  assert.strictEqual(answer.status, 200);
  assert.deepStrictEqual(answer.bytes, BYTES);
});

test('an anonymous download of a document that is not public is a 404', async (t) => {
  world(t);
  assert.strictEqual((await call('/documents/d-idir/download')).status, 404, 'by id alone');
  assert.strictEqual((await call('/documents/d-idir/download?project=n1')).status, 404, 'naming the parent');
});

test('an idir caller without staff cannot download a level 3 document, though its own read admits them', async (t) => {
  world(t);
  assert.strictEqual((await call('/documents/d-idir/download', { headers: IDIR })).status, 404, 'by id alone');
  assert.strictEqual((await call('/documents/d-idir/download?project=n1', { headers: IDIR })).status, 404, 'naming the parent');
});

test('the public document stays hidden on its detail and chunk routes', async (t) => {
  world(t);
  assert.strictEqual((await call('/documents/d-public')).status, 404, 'detail');
  assert.strictEqual((await call('/documents/d-public/chunks', { headers: STAFF })).status, 404, 'chunks');
});

test('an anonymous bulk download of the one public document gives no file', async (t) => {
  world(t);
  const answer = await call('/bulk-downloads', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ documentIds: ['d-public'] })
  });
  assert.strictEqual(answer.status, 404);
  assert.strictEqual(storage.getDownloadUrl.mock.callCount(), 0, 'no link is signed');
});

test('an update email keeps the public image its reader can open', async (t) => {
  world(t);
  const update = {
    id: 'u1', isPublished: true, status: 'published', publishDate: '2026-08-02T11:00:00.000Z',
    featuredImage: { document: 'd-image', alt: 'The site' }
  };
  t.mock.method(notify, 'configured', () => true);
  t.mock.method(updates, 'claimForNotify', async () => ({ ...update, notifyAttempts: 1 }));
  t.mock.method(updates, 'markNotify', async () => {});
  const sent = t.mock.method(notify, 'updatePublished', async () => notify.OUTCOME.SENT);

  await announce(update, null, '2026-08-02T12:00:00.000Z');

  assert.strictEqual(sent.mock.callCount(), 1, 'the email went out');
  assert.strictEqual(sent.mock.calls[0].arguments[2]?.document, 'd-image');
});
