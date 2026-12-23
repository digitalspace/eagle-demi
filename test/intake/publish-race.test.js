'use strict';

/**
 * A release and its publish step against another writer. The handler, intake store, repositories, staff routes and
 * project cascade are real, over an in-memory Cosmos that moves `_etag` on every write and honours it.
 */

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const aiSearch = require('../../src/search/ai-search');
const audit = require('../../src/utils/audit');
const chunks = require('../../src/repositories/chunks');
const documents = require('../../src/repositories/documents');
const extraction = require('../../src/extraction/enqueue');
const store = require('../../src/intake/store');
const syncOut = require('../../src/sync-out');
const updateAcl = require('../../src/helpers/update-acl');
const controller = require('../../src/controllers/nosql/document');
const { applyScanResult } = require('../../src/intake/handler');
const { cascadeProjectVisibility } = require('../../src/domain/project-cascade');
const { readForLevel } = require('../../src/helpers/access-sql');
const { mockRes } = require('../helpers/mock-res');
const { setIntakeEnv, fakeAccount, fakeNrs, recordLogs } = require('./fakes');

const DOC = '6f1c2a9e-0b4d-4c55-9a51-3b7e2f8d9c10';
const PROJECT = '207';
const ETAG = '"0x8DCB0000000001"';
const SYSADMIN = { sub: 's', preferred_username: 's', realm_access: { roles: ['sysadmin'] } };

const refused = () => Object.assign(new Error('precondition failed'), { code: 412 });
const CONDITIONS = {
  "FROM c WHERE c.scanStatus = 'pending'": row => row.scanStatus === 'pending',
  "FROM c WHERE c.scanStatus = 'clean'": row => row.scanStatus === 'clean'
};
const holds = (condition, row) => (CONDITIONS[condition] || (r => r.isDeleted !== true))(row);

/**
 * Rows by container and id. `hooks.beforeFind` runs as the intake store is about to read the row, the other
 * hooks as that patch is about to land: the release's file details, its status, and a public `read`.
 */
function etagCosmos(t, hooks) {
  const rows = { projects: new Map(), documents: new Map() };
  let revision = 0;
  const get = (container, id) => structuredClone(rows[container]?.get(String(id)) ?? null);
  const put = (container, row) => {
    rows[container].set(String(row.id), { ...structuredClone(row), _etag: `"${++revision}"` });
    return get(container, row.id);
  };
  const patch = (container, id, operations, condition, etag) => {
    const row = get(container, id);
    if ((etag && etag !== row._etag) || (condition && !holds(condition, row))) throw refused();
    for (const { op, path, value } of operations) {
      row[path.slice(1)] = op === 'incr' ? (row[path.slice(1)] || 0) + value : value;
    }
    return put(container, row);
  };
  const hookFor = (operations) => {
    const value = path => operations.find(o => o.path === path)?.value;
    if (value('/fileSize') !== undefined) return hooks.beforeDetails;
    if (value('/scanStatus') === 'clean') return hooks.beforeStatus;
    return value('/read')?.includes('public') ? hooks.beforePublish : null;
  };

  t.mock.method(cosmos, 'readItem', async (container, id) => get(container, id));
  t.mock.method(cosmos, 'queryFirst', async (container, spec) => {
    await hooks.beforeFind?.(get(container, DOC));
    return get(container, spec.parameters.find(p => p.name === '@id').value);
  });
  t.mock.method(cosmos, 'query', async container => ({
    items: container === 'documents' ? [...rows.documents.keys()].map(id => get('documents', id)) : []
  }));
  t.mock.method(cosmos, 'upsert', async (container, item, { etag } = {}) => {
    if (etag && etag !== get(container, item.id)._etag) throw refused();
    return put(container, item);
  });
  t.mock.method(cosmos, 'patch', async (container, id, _pk, operations, condition, etag) => {
    await hookFor(operations)?.();
    return patch(container, id, operations, condition, etag);
  });
  const bulkVerified = cosmos.bulkVerified;
  t.mock.method(cosmos, 'bulkVerified', (container, operations) => bulkVerified(container, operations, {
    bulkFn: async ops => ops.map((op) => {
      patch(container, op.id, op.resourceBody.operations, op.resourceBody.condition, op.ifMatch);
      return { statusCode: 200 };
    })
  }));
  return { get, put };
}

/** A public project and one scanned upload, to release at `level` and then publish unless told not to. */
function setup(t, level = 3, publishOnRelease = true) {
  setIntakeEnv(t);
  recordLogs(t);
  const hooks = {};
  const db = etagCosmos(t, hooks);
  db.put('projects', { id: PROJECT, read: readForLevel(4), isPublished: true });
  db.put('documents', {
    id: DOC, projectId: PROJECT, sourceSystem: 'demi', scanStatus: 'pending', read: [], isPublished: false,
    isDeleted: false, fileExt: 'pdf', requestedRead: readForLevel(level), publishOnRelease
  });
  t.mock.method(aiSearch, 'writeAcls', async () => {});
  t.mock.method(chunks, 'setAclForDocument', async () => ({ succeeded: 0, failed: 0 }));
  t.mock.method(updateAcl, 'setAclForProject', async () => ({ succeeded: 0, failed: 0 }));
  t.mock.method(syncOut, 'enqueueQuietly', async () => []);
  const audits = t.mock.method(audit, 'auditEvent', () => {});
  const extracted = t.mock.method(extraction, 'enqueueExtraction', async () => true);
  const account = fakeAccount({ [DOC]: { bytes: Buffer.from('%PDF-1.7'), etag: ETAG, contentType: 'application/pdf' } });
  const nrs = fakeNrs();

  return {
    db, hooks, account, nrs, extracted,
    row: () => db.get('documents', DOC),
    publishAudits: () => audits.mock.calls.filter(c => c.arguments[1].detail.reason === 'publish on upload').length,
    release: () => applyScanResult(db.get('documents', DOC),
      { result: 'No threats found', scannedAt: '2026-10-14T18:00:00.000Z', eTag: ETAG, malwareNames: [] },
      { store, blobs: account.blobs, nrs })
  };
}

/** Run `write` once, at the named hook. */
function once(name, hooks, write) {
  hooks[name] = async () => {
    hooks[name] = null;
    await write();
  };
}

const oncePublishing = (hooks, write) => once('beforePublish', hooks, write);

/** Run `write` once, after the row is released and before it is read again. */
function onceReleased(hooks, write) {
  hooks.beforeFind = async (row) => {
    if (row.scanStatus !== 'clean') return;
    hooks.beforeFind = null;
    await write();
  };
}

/** Save the project at `level` and run its whole cascade. */
async function moveProject({ db }, level) {
  const acl = { read: readForLevel(level), isPublished: level === 4 };
  db.put('projects', { ...db.get('projects', PROJECT), ...acl });
  assert.strictEqual(await cascadeProjectVisibility(PROJECT, acl, null), null);
}

const closeProject = world => moveProject(world, 2);

async function staff(handler, body) {
  const res = mockRes();
  await controller[handler]({ user: SYSADMIN, params: { id: DOC }, query: { project: PROJECT }, body, headers: {} }, res);
  assert.strictEqual(res.statusCode, 200);
}

const closeDocument = () => staff('setLevel', { level: 2, reason: 'takedown' });

const RELEASE_GAPS = [
  ['an upload', 'beforeDetails', false],
  ['an upload to publish', 'beforeDetails', true],
  ['an upload between its two release patches', 'beforeStatus', false]
];

for (const [what, gap, publishOnRelease] of RELEASE_GAPS) {
  test(`a project that closes during the release of ${what} caps it, and gives its level back on reopening`, async (t) => {
    const world = setup(t, 3, publishOnRelease);
    once(gap, world.hooks, () => closeProject(world));

    assert.strictEqual(await world.release(), 'clean');

    assert.deepStrictEqual(world.row().read, readForLevel(2));
    assert.deepStrictEqual(world.extracted.mock.calls.map(c => c.arguments[0].read), [readForLevel(2)]);
    await moveProject(world, 4);
    assert.deepStrictEqual(world.row().read, readForLevel(3));
  });
}

test('an upload whose project closed and reopened while it waited keeps its level through the next cascade', async (t) => {
  const world = setup(t, 3, false);
  await closeProject(world);
  await moveProject(world, 4);

  await world.release();
  await moveProject(world, 4);

  assert.deepStrictEqual(world.row().read, readForLevel(3));
});

test('an upload another writer rejects during its release stays rejected', async (t) => {
  const world = setup(t);
  once('beforeDetails', world.hooks, () => store.settle(world.row(), { scanStatus: 'rejected', read: [] }));

  assert.strictEqual(await world.release(), 'raced');

  assert.strictEqual(world.row().scanStatus, 'rejected');
  assert.deepStrictEqual(world.row().read, []);
});

test('a release that loses every try stops after three, stays pending, and the next run releases it', async (t) => {
  const world = setup(t, 3, false);
  let tries = 0;
  world.hooks.beforeStatus = () => world.db.put('documents', { ...world.row(), touched: ++tries });

  await assert.rejects(world.release(), /changed on every try/);

  assert.strictEqual(tries, 3);
  assert.strictEqual(world.row().scanStatus, 'pending');
  assert.ok(world.account.containers.incoming.has(DOC));
  world.hooks.beforeStatus = null;
  assert.strictEqual(await world.release(), 'clean');
  assert.deepStrictEqual(world.row().read, readForLevel(3));
});

const GAPS = [['as the publish lands', oncePublishing], ['before the released row is read again', onceReleased]];

for (const [when, during] of GAPS) {
  test(`a project that closes ${when} keeps the document closed and says why`, async (t) => {
    const world = setup(t);
    during(world.hooks, () => closeProject(world));

    await world.release();

    const row = world.row();
    assert.deepStrictEqual(row.read, readForLevel(2));
    assert.strictEqual(row.isPublished, false);
    assert.strictEqual(row.publishRefused, 'project-not-public');
    assert.strictEqual(world.publishAudits(), 0);
  });

  test(`a document staff close ${when} stays closed`, async (t) => {
    const world = setup(t);
    during(world.hooks, closeDocument);

    await world.release();

    const row = world.row();
    assert.deepStrictEqual([row.read, row.ownRead], [readForLevel(2), readForLevel(2)]);
    assert.strictEqual(world.publishAudits(), 0);
  });
}

test('a document staff reject at the level it was released at is not published', async (t) => {
  const world = setup(t, 2);
  oncePublishing(world.hooks, () => staff('setLevel', { level: 2, reason: 'Unpublished in eagle-admin' }));

  await world.release();

  assert.deepStrictEqual(world.row().read, readForLevel(2));
  assert.strictEqual(world.row().eaoStatus, 'Rejected');
});

test('a document staff delete as the publish lands stays deleted and closed', async (t) => {
  const world = setup(t, 2);
  oncePublishing(world.hooks, () => staff('deleteDocument', {}));

  await world.release();

  assert.strictEqual(world.row().isDeleted, true);
  assert.deepStrictEqual(world.row().read, readForLevel(2));
});

test('an image its Update published and then took back as the publish lands stays private', async (t) => {
  const world = setup(t);
  oncePublishing(world.hooks, async () => {
    await documents.setPublished(DOC, PROJECT, 4);
    await documents.setPublished(DOC, PROJECT, 2, { levelHeldAt: documents.levelHoldAfter(world.row(), 2, null) });
  });

  await world.release();

  assert.deepStrictEqual(world.row().read, readForLevel(2));
});

test('a rename as the publish lands is kept and the document is still published', async (t) => {
  const world = setup(t);
  oncePublishing(world.hooks, () => world.db.put('documents', { ...world.row(), displayName: 'Renamed' }));

  await world.release();

  const row = world.row();
  assert.strictEqual(row.displayName, 'Renamed');
  assert.deepStrictEqual(row.read, readForLevel(4));
  assert.strictEqual(world.publishAudits(), 1);
});

test('a publish that loses every try stops after three and leaves the upload released', async (t) => {
  const world = setup(t);
  let tries = 0;
  world.hooks.beforePublish = () => world.db.put('documents', { ...world.row(), touched: ++tries });

  const outcome = await world.release();

  const row = world.row();
  assert.strictEqual(tries, 3);
  assert.strictEqual(outcome, 'clean');
  assert.strictEqual(row.scanStatus, 'clean');
  assert.deepStrictEqual(row.read, readForLevel(3));
  assert.strictEqual(row.publishRefused, 'publish-failed');
  assert.ok(world.nrs.objects.has(row.s3Key));
  assert.strictEqual(world.account.containers.incoming.has(DOC), false);
  assert.strictEqual(world.extracted.mock.callCount(), 1);
});
