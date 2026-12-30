'use strict';

/**
 * The Update half of the project visibility cascade — `helpers/update-acl.setAclForProject`.
 * The rule itself (`deriveAcls`) is pinned in acl-cascade.test.js; this pins the query and patches.
 */

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const notifications = require('../../src/repositories/notifications');
const updateParent = require('../../src/helpers/update-parent');
const chunks = require('../../src/repositories/chunks');
const documents = require('../../src/repositories/documents');
const syncOut = require('../../src/sync-out');
const images = require('../../src/domain/update-images');
const staffUpdates = require('../../src/domain/updates');
const { mirrorFromEagle } = require('../../src/controllers/nosql/update');
const { setAclForProject } = require('../../src/helpers/update-acl');
const { ctxFor } = require('./domain-ctx');
const { engagementRaceStore } = require('./engagement-race-store');
const { fakeImages } = require('./update-images-store');
const { PROJECT_EAGLE_ID, PUBLIC_ACL, PRIVATE_ACL, SEALED_AT } = require('./eagle-mirror-fixtures');

// Spelled out, not built from readForLevel, so the assertion cannot agree with any helper output.
const PUBLIC_PARENT = ['staff', 'idir', 'public'];
const STAFF_PARENT = ['staff'];

/** Serve `rows` to the updates query and record every patch the bulk would send. */
function stub(t, rows, { notification = null } = {}) {
  const seen = { queries: [], ops: [] };
  t.mock.method(notifications, 'readForWrite', async () => notification);
  t.mock.method(cosmos, 'query', async (container, spec) => {
    seen.queries.push({ container, spec });
    return { items: rows };
  });
  t.mock.method(cosmos, 'bulkVerified', async (container, ops) => {
    seen.ops.push(...ops.map(op => ({ container, ...op })));
    return { succeeded: ops.length, failed: 0, statusCounts: {}, requestCharge: 0 };
  });
  return seen;
}

// Every patch also clears an announce the parent gate skipped: the parent moved, so it is due again.
const CLEARED = { '/notifySkippedAt': null, '/notifySkipReason': null };
const patched = (op) => Object.fromEntries(op.resourceBody.operations.map(o => [o.path, o.value]));

test('setAclForProject — updates follow their project', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test('publishing the project publishes an update the push had capped', async () => {
    const seen = stub(t, [{ id: 'u1', read: STAFF_PARENT, eagleRead: PUBLIC_ACL }]);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    const [{ spec }] = seen.queries;
    assert.match(spec.query, /WHERE c\.projectId = @projectId/);
    assert.deepStrictEqual(spec.parameters, [{ name: '@projectId', value: PROJECT_EAGLE_ID }]);
    assert.strictEqual(seen.ops.length, 1);
    assert.strictEqual(seen.ops[0].container, 'updates');
    // `updates` partitions on /id, so each patch names its own row as the partition.
    assert.strictEqual(seen.ops[0].partitionKey, 'u1');
    assert.deepStrictEqual(patched(seen.ops[0]), { '/read': PUBLIC_ACL, '/isPublished': true, ...CLEARED },
      'Eagle\'s own read, verbatim: the project no longer caps it');
  });

  await t.test('unpublishing the project takes a public update down with it', async () => {
    const seen = stub(t, [{ id: 'u1', read: PUBLIC_ACL, eagleRead: PUBLIC_ACL }]);

    await setAclForProject(PROJECT_EAGLE_ID, PRIVATE_ACL);

    assert.deepStrictEqual(patched(seen.ops[0]), { '/read': STAFF_PARENT, '/isPublished': false, ...CLEARED });
  });

  await t.test('an update Eagle keeps private stays private under a public project', async () => {
    const seen = stub(t, [{ id: 'u1', read: STAFF_PARENT, eagleRead: PRIVATE_ACL }]);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.strictEqual(patched(seen.ops[0])['/isPublished'], false);
  });

  await t.test('a raw Eagle read still carrying compliance is re-derived without it', async () => {
    // Rows pushed before the strip keep the raw read in sources.eagle.read.
    const seen = stub(t, [
      { id: 'u1', read: STAFF_PARENT, eagleRead: ['compliance', 'public'] },
      { id: 'u2', read: STAFF_PARENT, eagleRead: ['compliance'] }
    ]);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.deepStrictEqual(patched(seen.ops[0])['/read'], ['public']);
    assert.deepStrictEqual(patched(seen.ops[1])['/read'], ['sysadmin']);
  });

  await t.test('a sealed notification holding the id still cascades nothing', async () => {
    const seen = stub(t, [{ id: 'u1', read: PUBLIC_ACL, eagleRead: PUBLIC_ACL }],
      { notification: { id: PROJECT_EAGLE_ID, read: ['compliance'] } });

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.strictEqual(seen.ops.length, 0);
  });

  await t.test('an id a notification holds cascades nothing: its updates were never capped', async () => {
    const seen = stub(t, [{ id: 'u1', read: PUBLIC_ACL, eagleRead: PUBLIC_ACL }],
      { notification: { id: PROJECT_EAGLE_ID } });

    await setAclForProject(PROJECT_EAGLE_ID, PRIVATE_ACL);

    assert.strictEqual(seen.queries.length, 0);
    assert.strictEqual(seen.ops.length, 0);
  });

  await t.test('an Eagle read that is not a list derives [], never a level', async () => {
    const seen = stub(t, [{ id: 'u1', read: ['sysadmin'] }]);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.deepStrictEqual(patched(seen.ops[0]), { '/read': [], '/isPublished': false, ...CLEARED });
  });

  await t.test('[\'sysadmin\'] under a public project stays [\'sysadmin\'], nothing added', async () => {
    const seen = stub(t, [{ id: 'u1', read: STAFF_PARENT, eagleRead: ['sysadmin'] }]);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.deepStrictEqual(patched(seen.ops[0])['/read'], ['sysadmin']);
  });

  await t.test('an Update DEMI sealed keeps its seal', async () => {
    const seen = stub(t, [{ id: 'u1', read: ['compliance'], sealedAt: SEALED_AT, eagleRead: PUBLIC_ACL }]);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.strictEqual(seen.ops.length, 0);
    // Without the stamp in the projection every DEMI seal would read as Eagle's and be reopened.
    assert.match(seen.queries[0].spec.query, /\bc\.sealedAt\b/);
  });

  await t.test('an Update an Eagle push sealed is re-derived like any other', async () => {
    const seen = stub(t, [{ id: 'u1', read: ['compliance'], eagleRead: ['compliance', 'public'] }]);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.strictEqual(seen.ops.length, 1);
    assert.deepStrictEqual(patched(seen.ops[0]), { '/read': ['public'], '/isPublished': true, ...CLEARED });
  });

  await t.test('an update with no read follows the project both ways', async () => {
    // The mirror stores a missing Eagle read as null.
    const legacy = { id: 'u1', read: [], eagleRead: null, eagleActive: true };
    const seen = stub(t, [legacy, { ...legacy, id: 'u2', eagleStatus: 'draft' }, { ...legacy, id: 'u3', eagleActive: false },
      { ...legacy, id: 'u4', eagleStatus: 'archived' }]);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    // Without status and active in the projection the rule could never see a legacy row.
    assert.match(seen.queries[0].spec.query, /c\.sources\.eagle\.status AS eagleStatus/);
    assert.match(seen.queries[0].spec.query, /c\.sources\.eagle\.active AS eagleActive/);
    assert.deepStrictEqual(patched(seen.ops[0]), { '/read': PUBLIC_PARENT, '/isPublished': true, ...CLEARED });
    assert.deepStrictEqual(patched(seen.ops[1])['/read'], PUBLIC_PARENT, 'a draft follows too');
    assert.deepStrictEqual(patched(seen.ops[2])['/read'], [], 'an inactive row with no status does not');
    assert.deepStrictEqual(patched(seen.ops[3])['/read'], [], 'an archived row does not');

    t.mock.restoreAll();
    const again = stub(t, [legacy]);
    await setAclForProject(PROJECT_EAGLE_ID, PRIVATE_ACL);
    assert.deepStrictEqual(patched(again.ops[0]), { '/read': PRIVATE_ACL, '/isPublished': false, ...CLEARED });
  });

  await t.test('an update with no sources.eagle.read at all follows the project too', async () => {
    const seen = stub(t, [{ id: 'u1', read: [], eagleActive: true }]);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.deepStrictEqual(patched(seen.ops[0]), { '/read': PUBLIC_PARENT, '/isPublished': true, ...CLEARED });
  });

  await t.test('an update Eagle sent with read: [] and no status stays [] under a public project', async () => {
    // eagle-api's `$redact` pruned an empty read for an anonymous caller, so it is not legacy open.
    const seen = stub(t, [{ id: 'u1', read: [], eagleRead: [], eagleStatus: null, eagleActive: true }]);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.deepStrictEqual(patched(seen.ops[0]), { '/read': [], '/isPublished': false, ...CLEARED });
  });

  await t.test('a draft Eagle sent with read: [] follows the project', async () => {
    // eagle-api's `applyStatus` always sets a non-empty read, so `[]` beside a status is a legacy draft.
    const seen = stub(t, [{ id: 'u1', read: [], eagleRead: [], eagleStatus: 'draft', eagleActive: true }]);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.deepStrictEqual(patched(seen.ops[0]), { '/read': PUBLIC_PARENT, '/isPublished': true, ...CLEARED });
  });

  await t.test('a published update DEMI created reopens with its project, from sources.demi', async () => {
    const seen = stub(t, [{
      id: 'u1', read: ['staff', 'sysadmin'], sourceSystem: 'demi',
      demiRead: ['public', 'staff', 'sysadmin'], demiStatus: 'published'
    }]);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.strictEqual(patched(seen.ops[0])['/isPublished'], true);
    assert.ok(patched(seen.ops[0])['/read'].includes('staff'), 'not reset to an empty read');
  });

  await t.test('a published DEMI update opened by its project publishes its own private upload', async () => {
    const image = '5c1f7a3e9b1d2c0012370001';
    const row = {
      id: 'u1', read: ['staff', 'sysadmin'], sourceSystem: 'demi', demiRead: ['public', 'staff', 'sysadmin'],
      demiStatus: 'published', featuredImage: { document: image, alt: 'A creek' }
    };
    stub(t, [row]);
    t.mock.method(updateParent, 'readParent', async () => ({ id: 'p-1', kind: 'project', read: PUBLIC_PARENT }));
    const store = fakeImages(t, [{ id: image, level: 2, documentSource: 'UPDATE', projectId: 'p-1' }], { showing: [row] });

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.strictEqual(store.level(image), 4);
  });

  await t.test('one update whose images fail to publish does not stop the next', async () => {
    const row = {
      read: ['staff', 'sysadmin'], sourceSystem: 'demi', demiRead: ['public', 'staff', 'sysadmin'],
      demiStatus: 'published', featuredImage: { document: '5c1f7a3e9b1d2c0012370001', alt: 'A creek' }
    };
    stub(t, [{ ...row, id: 'u1' }, { ...row, id: 'u2' }]);
    t.mock.method(updateParent, 'readParent', async () => ({ id: 'p-1', kind: 'project', read: PUBLIC_PARENT }));
    const published = [];
    t.mock.method(images, 'publishFor', async (_ctx, update) => {
      published.push(update.id);
      if (published.length === 1) throw new Error('storage down');
      return [];
    });
    fakeImages(t, []);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.deepStrictEqual(published, ['u1', 'u2']);
  });

  await t.test('an update the project keeps private leaves its upload private', async () => {
    const image = '5c1f7a3e9b1d2c0012370001';
    stub(t, [{
      id: 'u1', read: ['staff', 'sysadmin'], sourceSystem: 'demi', demiRead: ['public', 'staff', 'sysadmin'],
      demiStatus: 'published', featuredImage: { document: image, alt: 'A creek' }
    }]);
    t.mock.method(updateParent, 'readParent', async () => ({ id: 'p-1', kind: 'project', read: PRIVATE_ACL }));
    const store = fakeImages(t, [{ id: image, level: 2, documentSource: 'UPDATE', projectId: 'p-1' }]);

    await setAclForProject(PROJECT_EAGLE_ID, PRIVATE_ACL);

    assert.strictEqual(store.level(image), 2);
  });

  await t.test('a project closed after its read leaves an opened update\'s upload private', async () => {
    const image = '5c1f7a3e9b1d2c0012370001';
    const row = {
      id: 'u1', read: ['staff', 'sysadmin'], sourceSystem: 'demi', demiRead: ['public', 'staff', 'sysadmin'],
      demiStatus: 'published', featuredImage: { document: image, alt: 'A creek' }
    };
    stub(t, [row]);
    t.mock.method(updateParent, 'readParent', async () => ({ id: 'p-1', kind: 'project', read: PUBLIC_PARENT }));
    const store = fakeImages(t, [{ id: image, level: 2, documentSource: 'UPDATE', projectId: 'p-1' }],
      { parentRead: PRIVATE_ACL, showing: [row] });

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.strictEqual(store.level(image), 2);
  });

  await t.test('a draft DEMI created stays staff-only under a public project', async () => {
    const seen = stub(t, [{
      id: 'u1', read: ['staff', 'sysadmin'], sourceSystem: 'demi', demiRead: ['staff', 'sysadmin'], demiStatus: 'draft'
    }]);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.deepStrictEqual(patched(seen.ops[0])['/read'], ['staff', 'sysadmin']);
  });

  await t.test('a post under the DEMI id that fails to patch is counted, though the Eagle id\'s all landed', async () => {
    stub(t, [{ id: 'u1', read: PUBLIC_ACL, eagleRead: PUBLIC_ACL }]);
    t.mock.method(cosmos, 'query', async (_container, { parameters: [{ value }] }) => (
      { items: [{ id: `under-${value}`, read: PUBLIC_ACL, eagleRead: PUBLIC_ACL }] }));
    t.mock.method(cosmos, 'bulkVerified', async (_container, [{ id }]) => (id === 'under-p-1'
      ? { succeeded: 0, failed: 1, failedIds: [id] } : { succeeded: 1, failed: 0 }));

    const { succeeded, failed, failedIds } = await setAclForProject(PROJECT_EAGLE_ID, PRIVATE_ACL, 'p-1');

    assert.deepStrictEqual({ succeeded, failed, failedIds }, { succeeded: 1, failed: 1, failedIds: ['under-p-1'] });
  });

  await t.test('a notification sharing the Eagle id keeps its posts; the project\'s own still follow it', async () => {
    const store = engagementRaceStore(t, [
      { container: 'notifications', id: PROJECT_EAGLE_ID, read: PUBLIC_ACL },
      ...[['u-note', PROJECT_EAGLE_ID], ['u-own', 'p-1']].map(([id, projectId]) => ({
        container: 'updates', id, projectId, read: PUBLIC_ACL, isPublished: true, sources: { eagle: { read: PUBLIC_ACL } }
      }))
    ]);

    await setAclForProject(PROJECT_EAGLE_ID, PRIVATE_ACL, 'p-1');

    assert.strictEqual(store.row('updates', 'u-note').isPublished, true);
    assert.strictEqual(store.row('updates', 'u-own').isPublished, false);
  });

  await t.test('an empty project ACL is refused rather than read as level 1', async () => {
    stub(t, []);
    await assert.rejects(setAclForProject(PROJECT_EAGLE_ID, []), TypeError);
  });
});

const IMAGE = '5c1f7a3e9b1d2c0012370001';
const OTHER_IMAGE = '5c1f7a3e9b1d2c0012370002';
const STAFF = ctxFor(['sysadmin']);

/** A project just opened over `rows`, which are still closed, with two private uploads. */
function openedProject(t, rows) {
  t.mock.method(syncOut, 'enqueueQuietly', async () => []);
  const store = engagementRaceStore(t, [
    { container: 'projects', id: 'p-1', eagleId: PROJECT_EAGLE_ID, read: PUBLIC_PARENT, isPublished: true },
    ...rows.map(row => ({ container: 'updates', projectId: PROJECT_EAGLE_ID, read: PRIVATE_ACL, isPublished: false, ...row }))
  ]);
  const upload = { level: 2, documentSource: 'UPDATE', projectId: 'p-1' };
  const uploads = fakeImages(t, [{ id: IMAGE, ...upload }, { id: OTHER_IMAGE, ...upload }], {
    // The rows the `listShowingDocuments` query matches.
    showing: () => store.rows('updates').filter(row => row.status === 'published' && row.read.includes('public'))
  });
  return { store, uploads, update: () => store.row('updates', 'u1') };
}

const published = (id) => ({
  id, sourceSystem: 'demi', status: 'published', active: true, featuredImage: { document: IMAGE, alt: 'A creek' },
  sources: { demi: { read: PUBLIC_ACL, status: 'published' } }
});

/** Run `writer` once, after the cascade's last check and just before the image write. */
function beforeImageWrite(t, writer) {
  const write = documents.setPublished;
  let ran = false;
  t.mock.method(documents, 'setPublished', async (...args) => {
    if (!ran) {
      ran = true;
      await writer();
    }
    return write(...args);
  });
}

const archive = () => staffUpdates.remove(STAFF, 'u1');

test('setAclForProject — another writer moves an update while its project opens', async (t) => {
  await t.test('an update with no status that a push closes before the patch stays closed', async (t) => {
    const { store, update } = openedProject(t, [{ id: 'u1', status: null, active: true, sources: { eagle: { read: PUBLIC_ACL } } }]);
    store.before('bulkVerified', 'updates', () =>
      mirrorFromEagle('u1', { _id: 'u1', project: PROJECT_EAGLE_ID, active: false, read: PRIVATE_ACL }));

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.deepStrictEqual(update().sources.eagle.read, PRIVATE_ACL, 'the push was stored');
    assert.strictEqual(update().status, null);
    assert.deepStrictEqual([update().read, update().isPublished], [PRIVATE_ACL, false]);
  });

  await t.test('an update archived before the patch: it stays closed and its image private', async (t) => {
    const { store, uploads, update } = openedProject(t, [published('u1')]);
    store.before('bulkVerified', 'updates', archive);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.strictEqual(update().status, 'archived');
    assert.strictEqual(update().isPublished, false);
    assert.strictEqual(uploads.level(IMAGE), 2);
  });

  await t.test('an update archived after the patch never has its image published', async (t) => {
    const { store, uploads, update } = openedProject(t, [published('u1')]);
    // The cascade's parent read, the first call after its patch.
    store.before('query', 'projects', archive);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.strictEqual(update().status, 'archived');
    assert.strictEqual(uploads.level(IMAGE), 2);
    assert.deepStrictEqual(uploads.copied, [], 'not published and closed again');
  });

  await t.test('an update archived just before the image write: the image ends private', async (t) => {
    const { uploads, update } = openedProject(t, [published('u1')]);
    beforeImageWrite(t, archive);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.strictEqual(update().status, 'archived');
    assert.ok(uploads.copied.includes(IMAGE), 'the image write landed after the archive');
    assert.strictEqual(uploads.level(IMAGE), 2);
  });

  await t.test('the same when the publish fails after the image write landed', async (t) => {
    const { uploads, update } = openedProject(t, [published('u1')]);
    beforeImageWrite(t, archive);
    const failing = t.mock.method(chunks, 'setAclForDocument', async () => ({ succeeded: 0, failed: 0 }));
    failing.mock.mockImplementationOnce(async () => { throw new Error('chunks down'); });

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.strictEqual(update().status, 'archived');
    assert.ok(uploads.copied.includes(IMAGE), 'the image write landed after the archive');
    assert.strictEqual(uploads.level(IMAGE), 2);
  });

  await t.test('an image another published update shows stays public', async (t) => {
    const { uploads, update } = openedProject(t, [published('u1'), published('u2')]);
    beforeImageWrite(t, archive);

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.strictEqual(update().status, 'archived');
    assert.strictEqual(uploads.level(IMAGE), 4);
  });

  await t.test('an image swapped before the patch is the one published', async (t) => {
    const { store, uploads, update } = openedProject(t, [published('u1')]);
    // A staff save that still saw the project closed, so it published no image itself.
    store.before('bulkVerified', 'updates', () =>
      cosmos.upsert('updates', { ...update(), featuredImage: { document: OTHER_IMAGE, alt: 'A bridge' } }));

    await setAclForProject(PROJECT_EAGLE_ID, PUBLIC_PARENT);

    assert.strictEqual(update().isPublished, true);
    assert.deepStrictEqual([uploads.level(IMAGE), uploads.level(OTHER_IMAGE)], [2, 4]);
  });
});
