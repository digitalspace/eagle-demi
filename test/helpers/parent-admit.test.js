'use strict';

/**
 * A wrong parent is silent (the push still answers 200) but sets the child's partition and ACL.
 * Pinned hardest: a Track project whose `epic_guid` is a `ProjectNotification` id.
 */

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const projects = require('../../src/repositories/projects');
const notifications = require('../../src/repositories/notifications');
const { logger } = require('../../src/utils/logger');
const {
  admitParent, pickParent, refusalCode, MALFORMED_REF, NO_REF, CLASSIFY_TIMEOUT_MS
} = require('../../src/helpers/parent-admit');

// Track 353's epic_guid on test: a ProjectNotification _id in a project's guid field.
const SHADOWED_NOTIFICATION_ID = '5f04b1f83a147c00223ce1b3';
const PROJECT_EAGLE_ID = '588511d0aaecd9001b825604';
// Spelled out rather than built from readForLevel: an ACL derived from the helper under test would
// agree with whatever that helper returns.
const PUBLIC_ACL = ['public', 'staff', 'sysadmin'];
const TRACK_ONLY_ACL = ['staff'];
// Stamped by `POST /sealed` only; a level-0 row without it was sealed by an Eagle push.
const SEALED_AT = '2026-09-01T00:00:00.000Z';

/** The Track project row the merge wrote for a guid that names a notification. */
const shadowProject = () =>
  ({ id: '353', eagleId: SHADOWED_NOTIFICATION_ID, read: TRACK_ONLY_ACL });
const notificationRow = () => ({ id: SHADOWED_NOTIFICATION_ID, read: PUBLIC_ACL });

test('pickParent — a notification outranks a project row', async (t) => {
  await t.test('both containers answer: the notification takes the child', () => {
    assert.deepStrictEqual(pickParent(shadowProject(), notificationRow()),
      { id: SHADOWED_NOTIFICATION_ID, read: PUBLIC_ACL, kind: 'notification' });
  });

  await t.test('a project claims a ref no notification answers for', () => {
    assert.deepStrictEqual(pickParent({ id: '207', read: PUBLIC_ACL }, null),
      { id: '207', read: PUBLIC_ACL, kind: 'project' });
  });

  await t.test('a ref in neither container has no parent', () => {
    assert.strictEqual(pickParent(null, null), null);
  });

  await t.test('the id is a string, whichever container answered', () => {
    assert.strictEqual(pickParent({ id: 353, read: [] }, null).id, '353');
    assert.strictEqual(pickParent(null, { id: 1, read: [] }).id, '1');
  });
});

test('admitParent — both containers are read for every ref', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test('a Track project holding a notification id does not claim its children', async () => {
    t.mock.method(projects, 'getByEagleId', async () => shadowProject());
    t.mock.method(notifications, 'readForWrite', async () => notificationRow());

    assert.deepStrictEqual(await admitParent(SHADOWED_NOTIFICATION_ID),
      { id: SHADOWED_NOTIFICATION_ID, read: PUBLIC_ACL, kind: 'notification' });
  });

  await t.test('the notification is looked up even when a project row answered', async () => {
    // The lookup that project-first skipped. Asserted on the call, not only on the result: a
    // short-circuit reads as correct on every ref the two containers do not both answer for.
    const notificationReads = [];
    t.mock.method(projects, 'getByEagleId', async () => shadowProject());
    t.mock.method(notifications, 'readForWrite', async (id) => {
      notificationReads.push(String(id));
      return notificationRow();
    });

    await admitParent(SHADOWED_NOTIFICATION_ID);

    assert.deepStrictEqual(notificationReads, [SHADOWED_NOTIFICATION_ID]);
  });

  await t.test('an ordinary project parent still resolves to the project', async () => {
    t.mock.method(projects, 'getByEagleId', async () =>
      ({ id: '207', eagleId: PROJECT_EAGLE_ID, read: PUBLIC_ACL }));
    t.mock.method(notifications, 'readForWrite', async () => null);

    assert.deepStrictEqual(await admitParent(PROJECT_EAGLE_ID),
      { id: '207', read: PUBLIC_ACL, kind: 'project' });
  });

  await t.test('a populated {_id} ref resolves as the bare id does', async () => {
    const asked = [];
    t.mock.method(projects, 'getByEagleId', async (_access, id) => { asked.push(id); return null; });
    t.mock.method(notifications, 'readForWrite', async () => notificationRow());

    const parent = await admitParent({ _id: SHADOWED_NOTIFICATION_ID, name: 'Sunny Ridge Quarry' });

    assert.strictEqual(parent.kind, 'notification');
    assert.deepStrictEqual(asked, [SHADOWED_NOTIFICATION_ID]);
  });

  await t.test('an empty ref reads neither container and logs no-ref once per call', async () => {
    let reads = 0;
    t.mock.method(projects, 'getByEagleId', async () => { reads++; return null; });
    t.mock.method(notifications, 'readForWrite', async () => { reads++; return null; });
    const warned = [];
    t.mock.method(logger, 'warn', (message, meta) => { warned.push(meta); });

    assert.strictEqual(await admitParent(null), null);
    assert.strictEqual(await admitParent(''), null);
    const noRef = { childId: null, project: NO_REF, notification: NO_REF };
    assert.deepStrictEqual({ reads, warned }, { reads: 0, warned: [noRef, noRef] });
  });
});

// eagle-api waits for a missing parent and gives up on a bad ref, so the two codes must not blur.
test('refusalCode — a well-formed ref is PARENT_NOT_FOUND, populated or bare', () => {
  assert.strictEqual(refusalCode(PROJECT_EAGLE_ID), 'PARENT_NOT_FOUND');
  assert.strictEqual(refusalCode({ _id: PROJECT_EAGLE_ID, name: 'Sunny Ridge Quarry' }), 'PARENT_NOT_FOUND');
});

test('refusalCode — a malformed or absent ref is PARENT_REF_INVALID', () => {
  assert.strictEqual(refusalCode('not-an-object-id'), 'PARENT_REF_INVALID');
  assert.strictEqual(refusalCode(null), 'PARENT_REF_INVALID');
  assert.strictEqual(refusalCode(''), 'PARENT_REF_INVALID');
});

/**
 * Stub both admission reads and the two made on a miss; return what was warned and the ids the miss reads
 * asked for. `native` is the DEMI-created notification holding the ref as its `eagleId`.
 */
function stubParents(t, { project = null, notification = null, native = null, stored = null } = {}) {
  const warned = [];
  const errored = [];
  const missReads = [];
  t.mock.method(projects, 'getByEagleId', async () => project);
  t.mock.method(notifications, 'readForWrite', async () => notification);
  t.mock.method(notifications, 'readForWriteByEagleId', async (id) => {
    missReads.push(id);
    return native;
  });
  t.mock.method(projects, 'readForWriteByEagleId', async (id) => {
    missReads.push(id);
    return stored;
  });
  t.mock.method(logger, 'warn', (message, meta) => { warned.push({ message, meta }); });
  t.mock.method(logger, 'error', (message, meta) => { errored.push({ message, meta }); });
  return { warned, errored, missReads };
}

// The refused child, a document, whose id the warn carries for a targeted repush.
const CHILD_ID = '58869abba4acd4014b81f55c';
const CHILD = { childId: CHILD_ID };

const refused = (project, notification) => ({
  message: '[parent-admit] parent not admitted',
  meta: { eagleId: PROJECT_EAGLE_ID, childId: CHILD_ID, project, notification }
});

test('admitParent — a refusal logs why, an admission reads nothing extra', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test('a parent in neither container logs missing for both', async () => {
    const { warned } = stubParents(t);

    assert.strictEqual(await admitParent(PROJECT_EAGLE_ID, CHILD), null);
    assert.deepStrictEqual(warned, [refused('missing', 'missing')]);
  });

  await t.test('a project row with no read[] logs hidden, not missing', async () => {
    const { warned } = stubParents(t, { stored: { id: '207', eagleId: PROJECT_EAGLE_ID } });

    assert.strictEqual(await admitParent(PROJECT_EAGLE_ID, CHILD), null);
    assert.deepStrictEqual(warned, [refused('hidden', 'missing')]);
  });

  await t.test('a sealed project row logs hidden', async () => {
    const { warned } = stubParents(t, {
      stored: { id: '207', eagleId: PROJECT_EAGLE_ID, read: ['compliance', 'sysadmin'], sealedAt: SEALED_AT }
    });

    assert.strictEqual(await admitParent(PROJECT_EAGLE_ID, CHILD), null);
    assert.deepStrictEqual(warned, [refused('hidden', 'missing')]);
  });

  await t.test('a sealed notification refuses its child and logs hidden', async () => {
    const { warned } = stubParents(t, {
      notification: { id: PROJECT_EAGLE_ID, read: ['compliance', 'sysadmin'], sealedAt: SEALED_AT }
    });

    assert.strictEqual(await admitParent(PROJECT_EAGLE_ID, CHILD), null);
    assert.deepStrictEqual(warned, [refused('missing', 'hidden')]);
  });

  // Stored ['compliance'] by a push from before the strip: the next push heals it, so it is a
  // parent at its Eagle read minus compliance, not a hidden one.
  await t.test('a project an Eagle push sealed is admitted at its Eagle read', async () => {
    const { warned } = stubParents(t, {
      stored: {
        id: '207', eagleId: PROJECT_EAGLE_ID, read: ['compliance'],
        sources: { eagle: { read: ['compliance', 'public'] } }
      }
    });

    assert.deepStrictEqual(await admitParent(PROJECT_EAGLE_ID, CHILD),
      { id: '207', read: ['public'], kind: 'project' });
    assert.deepStrictEqual(warned.map(w => w.message),
      ['[parent-admit] project stored sealed by an Eagle push, admitted at its Eagle read']);
  });

  await t.test('a project an Eagle push sealed with no Eagle read left is admitted at staff', async () => {
    stubParents(t, { stored: { id: '207', eagleId: PROJECT_EAGLE_ID, read: ['compliance'] } });

    assert.deepStrictEqual(await admitParent(PROJECT_EAGLE_ID, CHILD),
      { id: '207', read: ['staff'], kind: 'project' });
  });

  await t.test('a notification an Eagle push sealed is admitted at its Eagle read', async () => {
    const { warned } = stubParents(t, {
      notification: {
        id: PROJECT_EAGLE_ID, read: ['compliance'],
        sources: { eagle: { read: ['compliance', 'public'] } }
      }
    });

    assert.deepStrictEqual(await admitParent(PROJECT_EAGLE_ID, CHILD),
      { id: PROJECT_EAGLE_ID, read: ['public'], kind: 'notification' });
    assert.deepStrictEqual(warned, [{
      message: '[parent-admit] notification stored sealed by an Eagle push, admitted at its Eagle read',
      meta: { eagleId: PROJECT_EAGLE_ID, childId: CHILD_ID, notificationId: PROJECT_EAGLE_ID }
    }]);
  });

  await t.test('a DEMI-created notification is admitted by its Eagle id, as its own row id', async () => {
    const { warned, missReads } = stubParents(t, {
      native: { id: 'n-1', eagleId: PROJECT_EAGLE_ID, sourceSystem: 'demi', read: PUBLIC_ACL }
    });

    assert.deepStrictEqual(await admitParent(PROJECT_EAGLE_ID, CHILD),
      { id: 'n-1', read: PUBLIC_ACL, kind: 'notification' });
    assert.deepStrictEqual({ warned, missReads }, { warned: [], missReads: [PROJECT_EAGLE_ID] });
  });

  await t.test('a sealed DEMI-created notification refuses its child and logs hidden', async () => {
    const { warned } = stubParents(t, {
      native: { id: 'n-1', eagleId: PROJECT_EAGLE_ID, sourceSystem: 'demi', read: ['compliance'], sealedAt: SEALED_AT }
    });

    assert.strictEqual(await admitParent(PROJECT_EAGLE_ID, CHILD), null);
    assert.deepStrictEqual(warned, [refused('missing', 'hidden')]);
  });

  await t.test('a read-less notification refuses its child and logs hidden', async () => {
    const { warned } = stubParents(t, { notification: { id: PROJECT_EAGLE_ID } });

    assert.strictEqual(await admitParent(PROJECT_EAGLE_ID, CHILD), null);
    assert.deepStrictEqual(warned, [refused('missing', 'hidden')]);
  });

  await t.test('a project row that lands after the admission read logs visible', async () => {
    const { warned } = stubParents(t,
      { stored: { id: '207', eagleId: PROJECT_EAGLE_ID, read: PUBLIC_ACL } });

    assert.strictEqual(await admitParent(PROJECT_EAGLE_ID, CHILD), null);
    assert.deepStrictEqual(warned, [refused('visible', 'missing')]);
  });

  await t.test('a failed classify read still refuses, logs the failure at error and unknown',
    async () => {
      const { warned, errored } = stubParents(t);
      t.mock.method(projects, 'readForWriteByEagleId', async () => { throw new Error('503'); });

      assert.strictEqual(await admitParent(PROJECT_EAGLE_ID, CHILD), null);
      assert.deepStrictEqual(errored.map(e => ({ ...e.meta, stack: undefined })),
        [{ eagleId: PROJECT_EAGLE_ID, container: 'projects', error: '503', stack: undefined }]);
      assert.deepStrictEqual(warned, [refused('unknown', 'missing')]);
    });

  await t.test('a classify read that outlasts the bound refuses and logs unknown',
    { timeout: 5000 }, async (st) => {
      st.mock.timers.enable({ apis: ['setTimeout'] });
      const { warned } = stubParents(t);
      let reached;
      const readStarted = new Promise((resolve) => { reached = resolve; });
      t.mock.method(projects, 'readForWriteByEagleId', () => {
        reached();
        return new Promise(() => {});
      });

      const admitted = admitParent(PROJECT_EAGLE_ID, CHILD);
      await readStarted;
      st.mock.timers.tick(CLASSIFY_TIMEOUT_MS);

      assert.strictEqual(await admitted, null);
      assert.deepStrictEqual(warned.map(w => w.meta), [
        { eagleId: PROJECT_EAGLE_ID, container: 'projects',
          error: `timed out after ${CLASSIFY_TIMEOUT_MS} ms` },
        refused('unknown', 'missing').meta
      ]);
    });

  await t.test('an admitted project makes no further read and logs nothing', async () => {
    const { warned, missReads } = stubParents(t, {
      project: { id: '207', eagleId: PROJECT_EAGLE_ID, read: PUBLIC_ACL }
    });

    await admitParent(PROJECT_EAGLE_ID, CHILD);

    assert.deepStrictEqual({ warned, missReads }, { warned: [], missReads: [] });
  });

  await t.test('an admitted notification makes no further read and logs nothing', async () => {
    const { warned, missReads } = stubParents(t, { notification: notificationRow() });

    await admitParent(SHADOWED_NOTIFICATION_ID);

    assert.deepStrictEqual({ warned, missReads }, { warned: [], missReads: [] });
  });

  await t.test('a hidden notification that falls through to a same-id project is logged',
    async () => {
      const { warned, missReads } = stubParents(t, {
        project: shadowProject(),
        notification: { id: SHADOWED_NOTIFICATION_ID }
      });

      assert.strictEqual((await admitParent(SHADOWED_NOTIFICATION_ID, CHILD)).id, '353');
      assert.deepStrictEqual(missReads, []);
      assert.deepStrictEqual(warned, [{
        message: '[parent-admit] hidden notification passed its children to a same-id project',
        meta: { eagleId: SHADOWED_NOTIFICATION_ID, childId: CHILD_ID, projectId: '353' }
      }]);
    });

  await t.test('a hidden notification is logged when its project is admitted from an Eagle seal',
    async () => {
      const { warned } = stubParents(t, {
        notification: { id: PROJECT_EAGLE_ID, read: ['compliance', 'sysadmin'], sealedAt: SEALED_AT },
        stored: { id: '207', eagleId: PROJECT_EAGLE_ID, read: ['compliance'] }
      });

      assert.strictEqual((await admitParent(PROJECT_EAGLE_ID, CHILD)).id, '207');
      const meta = { eagleId: PROJECT_EAGLE_ID, childId: CHILD_ID, projectId: '207' };
      assert.deepStrictEqual(warned, [
        { message: '[parent-admit] project stored sealed by an Eagle push, admitted at its Eagle read', meta },
        { message: '[parent-admit] hidden notification passed its children to a same-id project', meta }
      ]);
    });

  const malformed = {
    message: '[parent-admit] parent not admitted',
    meta: { childId: CHILD_ID, project: MALFORMED_REF, notification: MALFORMED_REF }
  };

  await t.test('a ref that is not a 24-hex ObjectId reads nothing and logs malformed-ref',
    async () => {
      const { warned } = stubParents(t);
      let reads = 0;
      t.mock.method(projects, 'getByEagleId', async () => { reads++; return null; });

      assert.strictEqual(await admitParent('207\n[parent-admit] forged', CHILD), null);
      assert.deepStrictEqual({ reads, warned }, { reads: 0, warned: [malformed] });
    });

  await t.test('a populated {_id} that is not 24-hex logs malformed-ref', async () => {
    const { warned } = stubParents(t);

    assert.strictEqual(await admitParent({ _id: 'not-an-id', name: 'Quarry' }, CHILD), null);
    assert.deepStrictEqual(warned, [malformed]);
  });
});
