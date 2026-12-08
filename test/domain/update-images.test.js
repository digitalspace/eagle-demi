'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const documents = require('../../src/repositories/documents');
const chunks = require('../../src/repositories/chunks');
const updates = require('../../src/repositories/updates');
const aiSearch = require('../../src/search/ai-search');
const restampChunks = require('../../src/jobs/restamp-chunks');
const { resolveAccess, systemAccess, readForLevel } = require('../../src/helpers/access-sql');
const images = require('../../src/domain/update-images');
const { fakeImages } = require('../helpers/update-images-store');
const { documentChunksStore, chunkOf } = require('../helpers/document-chunks-store');

const PARENT = 'p-1';
const OWN = '5c1f7a3e9b1d2c0012370001';
const OTHER_PROJECT = '5c1f7a3e9b1d2c0012370002';
const NOT_UPLOADED = '5c1f7a3e9b1d2c0012370003';
const SECOND = '5c1f7a3e9b1d2c0012370004';
const UPLOAD = { documentSource: 'UPDATE', projectId: PARENT };

const req = { user: { sub: 'kc-1', preferred_username: 'idir-staff', realm_access: { roles: ['staff'] } }, headers: {} };
const CTX = { access: resolveAccess(req), req };
const showingAll = (ids, read = ['public', 'staff', 'sysadmin']) => ({ read, images: ids.map(document => ({ document, alt: 'x' })) });
const MESSAGE = { documentId: OWN, projectId: PARENT };

/** The OWN upload behind the real repositories, with a chunk per id, shown by no published update. */
function storedImage(t, level, chunkIds) {
  const row = { id: OWN, ...UPLOAD, read: readForLevel(level), ownRead: readForLevel(level) };
  const store = documentChunksStore(t, row, chunkIds.map(id => chunkOf(row, { id })));
  const messages = [];
  t.mock.method(updates, 'listShowingDocuments', async () => []);
  t.mock.method(aiSearch, 'writeAcls', async () => 1);
  t.mock.method(restampChunks, 'enabled', () => true);
  t.mock.method(restampChunks, 'enqueue', async (message) => { messages.push(message); });
  return { store, messages };
}

test('update image cascade', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test('publishFor publishes only private uploads of the same parent', async (t) => {
    const store = fakeImages(t, [
      { id: OWN, level: 2, ...UPLOAD },
      { id: OTHER_PROJECT, level: 2, ...UPLOAD, projectId: 'p-2' },
      { id: NOT_UPLOADED, level: 2, documentSource: 'PROJECT', projectId: PARENT }
    ]);
    const published = await images.publishFor(CTX, showingAll([OWN, OTHER_PROJECT, NOT_UPLOADED]), PARENT);
    assert.deepStrictEqual(published.map(doc => doc.id), [OWN]);
    assert.strictEqual(store.level(OWN), 4);
    assert.strictEqual(store.level(OTHER_PROJECT), 2);
    assert.strictEqual(store.level(NOT_UPLOADED), 2);
  });

  await t.test('publishFor leaves the images of an update its parent caps below public', async (t) => {
    const store = fakeImages(t, [{ id: OWN, level: 2, ...UPLOAD }]);
    const published = await images.publishFor(CTX, showingAll([OWN], ['staff', 'sysadmin']), PARENT);
    assert.deepStrictEqual(published, []);
    assert.strictEqual(store.level(OWN), 2);
    assert.deepStrictEqual(store.copied, [], 'search index and chunks untouched');
  });

  await t.test('a failed publish reverts what it published and throws', async (t) => {
    const store = fakeImages(t, [{ id: OWN, level: 2, ...UPLOAD }, { id: SECOND, level: 2, ...UPLOAD }],
      { failPublish: SECOND });
    await assert.rejects(images.publishFor(CTX, showingAll([OWN, SECOND]), PARENT), /patch failed/);
    assert.strictEqual(store.level(OWN), 2);
  });

  await t.test('publishFor leaves the images when the parent check says the parent closed', async (t) => {
    const store = fakeImages(t, [{ id: OWN, level: 2, ...UPLOAD }]);
    const published = await images.publishFor(CTX, showingAll([OWN]), PARENT, async () => false);
    assert.deepStrictEqual(published, []);
    assert.strictEqual(store.level(OWN), 2);
  });

  await t.test('an image written between its read and the move is skipped, the next still publishes', async (t) => {
    const store = fakeImages(t, [{ id: OWN, level: 2, ...UPLOAD }, { id: SECOND, level: 2, ...UPLOAD }]);
    // A closing cascade landing after the image read and before the move.
    const check = async () => { store.bump(OWN); return true; };
    const published = await images.publishFor(CTX, showingAll([OWN, SECOND]), PARENT, check);
    assert.deepStrictEqual(published.map(doc => doc.id), [SECOND]);
    assert.strictEqual(store.level(OWN), 2);
    assert.strictEqual(store.level(SECOND), 4);
  });

  await t.test('an image with text that its project closes mid-publish is flagged, queued and closed again', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { store, messages } = storedImage(t, 2, ['c0']);
    aiSearch.writeAcls.mock.mockImplementationOnce(async () => {
      await documents.setAclForProject(systemAccess(), PARENT, readForLevel(2));
      await restampChunks.run(MESSAGE);
      // The next mark has to be later than the stamp this walk left, or the repair skips the chunk.
      t.mock.timers.tick(1000);
    });

    const published = await images.publishFor(CTX, showingAll([OWN]), PARENT);

    assert.deepStrictEqual(published.map(doc => [doc.id, doc.read]), [[OWN, readForLevel(4)]]);
    assert.strictEqual(store.document.parentFieldsPending, true, 'public text under a closed image and nothing says so');
    assert.deepStrictEqual(messages, [MESSAGE]);
    await restampChunks.run(messages[0]);
    assert.deepStrictEqual([store.chunks[0].read, store.document.parentFieldsPending], [readForLevel(2), false]);
  });

  await t.test('a chunk write that fails still fails the publish, and leaves the image queued', async (t) => {
    const { store, messages } = storedImage(t, 2, ['c0']);
    t.mock.method(chunks, 'setAclForDocument', async () => { throw new Error('bulk failed'); });

    await assert.rejects(images.publishFor(CTX, showingAll([OWN]), PARENT), /bulk failed/);

    assert.strictEqual(store.document.parentFieldsPending, true);
    assert.deepStrictEqual(messages[0], MESSAGE);
  });

  await t.test('an image with no text is moved with one write and nothing queued', async (t) => {
    const { store, messages } = storedImage(t, 4, []);

    await images.release(CTX, [OWN], 'u-1');

    assert.deepStrictEqual([store.document.read, store.patches, messages], [readForLevel(2), 1, []]);
  });

  await t.test('release unpublishes an upload no published update shows', async (t) => {
    const store = fakeImages(t, [{ id: OWN, level: 4, ...UPLOAD }]);
    await images.release(CTX, [OWN], 'u-1');
    assert.strictEqual(store.level(OWN), 2);
  });

  await t.test('release keeps an upload another published update still shows', async (t) => {
    const store = fakeImages(t, [{ id: OWN, level: 4, ...UPLOAD }], { showing: [showingAll([OWN])] });
    await images.release(CTX, [OWN], 'u-1');
    assert.strictEqual(store.level(OWN), 4);
  });

  await t.test('release leaves a document that was not uploaded from the Update form', async (t) => {
    const store = fakeImages(t, [{ id: NOT_UPLOADED, level: 4, documentSource: 'PROJECT', projectId: PARENT }]);
    await images.release(CTX, [NOT_UPLOADED], 'u-1');
    assert.strictEqual(store.level(NOT_UPLOADED), 4);
  });

  await t.test('release publishes back an upload a published update started showing meanwhile', async (t) => {
    const store = fakeImages(t, [{ id: OWN, level: 4, ...UPLOAD }],
      { showing: (call) => (call === 1 ? [] : [showingAll([OWN])]) });
    await images.release(CTX, [OWN], 'u-1');
    assert.strictEqual(store.level(OWN), 4);
  });

  await t.test('release never throws: the update change already stands', async (t) => {
    fakeImages(t, [{ id: OWN, level: 4, ...UPLOAD }], { showing: () => { throw new Error('query failed'); } });
    await assert.doesNotReject(images.release(CTX, [OWN], 'u-1'));
  });
});
