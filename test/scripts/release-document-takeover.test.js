'use strict';

// A wrong release can open a restricted document, so the cases that end in an Eagle push run the real
// mirror controller over the row the release stored, not a copy of its hold rules.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cosmos = require('../../src/db/cosmos-nosql');
const aiSearch = require('../../src/search/ai-search');
const chunks = require('../../src/repositories/chunks');
const syncOut = require('../../src/sync-out');
const eagle = require('../../src/sync-out/eagle');
const documentController = require('../../src/controllers/nosql/document');
const { NOT_DELETED } = require('../../src/repositories/_sql');
const { logger } = require('../../src/utils/logger');
const { mirrorStore } = require('../helpers/mirror-store');
const { mockRes } = require('../helpers/mock-res');
const { PROJECT_EAGLE_ID, TYPE_ID, storedEagleProject, eagleDocument } = require('../helpers/eagle-mirror-fixtures');
const { API, useEnv, wireQueue, wireEagle, keys } = require('../helpers/sync-out-eagle');
const { LISTED, parseArgs, run, verify } = require('../../src/scripts/release-document-takeover');

const ID = '5cf00c03a266b7e1877504dd';
const OTHER_ID = '5cf00c03a266b7e1877504de';
const THIRD_ID = '5cf00c03a266b7e1877504df';
const ROW_UUID = '7d1e2f40-0000-4000-8000-0000000000d1';
const SYSADMIN = { preferred_username: 'admin.user', realm_access: { roles: ['sysadmin'] } };
const HELD_AT = '2026-11-01T00:00:00.000Z';
const UNPUBLISHED = 'Unpublished in eagle-admin';
const INCIDENT = 'incident 42: wrong attachment';
const EAGLE_STAFF = ['staff', 'sysadmin'];
const EAGLE_PUBLIC = ['public', 'staff', 'sysadmin'];
// What Eagle's unpublish leaves on an imported document: project roles, no ladder token.
const LEGACY = ['project-admin', 'project-intake', 'project-team', 'project-system-admin'];
const LIVE_ONLY = `FROM c WHERE ${NOT_DELETED.clause}`;

const ENV = {
  SYNC_OUT_EAGLE_ENABLED: 'true',
  SYNC_OUT_EAGLE_DOCUMENT_ENABLED: 'true',
  EAGLE_PROTECTED_API_BASE: API,
  EAGLE_KC_CLIENT_ID: 'demi-sync-out',
  EAGLE_KC_CLIENT_SECRET: 'not-a-real-value',
  EAGLE_ENGAGE_MILESTONE: '5cf00c03a266b7e1877504aa'
};

const SENT = Object.freeze({
  sentVersion: 3, sentAt: '2026-12-01T00:00:00.000Z', status: 'sent', error: null, published: false, featured: false
});

/** A taken-over document at `own`, sent at its version, whose last echo carried `eagleRead`. */
const takenOver = (own, eagleRead = EAGLE_STAFF, overrides = {}) => ({
  container: 'documents', id: ID, eagleId: ID, projectId: '207', sourceSystem: 'demi', displayName: 'Draft plan',
  s3Key: 'docs/application.pdf', read: own, ownRead: own, isPublished: own.includes('public'), isDeleted: false,
  syncVersion: 3, syncOut: { eagle: { ...SENT } }, eaglePushedAt: 1000,
  sources: { eagle: { _id: ID, read: eagleRead } },
  ...overrides
});
const held = levelHeldReason => ({ levelHeldAt: HELD_AT, levelHeldReason });
const withSend = fields => ({ syncOut: { eagle: { ...SENT, ...fields } } });
const under = id => ({ id, eagleId: id });

/** `mirrorStore` under a public project, plus the owner filter and the live-only patch it does not judge. */
function wire(t, ...rows) {
  const store = mirrorStore(t, [{ container: 'projects', ...storedEagleProject() }, ...rows]);
  const { query, patch } = cosmos;
  t.mock.method(cosmos, 'query', async (container, spec, options) => {
    const owner = spec.parameters.find(p => p.name === '@sourceSystem');
    const { items } = await query(container, { ...spec, parameters: spec.parameters.filter(p => p !== owner) }, options);
    return { items: owner ? items.filter(row => row.sourceSystem === owner.value) : items };
  });
  t.mock.method(cosmos, 'patch', async (container, id, pk, operations, condition, etag) => {
    assert.strictEqual(condition, LIVE_ONLY);
    const row = store.rows(container).find(r => r.id === id);
    assert.notStrictEqual(row.isDeleted, true);
    const sets = operations.map(op => (op.op === 'incr' ? { ...op, op: 'set', value: (row[op.path.slice(1)] ?? 0) + op.value } : op));
    return patch(container, id, pk, sets, undefined, etag);
  });
  store.doc = (id = ID) => store.rows('documents').find(r => r.id === id);
  return store;
}

const readIds = prefix => fs.readFileSync(`${prefix}.ids`, 'utf8');
const readRelease = prefix => JSON.parse(fs.readFileSync(`${prefix}.release.json`, 'utf8'));

/** Eagle's re-push of the document at `read`, through the mirror route's own handler. */
async function push(read, labels) {
  const res = mockRes();
  await documentController.upsertFromEagle({
    params: { eagleId: ID }, query: {}, user: SYSADMIN,
    body: { doc: eagleDocument({ _id: ID, project: PROJECT_EAGLE_ID, read }), labels, pushedAt: Date.now() }
  }, res);
  assert.strictEqual(res.statusCode, 200);
}

test('release-document-takeover', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-takeover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let prefix;
  let runs = 0;
  t.beforeEach((tt) => {
    prefix = path.join(dir, `run${++runs}`);
    for (const name of ['info', 'warn', 'error']) tt.mock.method(logger, name, () => {});
    tt.mock.method(aiSearch, 'writeAcls', async (_index, rows) => rows.length);
    tt.mock.method(chunks, 'setAclForDocument', async () => ({ succeeded: 0, failed: 0 }));
  });
  const release = () => run({ live: true, out: prefix });

  await t.test('a sent staff row goes back with only its send history, and is named in both files', async (tt) => {
    const store = wire(tt, takenOver(['staff'], EAGLE_STAFF, withSend({
      droppedIds: ['x'], claim: 'c', claimedAt: HELD_AT, failedAt: HELD_AT, failedVersion: 2
    })));
    const { sources: _sources, _etag, syncOut: _syncOut, ...before } = store.doc();

    assert.deepStrictEqual(await release(), { [LISTED.RELEASED]: [ID] });

    const { _etag: _after, ...row } = store.doc();
    assert.deepStrictEqual(row, {
      ...before, sourceSystem: 'eagle',
      syncOut: { eagle: { sentVersion: 3, sentAt: SENT.sentAt, droppedIds: ['x'] } }
    });
    assert.strictEqual(readIds(prefix), `${ID}\n`);
    const [{ releasedAt, ...entry }] = readRelease(prefix);
    assert.deepStrictEqual(entry, {
      id: ID, projectId: '207', listed: 'released', ownRead: ['staff'], read: ['staff'], hold: 'none'
    });
    assert.ok(Date.parse(releasedAt) > 0);
  });

  const LEFT_ALONE = [
    ['a row with a newer unsent version', LISTED.NOT_SENT, takenOver(['staff'], EAGLE_STAFF, { syncVersion: 4 })],
    ['a row never sent', LISTED.NOT_SENT, takenOver(['staff'], EAGLE_STAFF, { syncOut: undefined, syncVersion: undefined })],
    ['a row with a send in flight', LISTED.NOT_SENT, takenOver(['staff'], EAGLE_STAFF, withSend({ status: 'creating' }))],
    ['a sent row Eagle has not echoed', LISTED.NO_ECHO, takenOver(['staff'], EAGLE_STAFF, { sources: undefined })],
    ['an unsent team row', LISTED.NOT_SENT, takenOver(['team'], EAGLE_STAFF, { syncVersion: 4 })],
    ['a row deleted in DEMI', LISTED.DELETED_IN_DEMI, takenOver(['staff'], EAGLE_STAFF, { isDeleted: true })],
    ['a row whose own read is sealed', LISTED.SEALED, takenOver(['staff'], EAGLE_STAFF, { ownRead: ['compliance'] })],
    ['a staff row Eagle holds at sysadmin', LISTED.LEVEL_DIFFERS, takenOver(['staff'], ['sysadmin'])],
    ['a sysadmin row Eagle holds at staff', LISTED.LEVEL_DIFFERS, takenOver(['sysadmin'], EAGLE_STAFF)],
    ['a held staff row Eagle still shows as public', LISTED.LEVEL_DIFFERS, takenOver(['staff'], EAGLE_PUBLIC, held(UNPUBLISHED))],
    ['a sysadmin row with an eagle-admin hold Eagle holds at staff', LISTED.LEVEL_DIFFERS,
      takenOver(['sysadmin'], EAGLE_STAFF, held(UNPUBLISHED))],
    ['a staff row with an eagle-admin hold Eagle holds at idir', LISTED.LEVEL_DIFFERS,
      takenOver(['staff'], ['staff', 'idir'], held(UNPUBLISHED))],
    ['a takedown row Eagle holds at sysadmin', LISTED.LEVEL_DIFFERS, takenOver(['staff'], ['sysadmin'], held(INCIDENT))],
    ['an unheld staff row over the old project roles', LISTED.LEVEL_DIFFERS, takenOver(['staff'], LEGACY)],
    ['a sysadmin takedown over the old project roles', LISTED.LEVEL_DIFFERS, takenOver(['sysadmin'], LEGACY, held(INCIDENT))]
  ];
  for (const [name, listed, row] of LEFT_ALONE) {
    await t.test(`${name} is listed and left as stored`, async (tt) => {
      const store = wire(tt, row);

      assert.deepStrictEqual(await release(), { [listed]: [ID] });

      assert.strictEqual(store.writes.length, 0);
      assert.strictEqual(readIds(prefix), '');
      assert.deepStrictEqual(readRelease(prefix), []);
    });
  }

  await t.test('rows DEMI created are neither listed nor written', async (tt) => {
    const store = wire(tt,
      takenOver(['staff'], EAGLE_STAFF, { id: ROW_UUID }),
      takenOver(['staff'], EAGLE_STAFF, withSend({ mintedId: ID })),
      takenOver(['staff'], EAGLE_STAFF, { ...under(OTHER_ID), ...withSend({ strayEagleId: null }) }));

    assert.deepStrictEqual(await release(), {});
    assert.strictEqual(store.writes.length, 0);
  });

  await t.test('a row Eagle deleted goes back flagged and capped at staff, with nothing to re-push', async (tt) => {
    const store = wire(tt, takenOver(['staff', 'idir', 'public'], EAGLE_PUBLIC, withSend({ eagleDeleted: true })));

    assert.deepStrictEqual(await release(), { [LISTED.DELETED_IN_EAGLE]: [ID] });

    const { sourceSystem, isDeleted, read, ownRead, isPublished, parentFieldsPending, parentFieldsPendingAt, syncOut: { eagle: out } } = store.doc();
    assert.deepStrictEqual({ sourceSystem, isDeleted, read, ownRead, isPublished },
      { sourceSystem: 'eagle', isDeleted: true, read: ['staff'], ownRead: ['staff'], isPublished: false });
    assert.strictEqual(parentFieldsPending, true, 'its chunks are still public');
    assert.ok(Date.parse(parentFieldsPendingAt) > 0, 'the re-stamp clears the mark on this token');
    assert.ok(!('eagleDeleted' in out));
    assert.strictEqual(readIds(prefix), '');
    assert.deepStrictEqual(readRelease(prefix).map(e => e.listed), [LISTED.DELETED_IN_EAGLE]);
    assert.deepStrictEqual(await verify({ releaseFile: `${prefix}.release.json` }), [], 'no re-push is expected of it');
  });

  await t.test('a team row keeps its level through the re-push', async (tt) => {
    const store = wire(tt, takenOver(['team']));

    assert.deepStrictEqual(await release(), { [LISTED.HELD_TEAM]: [ID] });
    const released = store.doc();
    assert.strictEqual(released.levelHeldReason, 'release: level Eagle cannot hold');
    assert.strictEqual(released.levelThreeReleasedAt, undefined);
    await push(EAGLE_STAFF);

    const row = store.doc();
    assert.strictEqual(row.displayName, 'Application', 'the push rebuilt the row');
    assert.deepStrictEqual([row.read, row.ownRead], [['team'], ['team']]);
    assert.strictEqual(row.levelHeldAt, readRelease(prefix)[0].releasedAt);
  });

  await t.test('an IDIR row keeps level 3 through the re-push, marked as released there', async (tt) => {
    const store = wire(tt, takenOver(['staff', 'idir']));

    assert.deepStrictEqual(await release(), { [LISTED.HELD_IDIR]: [ID] });
    assert.strictEqual(store.doc().levelThreeReleasedAt, readRelease(prefix)[0].releasedAt);
    await push(EAGLE_STAFF);

    const row = store.doc();
    assert.strictEqual(row.displayName, 'Application', 'the push rebuilt the row');
    assert.deepStrictEqual([row.read, row.ownRead], [['staff', 'idir'], ['staff', 'idir']]);
  });

  await t.test('a hold already on a team row keeps its own time and reason', async (tt) => {
    const store = wire(tt, takenOver(['team'], EAGLE_STAFF, held(INCIDENT)));

    await release();

    const { levelHeldAt, levelHeldReason } = store.doc();
    assert.deepStrictEqual({ levelHeldAt, levelHeldReason }, held(INCIDENT));
  });

  await t.test('a public row under a closed project is judged on its own level, and gets no hold for its idir token', async (tt) => {
    const store = wire(tt, takenOver(['staff', 'idir', 'public'], EAGLE_PUBLIC, { read: ['staff'], isPublished: false }));

    assert.deepStrictEqual(await release(), { [LISTED.RELEASED]: [ID] });
    assert.strictEqual(store.doc().levelHeldAt, undefined);
  });

  await t.test('a hold eagle-admin made is dropped, so a later publish in Eagle opens the row', async (tt) => {
    const store = wire(tt, takenOver(['staff'], EAGLE_STAFF, held(UNPUBLISHED)));

    assert.deepStrictEqual(await release(), { [LISTED.RELEASED]: [ID] });
    assert.strictEqual(readRelease(prefix)[0].hold, 'dropped');
    await push(EAGLE_PUBLIC);

    assert.strictEqual(store.doc().isPublished, true);
  });

  for (const eagleRead of [LEGACY, ['sysadmin']]) {
    await t.test(`a hold eagle-admin made over Eagle's ${JSON.stringify(eagleRead)} is dropped, and the re-push stores Eagle's read`, async (tt) => {
      const store = wire(tt, takenOver(['staff'], eagleRead, held(UNPUBLISHED)));

      assert.deepStrictEqual(await release(), { [LISTED.RELEASED]: [ID] });
      assert.strictEqual(readRelease(prefix)[0].hold, 'dropped');
      await push(eagleRead);

      const row = store.doc();
      assert.deepStrictEqual([row.read, row.isPublished], [eagleRead, false]);
      assert.ok(!row.levelHeldAt);
    });
  }

  const KEPT_OVER_LEGACY = [
    [takenOver(['team'], LEGACY), LISTED.HELD_TEAM],
    [takenOver(['staff', 'idir'], LEGACY), LISTED.HELD_IDIR],
    [takenOver(['staff'], LEGACY, held(INCIDENT)), LISTED.HELD_TAKEDOWN]
  ];
  for (const [stored, listed] of KEPT_OVER_LEGACY) {
    await t.test(`${listed} over Eagle's old project roles keeps ${JSON.stringify(stored.ownRead)} through the re-push`, async (tt) => {
      const store = wire(tt, stored);

      assert.deepStrictEqual(await release(), { [listed]: [ID] });
      await push(LEGACY);

      const row = store.doc();
      assert.deepStrictEqual([row.read, row.ownRead], [stored.ownRead, stored.ownRead]);
      assert.deepStrictEqual(await verify({ releaseFile: `${prefix}.release.json` }), []);
      if (listed !== LISTED.HELD_TAKEDOWN) return;
      await push(['public', ...LEGACY]);
      assert.deepStrictEqual([store.doc().read, store.doc().isPublished], [['staff'], false]);
    });
  }

  for (const reason of [INCIDENT, undefined]) {
    await t.test(`a takedown hold (reason: ${reason}) is kept, so a later publish in Eagle cannot open the row`, async (tt) => {
      const store = wire(tt, takenOver(['staff'], EAGLE_STAFF, held(reason)));

      assert.deepStrictEqual(await release(), { [LISTED.HELD_TAKEDOWN]: [ID] });
      assert.strictEqual(readRelease(prefix)[0].hold, 'kept');
      await push(EAGLE_PUBLIC);

      const row = store.doc();
      assert.strictEqual(row.displayName, 'Application', 'the push rebuilt the row');
      assert.deepStrictEqual([row.read, row.ownRead, row.isPublished], [['staff'], ['staff'], false]);
    });
  }

  await t.test('a sysadmin row Eagle holds the same goes back unheld, and a later publish in Eagle opens it', async (tt) => {
    const store = wire(tt, takenOver(['sysadmin'], ['sysadmin']));

    assert.deepStrictEqual(await release(), { [LISTED.RELEASED]: [ID] });
    assert.strictEqual(store.doc().levelHeldAt, undefined);
    await push(['sysadmin', 'public']);

    assert.strictEqual(store.doc().isPublished, true);
  });

  await t.test('a released row published in Eagle and taken over again is unpublished', async (tt) => {
    useEnv(tt, ENV);
    eagle.clearToken();
    const store = wire(tt, takenOver(['staff'], EAGLE_STAFF, held(UNPUBLISHED)));
    await release();

    await push(EAGLE_PUBLIC, { type: 'Order' });
    const pushed = store.doc();
    assert.deepStrictEqual([pushed.isPublished, pushed.type, pushed.typeId], [true, 'Order', TYPE_ID]);
    assert.deepStrictEqual([pushed.syncVersion, pushed.syncOut.eagle.sentVersion], [3, 3]);

    const queued = wireQueue(tt);
    const doc = `/document/${ID}`;
    const calls = wireEagle(tt, {
      [`PUT ${doc}`]: { body: { _id: ID, read: EAGLE_PUBLIC, isFeatured: false } },
      [`PUT ${doc}/unpublish`]: {}
    });
    const res = mockRes();
    await documentController.setLevel({
      params: { id: ID }, query: { project: '207' }, user: SYSADMIN, body: { level: 2, reason: UNPUBLISHED }
    }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(store.doc().sourceSystem, 'demi');
    await syncOut.run(queued[0].body);

    assert.deepStrictEqual(keys(calls), [`PUT ${doc}`, `PUT ${doc}/unpublish`]);
  });

  await t.test('--verify lists a row not re-pushed and a held row whose read changed, and passes a held row at its project cap', async (tt) => {
    const store = wire(tt, takenOver(['staff']), takenOver(['team'], EAGLE_STAFF, under(OTHER_ID)),
      takenOver(['staff', 'idir'], EAGLE_STAFF, { ...under(THIRD_ID), read: ['staff'] }));
    await release();
    const eaglePushedAt = Date.parse(readRelease(prefix).at(-1).releasedAt);
    Object.assign(store.doc(OTHER_ID), { eaglePushedAt, read: ['staff'] });
    Object.assign(store.doc(THIRD_ID), { eaglePushedAt });

    assert.deepStrictEqual(await verify({ releaseFile: `${prefix}.release.json` }), [
      { id: ID, problems: ['not re-pushed since the release'] },
      { id: OTHER_ID, problems: ['held level changed'] }
    ]);
  });

  await t.test('--verify lists a released row the re-push moved to another project', async (tt) => {
    const store = wire(tt, takenOver(['staff']));
    await release();
    Object.assign(store.doc(), { projectId: '208', eaglePushedAt: Date.now() });

    assert.deepStrictEqual(await verify({ releaseFile: `${prefix}.release.json` }),
      [{ id: ID, problems: ['not found under project 207'] }]);
  });

  await t.test('a dry run lists as the live run does, and writes no row or file', async (tt) => {
    const store = wire(tt, takenOver(['team']));

    assert.deepStrictEqual(await run({ out: prefix }), { [LISTED.HELD_TEAM]: [ID] });

    assert.strictEqual(store.writes.length, 0);
    assert.strictEqual(fs.existsSync(`${prefix}.ids`), false);
  });

  await t.test('a row saved by staff between the read and the write keeps that save and stays out of the files', async (tt) => {
    const store = wire(tt, takenOver(['staff']));
    const { upsert } = cosmos;
    tt.mock.method(cosmos, 'upsert', async (...args) => {
      Object.assign(store.doc(), { displayName: 'Saved by staff', _etag: '"moved"' });
      return upsert(...args);
    });

    assert.deepStrictEqual(await release(), { [LISTED.CHANGED]: [ID] });

    assert.deepStrictEqual([store.doc().displayName, store.doc().sourceSystem], ['Saved by staff', 'demi']);
    assert.strictEqual(readIds(prefix), '');
    assert.deepStrictEqual(readRelease(prefix), []);
  });

  await t.test('a row narrowed after it was listed is judged as stored, not as listed', async (tt) => {
    const store = wire(tt, takenOver(['staff']));
    const { readItem } = cosmos;
    tt.mock.method(cosmos, 'readItem', async (...args) => ({ ...await readItem(...args), read: ['team'], ownRead: ['team'] }));

    assert.deepStrictEqual(await release(), { [LISTED.HELD_TEAM]: [ID] });
    assert.ok(store.doc().levelHeldAt);
  });

  await t.test('a run that stops on a write error keeps the rows released before it in both files', async (tt) => {
    wire(tt, takenOver(['staff']), takenOver(['staff'], EAGLE_STAFF, under(OTHER_ID)));
    const { upsert } = cosmos;
    tt.mock.method(cosmos, 'upsert', async (container, item, options) => {
      if (item.id === OTHER_ID) throw new Error('socket hang up');
      return upsert(container, item, options);
    });

    await assert.rejects(release(), new RegExp(`write of ${OTHER_ID} not confirmed`));

    assert.strictEqual(readIds(prefix), `${ID}\n`);
    assert.deepStrictEqual(readRelease(prefix).map(e => e.id), [ID]);
  });

  await t.test('a live run refuses a prefix an earlier run used, before any write', async (tt) => {
    const store = wire(tt, takenOver(['staff']));
    fs.writeFileSync(`${prefix}.ids`, `${OTHER_ID}\n`);

    await assert.rejects(release(), { code: 'EEXIST' });

    assert.strictEqual(store.writes.length, 0);
    assert.strictEqual(readIds(prefix), `${OTHER_ID}\n`);
  });

  await t.test('a live run needs a file prefix, and verify a release file', () => {
    assert.strictEqual(parseArgs([]).live, false);
    assert.throws(() => parseArgs(['--live']), /--out/);
    assert.throws(() => parseArgs(['--verify']), /--release-file/);
    assert.throws(() => parseArgs(['--verify', '--release-file', 'x', '--live', '--out', 'y']), /neither/);
  });
});
