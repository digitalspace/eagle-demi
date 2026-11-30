'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const config = require('../../src/config');
const { syncWorkDocs } = require('../../src/scripts/sync-works');
const { TRACK_OWNED } = require('../../src/merge/track-record');
const { workDocOf } = require('../../src/seed/track-mappers');
const { fakeWorks, useWorks, preconditionFailed } = require('../helpers/track-sync-fakes');
const { logger } = require('../../src/utils/logger');

const PULL_START = 1762675200000;
const NOW = '2026-11-10T00:00:00.000Z';
const nestedWork = () => structuredClone(require('../fixtures/track-records/new_work_two_phases.json').work);
const storedDoc = (pushStamps, over = {}) =>
  ({ ...workDocOf(nestedWork(), { projectId: '207', pushStamps, updatedAt: NOW }), ...TRACK_OWNED, ...over });

const writeOn = (t) => {
  const held = config.worksWrite;
  config.worksWrite = true;
  t.after(() => { config.worksWrite = held; });
};
const sync = (works, opts = {}) => syncWorkDocs('207', works, { pushedAt: PULL_START, live: true, now: NOW, ...opts });
const idsSaved = (fake) => fake.saved.map(doc => doc.id);

const GUID = '00000000-0000-0000-0000-000000000000';
const ROLE = { is_active: true, role: { name: 'Officer / Analyst' },
  staff: { full_name: 'Staff One', email: 'staff.one@example.invalid', idir_user_id: GUID, phone: '000-000-0000' } };
const ENTRY = { team: 'Team One',
  staff: [{ name: 'Staff One', role: 'Officer / Analyst', username: `${GUID}@idir`, email: 'staff.one@example.invalid' }] };
const KEPT = { team: 'Team One', staff: [{ name: 'Staff One', role: 'Work Lead', username: null, email: null }] };
const withStaff = (staffRoles, over = {}) => ({ ...nestedWork(), eao_team: { name: 'Team One' }, staff_roles: staffRoles, ...over });
const staffDoc = (entries) => ({ id: 'track-staff', projectId: '207', kind: 'track-staff', ...TRACK_OWNED, works: entries });
const inEnvironment = (t, name) => {
  const held = config.environmentName;
  config.environmentName = name;
  t.after(() => { config.environmentName = held; });
};

test('with WORKS_WRITE off the container is never called', async (t) => {
  const fake = useWorks(t, fakeWorks());

  await sync([nestedWork()]);

  assert.deepStrictEqual(fake.calls, []);
});

test('a nightly create carries source and owner track', async (t) => {
  writeOn(t);
  const fake = useWorks(t, fakeWorks());

  const counts = await sync([nestedWork()]);

  assert.strictEqual(counts.written, 1);
  assert.deepStrictEqual(fake.saved.map(doc => [doc.id, doc.projectId, doc.source, doc.owner]),
    [['track-2001', '207', 'track', 'track'], ['track-staff', '207', 'track', 'track']]);
});

test('nightly leaves a sheet-owned work alone', async (t) => {
  writeOn(t);
  const sheet = { id: 'sheet-a', projectId: '207', source: 'sheet', owner: 'sheet', phases: [] };
  const fake = useWorks(t, fakeWorks([sheet]));

  const counts = await sync([]);

  assert.deepStrictEqual(fake.saved, [], 'and no empty staff document is created');
  assert.deepStrictEqual(counts, { written: 0, unchanged: 0, stale: 0, adopted: 0, failed: 0 });
});

test('a document a push stamped after the pull started is left alone and counted stale', async (t) => {
  writeOn(t);
  const fake = useWorks(t, fakeWorks([storedDoc({ work: PULL_START + 1 }, { simpleTitle: 'Pushed' })]));

  const counts = await sync([nestedWork()]);

  assert.strictEqual(counts.stale, 1);
  assert.deepStrictEqual(idsSaved(fake), ['track-staff']);
});

test('a rewrite keeps the stored push stamps', async (t) => {
  writeOn(t);
  const stamps = { work: PULL_START - 1, 'phase:3001': PULL_START - 2 };
  const fake = useWorks(t, fakeWorks([storedDoc(stamps, { simpleTitle: 'Older title' })]));

  await sync([nestedWork()]);

  assert.deepStrictEqual(fake.saved[0].pushStamps, stamps);
  assert.strictEqual(fake.saved[0].simpleTitle, 'North Pit');
});

test('a document equal to Track\'s work is not written again', async (t) => {
  writeOn(t);
  const fake = useWorks(t, fakeWorks([storedDoc({ work: PULL_START - 1 }, { updatedAt: '2026-01-01T00:00:00.000Z' })]));

  const counts = await sync([nestedWork()]);

  assert.strictEqual(counts.unchanged, 1);
  assert.deepStrictEqual(idsSaved(fake), ['track-staff']);
});

test('a stored work Track no longer returns is tombstoned with its stamps', async (t) => {
  writeOn(t);
  const fake = useWorks(t, fakeWorks([storedDoc({ work: PULL_START - 1 })]));

  await sync([]);

  assert.deepStrictEqual(fake.saved.map(doc => [doc.id, doc.deleted, doc.pushStamps]),
    [['track-2001', true, { work: PULL_START - 1 }]]);
});

test('a missing work a push stamped after the pull started is kept and counted stale', async (t) => {
  writeOn(t);
  const fake = useWorks(t, fakeWorks([storedDoc({ work: PULL_START + 1 })]));

  const counts = await sync([]);

  assert.strictEqual(counts.stale, 1);
  assert.deepStrictEqual(fake.saved, []);
});

test('a dry run reads the container and writes nothing', async (t) => {
  writeOn(t);
  const fake = useWorks(t, fakeWorks());

  const counts = await sync([nestedWork()], { live: false });

  assert.strictEqual(counts.written, 1);
  assert.deepStrictEqual(fake.saved, []);
});

test('on test the project gets one staff document holding each work\'s team and staff', async (t) => {
  writeOn(t);
  inEnvironment(t, 'test');
  const fake = useWorks(t, fakeWorks());

  await sync([withStaff([ROLE])]);

  const [workDoc, ...rest] = fake.saved;
  assert.deepStrictEqual(rest, [staffDoc({ 'track-2001': ENTRY })]);
  assert.deepStrictEqual(Object.keys(workDoc).filter(key => /staff|team/i.test(key)), [],
    'the work document itself carries no staff');
});

test('a failed staff read keeps that work\'s stored entry and refreshes the others', async (t) => {
  writeOn(t);
  inEnvironment(t, 'test');
  const fake = useWorks(t, fakeWorks([staffDoc({ 'track-2001': KEPT })]));

  await sync([withStaff(null), withStaff([ROLE], { id: 2002 })]);

  assert.deepStrictEqual(idsSaved(fake), ['track-2001', 'track-2002', 'track-staff']);
  assert.deepStrictEqual(fake.saved[2], staffDoc({ 'track-2001': KEPT, 'track-2002': ENTRY }));
});

test('a project with no Track works left gets an empty staff document, never a tombstone', async (t) => {
  writeOn(t);
  inEnvironment(t, 'test');
  const fake = useWorks(t, fakeWorks([storedDoc({ work: PULL_START - 1 }), staffDoc({ 'track-2001': KEPT })]));

  await sync([]);

  assert.deepStrictEqual(idsSaved(fake), ['track-2001', 'track-staff']);
  assert.strictEqual(fake.saved[0].deleted, true);
  assert.deepStrictEqual(fake.saved[1], staffDoc({}));
});

test('a staff document equal to the stored one is not written again', async (t) => {
  writeOn(t);
  inEnvironment(t, 'test');
  const fake = useWorks(t, fakeWorks([staffDoc({ 'track-2001': ENTRY })]));

  await sync([withStaff([ROLE])]);

  assert.deepStrictEqual(idsSaved(fake), ['track-2001']);
});

test('a staff document write that keeps losing its etag race is one logged failure', async (t) => {
  writeOn(t);
  inEnvironment(t, 'test');
  t.mock.method(logger, 'warn', () => {});
  const error = t.mock.method(logger, 'error', () => {});
  const fake = fakeWorks();
  useWorks(t, { ...fake, save: async (doc, opts) => {
    if (doc.id === 'track-staff') throw preconditionFailed();
    return fake.save(doc, opts);
  } });

  const counts = await sync([withStaff([ROLE])]);

  assert.deepStrictEqual([counts.written, counts.failed], [1, 1]);
  assert.deepStrictEqual(error.mock.calls.map(c => c.arguments[0]), ['[track-works] staff 207 not written']);
});

test('a staff document write that lands is no failure', async (t) => {
  writeOn(t);
  inEnvironment(t, 'test');
  const error = t.mock.method(logger, 'error', () => {});
  useWorks(t, fakeWorks());

  const counts = await sync([withStaff([ROLE])]);

  assert.deepStrictEqual([counts.written, counts.failed], [1, 0]);
  assert.deepStrictEqual(error.mock.calls, []);
});

test('on prod no staff document is written', async (t) => {
  writeOn(t);
  inEnvironment(t, 'prod');
  const fake = useWorks(t, fakeWorks());

  await sync([withStaff([ROLE])]);

  assert.deepStrictEqual(idsSaved(fake), ['track-2001']);
});
