'use strict';

// Each due Update goes through the claim: emailed once, only once due, never from a stale read. The
// in-memory store (helpers/updates-store) enforces the claim's condition, so the race is played out.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const projects = require('../../src/repositories/projects');
const updates = require('../../src/repositories/updates');
const notify = require('../../src/services/notify');
const { logger } = require('../../src/utils/logger');
const { updatesStore } = require('../helpers/updates-store');
const { parentProject, parentNotification } = require('../helpers/update-parents');
const updateDomain = require('../../src/domain/updates');
const { ctxFor } = require('../helpers/domain-ctx');
const script = () => require('../../src/scripts/announce-updates');
const run = (opts) => script().run(opts);

// Years before the wall clock, so a run that reads the clock instead of `now` gets it wrong.
const NOW = '2020-03-01T12:00:00.000Z';
const at = (minutes) => new Date(Date.parse(NOW) + minutes * 60000).toISOString();

const due = (id, extra = {}) => ({
  id, projectId: null, headline: `Update ${id}`, content: '<p>Body</p>', isPublished: true,
  status: 'published', publishDate: at(-60), dateAdded: at(-120), notifiedAt: null, notifyAttempts: 0,
  ...extra
});
/** A DEMI claim taken at `claimedAt`. */
const lease = (claimedAt, extra = {}) => ({
  notifiedAt: claimedAt, notifiedBy: 'demi', notifyClaimedAt: claimedAt, notifyAttempts: 1, ...extra
});

test('scheduled announce', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  /** Notify wired, every send recorded and answered with `outcome`. */
  function wire(outcome = notify.OUTCOME.SENT) {
    const sent = [];
    t.mock.method(notify, 'configured', () => true);
    t.mock.method(notify, 'updatePublished', async (item) => { sent.push({ ...item }); return outcome; });
    return sent;
  }

  await t.test('lists what the claim would take, published in the last 7 days, oldest first', async () => {
    wire();
    const { store } = updatesStore(t, []);
    let listed;
    t.mock.method(updates, 'listDueForNotify', async (now, limit) => { listed = { now, limit }; return []; });

    await run({ now: NOW });
    assert.deepStrictEqual(listed, { now: NOW, limit: 20 });
    assert.strictEqual(script().BATCH, 20);
    assert.strictEqual(store.size, 0);
  });


  await t.test('each due row is claimed, sent, and recorded as sent', async () => {
    const sent = wire();
    const { row } = updatesStore(t, [due('u1'), due('u2')]);

    const result = await run({ now: NOW });

    assert.deepStrictEqual(result, { due: 2 });
    assert.deepStrictEqual(sent.map(s => s.id).sort(), ['u1', 'u2']);
    for (const id of ['u1', 'u2']) {
      assert.strictEqual(row(id).notifiedBy, 'demi');
      assert.strictEqual(row(id).notifyClaimedAt, NOW);
      assert.strictEqual(row(id).notifySentAt, NOW);
      assert.strictEqual(row(id).notifyAttempts, 1);
    }
  });

  await t.test('a row under a parent that is not public is neither claimed nor sent', async () => {
    // Rows stored before the parent cap still say `public` under an unpublished project.
    const sent = wire();
    const parents = { 'p-private': ['sysadmin', 'staff'], 'p-public': ['public', 'sysadmin', 'staff'] };
    parentProject(t, (id) =>
      (parents[id] ? { id: `demi-${id}`, name: id, read: parents[id] } : null));
    parentNotification(t, async () => null);
    const { row } = updatesStore(t, [
      due('u-private', { projectId: 'p-private' }),
      due('u-public', { projectId: 'p-public' }),
      due('u-orphan', { projectId: 'p-unknown' })
    ]);

    await run({ now: NOW });

    assert.deepStrictEqual(sent.map(s => s.id), ['u-public']);
    assert.strictEqual(row('u-private').notifiedAt, null, 'left unclaimed for when the parent publishes');
    assert.strictEqual(row('u-orphan').notifiedAt, null, 'a parent DEMI does not hold is not public');
    assert.deepStrictEqual(
      ['u-private', 'u-orphan'].map(id => [row(id).notifySkippedAt, row(id).notifySkipReason]),
      [[NOW, 'parent-not-public'], [NOW, 'parent-missing']]);
  });

  await t.test('a row under a DEMI project id is sent only once that project is public', async () => {
    const sent = wire();
    parentProject(t, null);
    parentNotification(t, null);
    t.mock.method(projects, 'readForWrite', async (id) => ({ id, name: 'Sunny Ridge', read: id === '901' ? ['staff'] : ['public', 'staff'] }));
    const { row } = updatesStore(t, [due('u-private', { projectId: '901' }), due('u-public', { projectId: '902' })]);

    await run({ now: NOW });

    assert.deepStrictEqual(sent.map(s => s.id), ['u-public']);
    assert.strictEqual(row('u-private').notifySkipReason, 'parent-not-public');
  });

  await t.test('a full batch of rows the parent gate skipped does not hold back a newer due row', async () => {
    const sent = wire();
    parentProject(t, (id) => (id === 'p-public' ? { id: 'demi-p', name: 'Open', read: ['public'] } : null));
    parentNotification(t, null);
    const blocked = Array.from({ length: 21 }, (_, i) =>
      due(`b${String(i).padStart(2, '0')}`, { projectId: 'p-private', publishDate: at(-600 + i) }));
    updatesStore(t, [...blocked, due('fresh', { projectId: 'p-public', publishDate: at(-10) })]);

    await run({ now: NOW });
    assert.deepStrictEqual(sent, [], 'the first tick lists the 20 oldest, all skipped');

    await run({ now: at(1) });
    assert.deepStrictEqual(sent.map(s => s.id), ['fresh']);
  });

  await t.test('a row somebody else claimed first is not sent again', async () => {
    const sent = wire();
    updatesStore(t, [due('u1', { notifiedAt: at(-5), notifiedBy: 'eagle' }), due('u2')]);

    await run({ now: NOW });

    assert.deepStrictEqual(sent.map(s => s.id), ['u2']);
  });

  await t.test('a row archived or rescheduled after listing is not sent; an edited one is sent as edited',
    async () => {
      const sent = wire();
      const { row } = updatesStore(t, [due('archived'), due('rescheduled'), due('edited')], {
        // Once the due query has listed them, not before: the claim is what must catch the change.
        onQuery: (store, items) => {
          if (items.length === 0) return;
          store.set('archived', { ...store.get('archived'), isPublished: false, status: 'archived' });
          store.set('rescheduled', { ...store.get('rescheduled'), publishDate: at(24 * 60) });
          store.set('edited', { ...store.get('edited'), headline: 'Edited after listing' });
        }
      });

      await run({ now: NOW });

      assert.deepStrictEqual(sent.map(s => s.id), ['edited']);
      assert.strictEqual(sent[0].headline, 'Edited after listing', 'the claimed row is sent, not the listed one');
      assert.strictEqual(row('archived').notifiedAt, null, 'no claim taken');
      assert.strictEqual(row('rescheduled').notifiedAt, null, 'still unclaimed for its new date');
    });

  await t.test('the tick\'s own time decides what is due, not the wall clock', async () => {
    const sent = wire();
    updatesStore(t, [due('soon', { publishDate: at(1) })]);

    await run({ now: NOW });
    assert.deepStrictEqual(sent, [], 'not due at NOW');

    await run({ now: at(2) });
    assert.deepStrictEqual(sent.map(s => s.id), ['soon']);
  });

  await t.test('an Update written in DEMI and then published is emailed once its publishDate passes', async (t) => {
    // The row the domain writes (isPublished, status, its publishDate, notify fields null) must
    // pass the due list and the claim as a pushed row does.
    const sent = wire();
    parentProject(t, { id: 'demi-p', name: 'Open', read: ['public', 'staff', 'sysadmin'] });
    parentNotification(t, null);
    const { row } = updatesStore(t, []);
    const staff = ctxFor(['staff']);

    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(NOW) });
    const created = await updateDomain.create(staff, { projectId: '5c1f7a3e9b1d2c0012340001', headline: 'Open house' });
    assert.strictEqual(created.status, 'ok', JSON.stringify(created));
    const id = created.value.id;
    const published = await updateDomain.update(staff, id, { status: 'published', publishDate: at(30) });
    t.mock.timers.reset();
    assert.strictEqual(published.status, 'ok', JSON.stringify(published));
    assert.strictEqual(row(id).sourceSystem, 'demi');
    assert.strictEqual(row(id).publishDate, at(30), 'scheduled, not stamped with the write time');

    await run({ now: NOW });
    assert.deepStrictEqual(sent, [], 'not due before its publishDate');
    assert.strictEqual(row(id).notifiedAt, null);

    await run({ now: at(31) });
    assert.deepStrictEqual(sent.map(s => s.id), [id]);
    assert.strictEqual(sent[0].headline, 'Open house');
    assert.strictEqual(row(id).notifiedBy, 'demi');
    assert.strictEqual(row(id).notifySentAt, at(31));
  });

  await t.test('a refused send (4xx) keeps the claim, is recorded, and is never retried', async () => {
    const sent = wire(notify.OUTCOME.REJECTED);
    const { row } = updatesStore(t, [due('u1')]);

    await run({ now: NOW });
    await run({ now: at(31) });
    await run({ now: at(120) });

    assert.strictEqual(sent.length, 1);
    assert.strictEqual(row('u1').notifyFailedAt, NOW);
    assert.strictEqual(row('u1').notifiedAt, NOW, 'the claim is held');
  });

  await t.test('a send with no answer is retried after the lease runs out, three times in all', async () => {
    const sent = wire(notify.OUTCOME.FAILED);
    const errors = [];
    t.mock.method(logger, 'error', (msg, meta) => { errors.push({ msg, meta }); });
    const { row } = updatesStore(t, [due('u1')]);

    await run({ now: NOW });
    await run({ now: at(10) });
    assert.strictEqual(sent.length, 1, 'the lease is still live after 10 minutes');

    await run({ now: at(31) });
    await run({ now: at(62) });
    await run({ now: at(93) });
    await run({ now: at(200) });

    assert.strictEqual(sent.length, 3);
    assert.strictEqual(row('u1').notifyAttempts, 3);
    assert.strictEqual(row('u1').notifySentAt, undefined);
    assert.deepStrictEqual(errors.map(e => e.msg), ['[Update Controller] notify gave up']);
  });

  await t.test('a claim a killed run left behind is taken over once its lease runs out', async () => {
    const sent = wire();
    const { row } = updatesStore(t, [due('u1', {
      notifiedAt: at(-40), notifiedBy: 'demi', notifyClaimedAt: at(-40), notifyAttempts: 1
    })]);

    await run({ now: NOW });

    assert.deepStrictEqual(sent.map(s => s.id), ['u1']);
    assert.strictEqual(row('u1').notifyAttempts, 2);
    assert.strictEqual(row('u1').notifySentAt, NOW);
  });

  await t.test('a lease on its last attempt cannot be taken over, even from a stale list', async () => {
    const { row } = updatesStore(t, [due('u1', lease(at(-40), { notifyAttempts: 3 }))]);

    assert.strictEqual(await updates.claimForNotify('u1', NOW), null);
    assert.strictEqual(row('u1').notifyAttempts, 3);
  });

  await t.test('a sent row is never sent again, however old its claim', async () => {
    const sent = wire();
    updatesStore(t, [due('u1', {
      notifiedAt: at(-90), notifiedBy: 'demi', notifyClaimedAt: at(-90), notifySentAt: at(-90), notifyAttempts: 1
    })]);

    await run({ now: NOW });

    assert.deepStrictEqual(sent, []);
  });

  await t.test('a withdrawal whose cancellation got no answer is retried until it goes out', async () => {
    wire();
    const cancelled = [];
    const outcomes = [notify.OUTCOME.FAILED, notify.OUTCOME.SENT];
    t.mock.method(notify, 'updateCancelled', async (item) => { cancelled.push(item.id); return outcomes.shift(); });
    const withdrawn = (id, extra) => due(id, {
      isPublished: false, status: 'archived', notifiedAt: at(-60), notifiedBy: 'demi',
      notifyClaimedAt: at(-60), notifySentAt: at(-60), notifyAttempts: 1, ...extra
    });
    const { row } = updatesStore(t, [
      withdrawn('w1'),
      withdrawn('done', { notifyCancelledAt: at(-30) }),
      withdrawn('backfilled', { notifiedBy: 'backfill' }),
      withdrawn('old', { notifyClaimedAt: at(-8 * 24 * 60) })
    ]);

    await run({ now: NOW });
    await run({ now: at(5) });
    await run({ now: at(10) });

    assert.deepStrictEqual(cancelled, ['w1', 'w1']);
    assert.strictEqual(row('w1').notifyCancelledAt, at(5));
  });

  await t.test('dark: no query, no claim', async () => {
    const sent = wire();
    notify.configured.mock.mockImplementation(() => false);
    const { patches } = updatesStore(t, [due('u1')]);
    let listed = 0;
    t.mock.method(updates, 'listDueForNotify', async () => { listed++; return []; });

    assert.deepStrictEqual(await run({ now: NOW }), { due: 0 });
    assert.strictEqual(listed, 0);
    assert.deepStrictEqual(patches, []);
    assert.deepStrictEqual(sent, []);
  });
});

test('the due list', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const DAY = 24 * 60;
  const ids = (rows) => rows.map(r => r.id);

  await t.test('unclaimed rows: published, due, in the last 7 days by publishDate, oldest first', async () => {
    updatesStore(t, [
      due('newer', { publishDate: at(-60) }),
      due('older', { publishDate: at(-6 * DAY) }),
      due('stale', { publishDate: at(-8 * DAY) }),
      due('scheduled', { publishDate: at(60) }),
      due('draft', { status: 'draft' }),
      due('legacy', { status: null }),
      due('private', { isPublished: false }),
      due('taken', { notifiedAt: at(-5), notifiedBy: 'eagle' })
    ]);

    assert.deepStrictEqual(ids(await updates.listDueForNotify(NOW, 20)), ['older', 'newer']);
  });

  await t.test('a row the parent gate skipped is not listed until the mark is cleared', async () => {
    const { store } = updatesStore(t, [
      due('skipped', { publishDate: at(-90), notifySkippedAt: at(-30), notifySkipReason: 'parent-not-public' }),
      due('cleared', { publishDate: at(-80), notifySkippedAt: null }),
      due('fresh', { publishDate: at(-70) })
    ]);
    assert.deepStrictEqual(ids(await updates.listDueForNotify(NOW, 20)), ['cleared', 'fresh']);

    store.set('skipped', { ...store.get('skipped'), notifySkippedAt: null });
    assert.deepStrictEqual(ids(await updates.listDueForNotify(NOW, 20)), ['skipped', 'cleared', 'fresh']);
  });

  await t.test('a DEMI lease is windowed from its claim, not from publishDate', async () => {
    updatesStore(t, [
      due('oldNews', { publishDate: at(-30 * DAY), ...lease(at(-40)) }),
      due('oldClaim', { publishDate: at(-60), ...lease(at(-8 * DAY)) }),
      due('live', lease(at(-10))),
      due('sent', lease(at(-40), { notifySentAt: at(-40) })),
      due('refused', lease(at(-40), { notifyFailedAt: at(-40) })),
      due('spent', lease(at(-40), { notifyAttempts: 3 })),
      due('eagle', lease(at(-40), { notifiedBy: 'eagle' }))
    ]);

    assert.deepStrictEqual(ids(await updates.listDueForNotify(NOW, 20)), ['oldNews']);
  });

  await t.test('retries come first, and the list stops at the limit', async () => {
    updatesStore(t, [
      due('fresh1', { publishDate: at(-90) }),
      due('fresh2', { publishDate: at(-80) }),
      due('fresh3', { publishDate: at(-70) }),
      due('lease', lease(at(-40))),
      due('cancel', { isPublished: false, status: 'archived', ...lease(at(-50)) })
    ]);

    assert.deepStrictEqual(ids(await updates.listDueForNotify(NOW, 4)), ['cancel', 'lease', 'fresh1', 'fresh2']);
  });

  await t.test('short pages are followed to the limit', async () => {
    const { queries } = updatesStore(t, ['a', 'b', 'c', 'd', 'e'].map((id, i) => due(id, { publishDate: at(-100 + i) })),
      { pageSize: 2 });

    assert.deepStrictEqual(ids(await updates.listDueForNotify(NOW, 4)), ['a', 'b', 'c', 'd']);
    const fresh = queries.filter(q => /ORDER BY c\.publishDate/.test(q.spec.query));
    assert.deepStrictEqual(fresh.map(q => q.options.continuationToken), [undefined, '2']);
  });

  await t.test('and stop at the page cap, saying so', async () => {
    const warnings = [];
    t.mock.method(logger, 'warn', (msg) => { warnings.push(msg); });
    updatesStore(t, Array.from({ length: 15 }, (_, i) => due(`r${String(i).padStart(2, '0')}`, { publishDate: at(-100 + i) })),
      { pageSize: 1 });

    assert.strictEqual((await updates.listDueForNotify(NOW, 20)).length, 10);
    assert.deepStrictEqual(warnings, ['[updates] due list stopped at the page cap']);
  });
});
