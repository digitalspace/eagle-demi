'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const documents = require('../../src/repositories/documents');
const cosmos = require('../../src/db/cosmos-nosql');
const { systemAccess } = require('../../src/helpers/access-sql');
const { transformDocument } = require('../../src/seed/transform');

// The stored legacy ACLs, spelled out: built from a constant, they would pass against any value
// of it, even one without `staff`.
const PUBLIC_PROJECT = ['public', 'sysadmin', 'staff', 'demi-admin'];
const PRIVATE_PROJECT = ['sysadmin', 'staff', 'demi-admin'];

// Taken at load: a test that calls `harness` twice leaves its first mock on `cosmos` after the restore.
const { bulkVerified } = cosmos;

/** Mock the partition read, capture the bulk write. Returns the operations the cascade planned. */
function harness(tt, rows) {
  const captured = { ops: null };
  tt.mock.method(cosmos, 'query', async () => ({ items: rows, continuationToken: undefined }));
  tt.mock.method(cosmos, 'bulkVerified', async (container, operations) => {
    captured.ops = operations;
    return { succeeded: operations.length, failed: 0, statusCounts: {}, requestCharge: 1 };
  });
  return captured;
}

/** The value a planned patch would write to one path. */
function opValue(operation, path) {
  const op = operation.resourceBody.operations.find(o => o.path === path);
  return op && op.value;
}

test('constrainToProject — the lower of the two levels', async (t) => {
  await t.test('two level-4 ACLs stay at level 4', () => {
    assert.deepStrictEqual(
      documents.constrainToProject(['public', 'staff', 'project-team'], ['public', 'staff']),
      ['staff', 'idir', 'public']);
  });

  await t.test('a narrower document stays narrow under a public project', () => {
    // The whole point. Assignment would have widened this to the project's array.
    assert.deepStrictEqual(
      documents.constrainToProject(['sysadmin'], PUBLIC_PROJECT), ['sysadmin']);
  });

  await t.test('a legacy role name carries no level of its own', () => {
    // `project-team` reads as level 1, so stamping level 2 or `team` would widen the row; its
    // holders may lack `staff`, so the name is dropped: privileged callers only.
    assert.deepStrictEqual(
      documents.constrainToProject(['project-team'], PRIVATE_PROJECT), ['sysadmin']);
  });

  await t.test('fail-closed under a level-1 project yields team', () => {
    // No project ACL is the case where the least is known — `levelOfRead([])` is 1.
    assert.deepStrictEqual(documents.constrainToProject(['public'], []), ['team']);
    assert.deepStrictEqual(documents.constrainToProject(['public'], undefined), ['team']);
  });

  await t.test('fail-closed under a public project never takes the project reach', () => {
    // A document with no ACL knows nothing about itself, and a project cannot supply that —
    // inheriting the parent's reach is exactly the widening this rule exists to stop.
    assert.deepStrictEqual(documents.constrainToProject([], PUBLIC_PROJECT), ['sysadmin']);
    assert.deepStrictEqual(documents.constrainToProject(undefined, PUBLIC_PROJECT), ['team']);
  });

  await t.test('a project move never widens a document', () => {
    // The three directions a cascade can run, with every ACL spelled out. None may raise the
    // document's level.
    assert.deepStrictEqual(documents.constrainToProject(['team'], ['staff']), ['team'],
      'project 1 -> 2 leaves a team document at team');
    assert.deepStrictEqual(
      documents.constrainToProject(['staff', 'idir', 'public'], ['staff']), ['staff'],
      'project 4 -> 2 caps a public document at staff');
    assert.deepStrictEqual(
      documents.constrainToProject(['staff'], ['staff', 'idir', 'public']), ['staff'],
      'project 2 -> 4 leaves a staff document at staff');
  });
});

test('setAclForProject', async (t) => {
  await t.test('does not widen a document that was independently narrower', async (tt) => {
    // Against a PUBLIC project, because that is the direction assignment goes wrong. The old code
    // stamped the project's array over the row and this document became public.
    const cap = harness(tt, [{ id: 'd1', read: ['sysadmin', 'staff'] }]);

    await documents.setAclForProject(systemAccess(), '207', PUBLIC_PROJECT);

    assert.deepStrictEqual(opValue(cap.ops[0], '/read'), ['staff'], 'level 2, as it already was');
    assert.strictEqual(opValue(cap.ops[0], '/isPublished'), false);
  });

  await t.test('a document Eagle restricted to a project team is not opened to the project ACL',
    async (tt) => {
      // `project-team` is a real role the seed preserves verbatim from Eagle
      // (`seed/transform.js`), and it is in neither the project's ACL nor PUBLIC_ROLES.
      const cap = harness(tt, [{ id: 'd1', read: ['project-team'] }]);

      await documents.setAclForProject(systemAccess(), '207', PRIVATE_PROJECT);

      assert.deepStrictEqual(opValue(cap.ops[0], '/read'), ['sysadmin']);
    });

  await t.test('captures ownRead on the first cascade', async (tt) => {
    // A DEMI-native row has no snapshot until its first cascade, which preserves its own ACL.
    const cap = harness(tt, [{ id: 'd1', read: ['public', 'sysadmin'] }]);

    await documents.setAclForProject(systemAccess(), '207', PRIVATE_PROJECT);

    assert.deepStrictEqual(opValue(cap.ops[0], '/ownRead'), ['public', 'sysadmin'],
      'the value BEFORE narrowing — capturing the narrowed one would be a one-way ratchet');
    assert.ok(!opValue(cap.ops[0], '/read').includes('public'));
  });

  await t.test('a round trip restores exactly what the document had', async (tt) => {
    // One cascade leaves the snapshot equal to the live value; only the second re-derivation
    // shows whether `ownRead` was kept or overwritten.
    const down = harness(tt, [{ id: 'd1', read: ['public', 'sysadmin'] }]);
    await documents.setAclForProject(systemAccess(), '207', PRIVATE_PROJECT);

    const afterDown = {
      id: 'd1',
      read: opValue(down.ops[0], '/read'),
      ownRead: opValue(down.ops[0], '/ownRead')
    };
    assert.ok(!afterDown.read.includes('public'), 'unpublished in between');

    const up = harness(tt, [afterDown]);
    await documents.setAclForProject(systemAccess(), '207', PUBLIC_PROJECT);

    assert.deepStrictEqual(opValue(up.ops[0], '/read'), ['staff', 'idir', 'public'],
      'the document comes back to the level it started at, no wider and no narrower');
    assert.strictEqual(opValue(up.ops[0], '/isPublished'), true);
  });

  await t.test('a re-publish does NOT publish a document that was never public', async (tt) => {
    // The invariant the old unpublish-only trigger protected by never running. It now has to hold
    // by formula, because the cascade runs in both directions.
    const cap = harness(tt, [{ id: 'd1', read: ['sysadmin'], ownRead: ['sysadmin'] }]);

    await documents.setAclForProject(systemAccess(), '207', PUBLIC_PROJECT);

    assert.deepStrictEqual(opValue(cap.ops[0], '/read'), ['sysadmin']);
    assert.strictEqual(opValue(cap.ops[0], '/isPublished'), false);
  });

  await t.test('the stored ownRead wins over the live read', async (tt) => {
    // Reading `read` on a row that already has a snapshot is what makes the cascade lossy: the
    // live value is whatever the LAST cascade narrowed it to.
    const cap = harness(tt, [{ id: 'd1', read: ['sysadmin'], ownRead: ['public', 'sysadmin'] }]);

    await documents.setAclForProject(systemAccess(), '207', PUBLIC_PROJECT);

    assert.deepStrictEqual(opValue(cap.ops[0], '/read'), ['staff', 'idir', 'public'],
      'the snapshot is level 4, the live value level 1 — reading the live one would lose the row');
  });

  await t.test('a document Eagle deleted is not republished by its project', async (tt) => {
    // `ownRead` is still public from before the delete, so without the flag this cascade would
    // republish a deleted document. The mirror stores the flag (controllers/nosql/eagle-push.test.js).
    const cap = harness(tt, [
      { id: 'd1', read: ['staff'], ownRead: ['public', 'sysadmin'], isDeleted: true }
    ]);

    await documents.setAclForProject(systemAccess(), '207', PUBLIC_PROJECT);

    assert.deepStrictEqual(opValue(cap.ops[0], '/read'), ['staff'], 'held at the takedown level');
    assert.strictEqual(opValue(cap.ops[0], '/isPublished'), false);
  });

  await t.test('the same row without the flag does come back', async (tt) => {
    // The control for the case above: the ceiling is the flag, not something else about the row.
    const cap = harness(tt, [
      { id: 'd1', read: ['staff'], ownRead: ['public', 'sysadmin'], isDeleted: false }
    ]);

    await documents.setAclForProject(systemAccess(), '207', PUBLIC_PROJECT);

    assert.deepStrictEqual(opValue(cap.ops[0], '/read'), ['staff', 'idir', 'public']);
    assert.strictEqual(opValue(cap.ops[0], '/isPublished'), true);
  });

  await t.test('a deleted document under a private project takes the lower of the two',
    async (tt) => {
      // The ceiling narrows, it never lifts a row to level 2.
      const cap = harness(tt, [
        { id: 'd1', read: ['team'], ownRead: ['project-team'], isDeleted: true }
      ]);

      await documents.setAclForProject(systemAccess(), '207', PRIVATE_PROJECT);

      assert.deepStrictEqual(opValue(cap.ops[0], '/read'), ['sysadmin']);
    });

  await t.test('every row is patched in one request, pinned to the project partition',
    async (tt) => {
      const cap = harness(tt, [
        { id: 'd1', read: ['public'] }, { id: 'd2', read: ['sysadmin'] }, { id: 'd3', read: [] }
      ]);

      const result = await documents.setAclForProject(systemAccess(), '207', PUBLIC_PROJECT);

      assert.strictEqual(cap.ops.length, 3);
      assert.ok(cap.ops.every(o => o.partitionKey === '207'), 'one partition, one bulk request');
      assert.ok(cap.ops.every(o => o.operationType === 'Patch'));
      assert.deepStrictEqual(result.ids, ['d1', 'd2', 'd3']);
      assert.deepStrictEqual(opValue(cap.ops[2], '/read'), ['sysadmin'],
        'a row with no ACL at all still fails closed rather than being skipped');
    });

  await t.test('a row with NO read field serialises a valid patch', async (tt) => {
    // The field absent, not `[]`: `undefined` in a `set` op sends no `value`, Cosmos answers 400,
    // and the atomic patch drops the `/read` narrowing too, failing open.
    const cap = harness(tt, [{ id: 'd1' }]);

    await documents.setAclForProject(systemAccess(), '207', PUBLIC_PROJECT);

    // Asserted on the serialised form: `{value: undefined}` passes `'value' in op`, and only
    // JSON.stringify drops the key.
    const wire = JSON.parse(JSON.stringify(cap.ops[0].resourceBody.operations));
    for (const op of wire) {
      assert.ok('value' in op, `${op.path} reaches Cosmos with no value key, which is a 400`);
    }
    assert.deepStrictEqual(opValue(cap.ops[0], '/read'), ['sysadmin'], 'and it still fails closed');
  });

  await t.test('an empty project writes nothing', async (tt) => {
    const cap = harness(tt, []);
    const result = await documents.setAclForProject(systemAccess(), '999', PUBLIC_PROJECT);
    assert.strictEqual(cap.ops, null, 'no documents, no bulk request');
    assert.deepStrictEqual(result.ids, []);
  });

  await t.test('an empty project ACL is refused outright', async (tt) => {
    harness(tt, [{ id: 'd1', read: ['public'] }]);
    await assert.rejects(
      () => documents.setAclForProject(systemAccess(), '207', []), /non-empty read/);
  });
});

test('setAclForProject — an Eagle privileged-only document stays privileged-only', async (t) => {
  // What the push stores for an Eagle `['sysadmin']` document.
  const EAGLE_ADMIN_DOC = { id: 'd1', read: ['sysadmin'], ownRead: ['sysadmin'], sourceSystem: 'eagle' };
  const cascade = async (tt, row, projectRead) => {
    const cap = harness(tt, [row]);
    await documents.setAclForProject(systemAccess(), '207', projectRead);
    return opValue(cap.ops[0], '/read');
  };

  // `[]`, the sixth parent the push loop covers, is refused here (above).
  for (const projectRead of [['team'], ['sysadmin'], ['project-team'], ['staff'], ['staff', 'idir', 'public']]) {
    await t.test(`an Eagle ['sysadmin'] document under ${JSON.stringify(projectRead)} stores ['sysadmin']`, async (tt) => {
      assert.deepStrictEqual(await cascade(tt, EAGLE_ADMIN_DOC, projectRead), ['sysadmin']);
    });
  }

  await t.test('a project narrowed to team and widened back keeps it privileged-only', async (tt) => {
    const narrowed = { ...EAGLE_ADMIN_DOC, read: await cascade(tt, EAGLE_ADMIN_DOC, ['team']) };
    tt.mock.restoreAll();
    assert.deepStrictEqual(narrowed.read, ['sysadmin']);
    assert.deepStrictEqual(await cascade(tt, narrowed, ['staff', 'idir', 'public']), ['sysadmin']);
  });

  await t.test('a DEMI-native privileged-only document under a project moved to level 2 stays privileged-only', async (tt) => {
    assert.deepStrictEqual(await cascade(tt, { id: 'd1', read: ['sysadmin'] }, ['staff']), ['sysadmin']);
  });

  await t.test('an Eagle row with nothing to derive from keeps the plain cap', async (tt) => {
    assert.deepStrictEqual(await cascade(tt, { id: 'd1', sourceSystem: 'eagle' }, ['staff']), ['sysadmin']);
  });

  await t.test("an Eagle ['sysadmin'] document seeded under a public project stays privileged-only under team", async (tt) => {
    const seeded = transformDocument({ _id: 'd1', read: ['sysadmin'] }, '207', new Map(),
      { projectRead: ['staff', 'idir', 'public'] });
    assert.deepStrictEqual(seeded.read, ['sysadmin']);
    assert.deepStrictEqual(await cascade(tt, seeded, ['team']), ['sysadmin']);
  });

  await t.test('an Eagle row with no ownRead captures its read and stays privileged-only', async (tt) => {
    const cap = harness(tt, [{ id: 'd1', read: ['sysadmin'], sourceSystem: 'eagle' }]);
    await documents.setAclForProject(systemAccess(), '207', ['staff', 'idir', 'public']);
    assert.deepStrictEqual(opValue(cap.ops[0], '/read'), ['sysadmin']);
    assert.deepStrictEqual(opValue(cap.ops[0], '/ownRead'), ['sysadmin']);
  });

  await t.test("an Eagle ['staff'] row with no ownRead narrowed to team and re-published comes back to staff", async (tt) => {
    // Stored before the rule, so `['staff']` is Eagle's own `['sysadmin','staff']`.
    const legacy = { id: 'd1', read: ['staff'], sourceSystem: 'eagle' };
    const cap = harness(tt, [legacy]);
    await documents.setAclForProject(systemAccess(), '207', ['team']);
    const narrowed = { ...legacy, read: opValue(cap.ops[0], '/read'), ownRead: opValue(cap.ops[0], '/ownRead') };
    tt.mock.restoreAll();
    assert.deepStrictEqual(narrowed.read, ['team']);
    assert.deepStrictEqual(narrowed.ownRead, ['staff'], 'the read before narrowing is the snapshot');
    assert.deepStrictEqual(await cascade(tt, narrowed, ['staff', 'idir', 'public']), ['staff']);
  });
});

/** Capture the patch operations one setPublished call would send. */
function capturePatch(tt) {
  const captured = { ops: null, etag: null };
  tt.mock.method(cosmos, 'patch', async (container, id, pk, operations, condition, etag) => {
    captured.ops = operations;
    captured.etag = etag;
    return {};
  });
  return captured;
}

const patchValue = (ops, path) => ops.find(o => o.path === path).value;

test('setPublished moves ownRead with it', async (t) => {
  await t.test('a per-document unpublish updates the snapshot too', async (tt) => {
    // Without this, the next project re-publish re-derives from a stale snapshot and RESURRECTS a
    // document an operator individually unpublished.
    const cap = capturePatch(tt);

    await documents.setPublished('d1', '207', 2);

    const read = patchValue(cap.ops, '/read');
    assert.deepStrictEqual(patchValue(cap.ops, '/ownRead'), read,
      'the deliberate decision becomes the document\'s own ACL');
    assert.deepStrictEqual(read, ['staff'], 'unpublishing lands the row at level 2');
  });

  await t.test('and a per-document publish does the same', async (tt) => {
    const cap = capturePatch(tt);

    await documents.setPublished('d1', '207', 4);

    assert.deepStrictEqual(patchValue(cap.ops, '/ownRead'), ['staff', 'idir', 'public'],
      'publishing lands it at level 4');
  });
});

test('setPublished writes the requested level', async (t) => {
  // The middle rungs, which the 4/2 pair above cannot reach. A body that derived the ACL from
  // publication state rather than from `level` would fail here and nowhere else.
  await t.test('level 1 is team only', async (tt) => {
    const cap = capturePatch(tt);

    await documents.setPublished('d1', '207', 1);

    assert.deepStrictEqual(patchValue(cap.ops, '/read'), ['team']);
    assert.deepStrictEqual(patchValue(cap.ops, '/ownRead'), ['team']);
    assert.strictEqual(patchValue(cap.ops, '/isPublished'), false);
  });

  await t.test('level 3 is staff and idir', async (tt) => {
    const cap = capturePatch(tt);

    await documents.setPublished('d1', '207', 3);

    assert.deepStrictEqual(patchValue(cap.ops, '/read'), ['staff', 'idir']);
    assert.deepStrictEqual(patchValue(cap.ops, '/ownRead'), ['staff', 'idir']);
    assert.strictEqual(patchValue(cap.ops, '/isPublished'), false);
  });

  await t.test('an etag guards the write; without one the write is unguarded', async (tt) => {
    const cap = capturePatch(tt);

    await documents.setPublished('d1', '207', 4, { etag: '"e1"' });
    assert.strictEqual(cap.etag, '"e1"');

    await documents.setPublished('d1', '207', 4);
    assert.strictEqual(cap.etag, undefined);
  });

  await t.test('a level outside the ladder writes nothing', async (tt) => {
    const cap = capturePatch(tt);
    await assert.rejects(() => documents.setPublished('d1', '207', 5), /not a ladder level/);
    assert.strictEqual(cap.ops, null);
  });
});

// The caller writes the same ACLs into the search index, so the cascade reports what it derived;
// re-deriving them at the call site would be a second copy of the rule, free to drift.
test('setAclForProject reports the ACLs it derived', async (t) => {
  await t.test('one row per document, carrying the derived ACL and its mirror', async (tt) => {
    harness(tt, [
      { id: 'd1', read: ['public', 'sysadmin'] },
      { id: 'd2', read: ['sysadmin', 'project-team'] }
    ]);

    const result = await documents.setAclForProject(systemAccess(), '207', PUBLIC_PROJECT);

    assert.deepStrictEqual(result.rows, [
      { id: 'd1', read: ['staff', 'idir', 'public'], isPublished: true },
      // Narrower than its project and it stays that way — so the index must NOT be told the
      // project's ACL for this row.
      { id: 'd2', read: ['sysadmin', 'project-team'], isPublished: false }
    ]);
    assert.deepStrictEqual(result.ids, ['d1', 'd2']);
  });

  await t.test('a project with no documents reports no rows', async (tt) => {
    harness(tt, []);
    const result = await documents.setAclForProject(systemAccess(), '207', PRIVATE_PROJECT);
    assert.deepStrictEqual(result.rows, []);
  });
});

/**
 * One partition that honours `ifMatch`, behind the real `bulkVerified`. `beforePass(n)` runs after the
 * cascade's nth read and before its patches, where another writer's change lands.
 */
function etagStore(tt, rows, beforePass) {
  const stored = new Map();
  let revision = 0;
  let passes = 0;
  const write = (id, fields) => stored.set(id, { ...stored.get(id), ...fields, id, _etag: `"${++revision}"` });
  rows.forEach(row => write(row.id, row));

  const bulkFn = async operations => operations.map(({ id, ifMatch, resourceBody }) => {
    if (ifMatch && ifMatch !== stored.get(id)._etag) return { statusCode: 412 };
    write(id, Object.fromEntries(resourceBody.operations.map(op => [op.path.slice(1), op.value])));
    return { statusCode: 200 };
  });
  // `systemAccess()` leaves sealed rows out of the read.
  tt.mock.method(cosmos, 'query', async () =>
    ({ items: [...stored.values()].filter(row => !row.read.includes('compliance')) }));
  tt.mock.method(cosmos, 'bulkVerified', async (container, operations) => {
    beforePass(++passes, write);
    return bulkVerified(container, operations, { bulkFn, sleepFn: async () => {} });
  });
  return { row: id => stored.get(id), passes: () => passes };
}

test('setAclForProject keeps a change another writer makes between its read and its patch', async (t) => {
  const PUBLIC = ['staff', 'idir', 'public'];
  const STAFF = ['staff'];
  const onFirstPass = (id, fields) => (pass, write) => { if (pass === 1) write(id, fields); };

  await t.test('staff close a document while its project opens: it stays closed', async (tt) => {
    const store = etagStore(tt, [
      { id: 'closed-by-staff', read: STAFF, ownRead: PUBLIC }, { id: 'other', read: STAFF, ownRead: PUBLIC }
    ], onFirstPass('closed-by-staff', { read: STAFF, ownRead: STAFF }));

    const result = await documents.setAclForProject(systemAccess(), '207', PUBLIC);

    assert.deepStrictEqual(store.row('closed-by-staff').read, STAFF);
    assert.deepStrictEqual(store.row('closed-by-staff').ownRead, STAFF, 'or the next reopening publishes it');
    // The caller writes these into the search index.
    assert.deepStrictEqual(result.rows, [
      { id: 'other', read: PUBLIC, isPublished: true }, { id: 'closed-by-staff', read: STAFF, isPublished: false }
    ]);
    assert.strictEqual(result.failed, 0);
  });

  await t.test('staff open a document while its project closes: the choice waits in ownRead', async (tt) => {
    const store = etagStore(tt, [{ id: 'd1', read: STAFF, ownRead: STAFF }],
      onFirstPass('d1', { read: PUBLIC, ownRead: PUBLIC }));

    await documents.setAclForProject(systemAccess(), '207', STAFF);

    assert.deepStrictEqual(store.row('d1').read, STAFF);
    assert.deepStrictEqual(store.row('d1').ownRead, PUBLIC);
  });

  await t.test('a row the second read leaves out is neither indexed nor a failure', async (tt) => {
    const store = etagStore(tt, [{ id: 'd1', read: STAFF, ownRead: PUBLIC }], onFirstPass('d1', { read: ['compliance'] }));

    const result = await documents.setAclForProject(systemAccess(), '207', PUBLIC);

    assert.deepStrictEqual(store.row('d1').read, ['compliance']);
    assert.deepStrictEqual([result.rows, result.failedIds], [[], []]);
  });

  await t.test('a row refused on every pass is reported as failed after three', async (tt) => {
    const store = etagStore(tt, [
      { id: 'busy', read: PUBLIC, ownRead: PUBLIC }, { id: 'other', read: PUBLIC, ownRead: PUBLIC }
    ], (_pass, write) => write('busy', {}));

    const result = await documents.setAclForProject(systemAccess(), '207', STAFF);

    assert.strictEqual(store.passes(), 3);
    assert.deepStrictEqual(result.failedIds, ['busy']);
    assert.strictEqual(result.failed, 1);
    assert.deepStrictEqual(result.rows.map(row => row.id), ['other']);
  });

  await t.test('a second pass that throws still reports the rows the first one wrote', async (tt) => {
    etagStore(tt, [
      { id: 'busy', read: PUBLIC, ownRead: PUBLIC }, { id: 'other', read: PUBLIC, ownRead: PUBLIC }
    ], (pass, write) => {
      if (pass === 2) throw new Error('throttled');
      write('busy', {});
    });

    const result = await documents.setAclForProject(systemAccess(), '207', STAFF);

    assert.deepStrictEqual(result.rows.map(row => row.id), ['other']);
    assert.deepStrictEqual(result.failedIds, ['busy']);
  });
});

// The mark is what brings a document's chunks to its new ACL. A row marked for nothing costs a walk
// over all its chunks, and one the worker cannot read keeps its mark for good.
test('setAclForProject marks the documents whose chunks are owed the new ACL', async (t) => {
  const PUBLIC = ['staff', 'idir', 'public'];
  const EARLIER = '2026-01-01T00:00:00.000Z';
  const markedIds = ops => ops.filter(o => opValue(o, '/parentFieldsPending') === true).map(o => o.id);
  const cascade = async (tt, rows, projectRead) => {
    const cap = harness(tt, rows);
    const result = await documents.setAclForProject(systemAccess(), '207', projectRead);
    return { ops: cap.ops, result };
  };

  await t.test('opening a project marks the rows that widen and no others', async (tt) => {
    const { ops, result } = await cascade(tt, [
      { id: 'opens', read: ['staff'], ownRead: PUBLIC },
      { id: 'staff-only', read: ['staff'], ownRead: ['staff'] },
      { id: 'reordered', read: ['public', 'staff', 'idir'], ownRead: PUBLIC }
    ], PUBLIC);

    assert.deepStrictEqual(markedIds(ops), ['opens']);
    assert.strictEqual(result.flagged, 1);
  });

  await t.test('closing a project marks the rows that narrow and no others', async (tt) => {
    const { ops, result } = await cascade(tt, [
      { id: 'closes', read: PUBLIC, ownRead: PUBLIC },
      { id: 'staff-only', read: ['staff'], ownRead: ['staff'] }
    ], ['staff']);

    assert.deepStrictEqual(markedIds(ops), ['closes']);
    assert.strictEqual(result.flagged, 1);
  });

  await t.test('an unscanned upload takes the new ACL and no mark', async (tt) => {
    const { ops, result } = await cascade(tt, [
      { id: 'pending', read: PUBLIC, ownRead: PUBLIC, scanStatus: 'pending' },
      { id: 'clean', read: PUBLIC, ownRead: PUBLIC, scanStatus: 'clean' }
    ], ['staff']);

    assert.deepStrictEqual(opValue(ops[0], '/read'), ['staff']);
    assert.deepStrictEqual(markedIds(ops), ['clean']);
    assert.strictEqual(result.flagged, 1);
  });

  await t.test('a row already marked gets a later token, so the older walk cannot clear it', async (tt) => {
    tt.mock.timers.enable({ apis: ['Date'], now: Date.parse(EARLIER) });
    const { ops } = await cascade(tt,
      [{ id: 'd1', read: PUBLIC, ownRead: PUBLIC, parentFieldsPendingAt: EARLIER }], ['staff']);

    assert.strictEqual(opValue(ops[0], '/parentFieldsPendingAt'), '2026-01-01T00:00:00.001Z');
  });

  await t.test('the row read leaves sealed rows out and selects what the mark is decided on', async (tt) => {
    harness(tt, []);
    await documents.setAclForProject(systemAccess(), '207', PUBLIC);

    const [, { query }] = cosmos.query.mock.calls[0].arguments;
    assert.match(query, /NOT ARRAY_CONTAINS\(c\.read, 'compliance'\)/);
    // Without `_etag` the patches are unguarded; without `scanStatus` every row looks scanned; without
    // the token a raise can repeat the stored one.
    assert.match(query, /^SELECT [^()]*\bc\._etag\b[^()]* FROM c /);
    assert.match(query, /^SELECT [^()]*\bc\.scanStatus\b[^()]* FROM c /);
    assert.match(query, /^SELECT [^()]*\bc\.parentFieldsPendingAt\b[^()]* FROM c /);
  });
});
