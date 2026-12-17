'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const config = require('../../src/config');
const { logger } = require('../../src/utils/logger');
const { runSource } = require('../../src/sync-in');
const { parseArgs } = require('../../src/scripts/sync-source');

const RECORD_ID = 'sync-run-fake';
const START = Date.parse('2026-01-02T03:04:05.000Z');

const row = (n, extra = {}) => ({
  id: `fake-${n}`, projectId: `p${n}`, read: ['staff'], source: { system: 'fake' }, ...extra
});
const rowsOf = (count) => Array.from({ length: count }, (_, n) => row(n));
const goodRun = (rows) => ({ finishedAt: '2026-01-01T00:00:00.000Z', rows, counts: { requested: rows } });
const recordWith = (lastGood) => ({ id: RECORD_ID, type: 'cache', body: { source: 'fake', lastRun: {}, lastGood } });

test('runSource', async (t) => {
  const savedSources = config.enrichmentSources;
  t.afterEach(() => {
    t.mock.restoreAll();
    config.enrichmentSources = savedSources;
  });

  /**
   * A fake source and run-record store. `seen` holds what was collected, written, saved and logged;
   * `run` starts the source with a clock that moves 500 ms per reading.
   */
  function wire({ rows = rowsOf(4), counts = { requested: 4, missing: 0 }, enabled = true, record = null,
    collect, write, get, put } = {}) {
    config.enrichmentSources = enabled ? ['wildfire', 'fake'] : ['wildfire'];
    const seen = { collected: [], written: [], saved: new Map(), lines: [] };
    for (const level of ['info', 'warn', 'error']) {
      t.mock.method(logger, level, (message) => { seen.lines.push({ level, message }); });
    }
    const fake = {
      name: 'fake',
      collect: async (args) => {
        seen.collected.push(args);
        return collect ? collect() : { rows, counts };
      },
      write: async (out) => {
        seen.written.push(...out);
        return write ? write(out) : out.length;
      }
    };
    const cache = {
      get: async (id) => (get ? get() : id === RECORD_ID ? record : null),
      put: async (id, doc) => {
        if (put) await put();
        seen.saved.set(id, doc);
      }
    };
    let clock = START - 500;
    const now = () => { clock += 500; return clock; };
    seen.run = (options) => runSource('fake', options, { sources: { fake }, cache, now });
    seen.body = () => seen.saved.get(RECORD_ID)?.body;
    return seen;
  }

  const fails = (message) => { throw new Error(message); };

  await t.test('a live run stores the rows, the run record and one summary line', async () => {
    const seen = wire();

    const summary = await seen.run({ live: true });

    const times = { startedAt: '2026-01-02T03:04:05.000Z', finishedAt: '2026-01-02T03:04:05.500Z', durationMs: 500 };
    const counts = { requested: 4, missing: 0 };
    assert.deepStrictEqual(summary, { source: 'fake', mode: 'live', result: 'written', rows: 4, failures: 0, counts, ...times });
    assert.deepStrictEqual(seen.collected, [{ syncedAt: times.startedAt }]);
    assert.deepStrictEqual(seen.written.map(r => r.id), ['fake-0', 'fake-1', 'fake-2', 'fake-3']);
    assert.deepStrictEqual(seen.body(), {
      source: 'fake',
      lastRun: { result: 'written', rows: 4, counts, error: null, ...times },
      lastGood: { finishedAt: times.finishedAt, rows: 4, counts }
    });
    // The alert query matches this text.
    assert.deepStrictEqual(seen.lines, [{
      level: 'info',
      message: '[sync-in] source=fake mode=live result=written rows=4 failures=0 requested=4 missing=0 durationMs=500'
    }]);
  });

  await t.test('a live run of a source that is switched off does not call the source or save a record', async () => {
    const seen = wire({ enabled: false });

    const summary = await seen.run({ live: true });

    assert.strictEqual(summary.result, 'skipped:disabled');
    assert.strictEqual(seen.collected.length, 0);
    assert.strictEqual(seen.written.length, 0);
    assert.strictEqual(seen.saved.size, 0);
  });

  await t.test('a dry run works with the switch off, and writes and saves nothing', async () => {
    const seen = wire({ enabled: false });

    const summary = await seen.run();

    assert.strictEqual(summary.mode, 'dry');
    assert.strictEqual(summary.result, 'dry');
    assert.strictEqual(summary.rows, 4);
    assert.strictEqual(seen.written.length, 0);
    assert.strictEqual(seen.saved.size, 0);
  });

  await t.test('a failed dry run saves no record', async () => {
    const seen = wire({ rows: [] });

    await assert.rejects(seen.run(), /no rows/);

    assert.strictEqual(seen.saved.size, 0);
  });

  await t.test('an unknown name rejects, an inherited object key included', async () => {
    const deps = { sources: { fake: {} } };

    await assert.rejects(runSource('nope', {}, deps), /unknown source: nope/);
    await assert.rejects(runSource('constructor', {}, deps), /unknown source: constructor/);
  });

  const badRows = [
    ['no rows', [], /no rows/],
    ['rows that are not a list', undefined, /no rows/],
    ['a row with no id', [row(0), row(1, { id: undefined })], /row #1: no id/],
    ['two rows with one id', [row(0), row(1), row(0, { projectId: 'p9' })], /row fake-0: duplicate id/],
    ['a row with no projectId', [row(0), row(1, { projectId: null })], /row fake-1: no projectId/],
    ['a row with no read list', [row(0), row(1, { read: undefined })], /row fake-1: empty read list/],
    ['a row nobody may read', [row(0), row(1, { read: [] })], /row fake-1: empty read list/],
    ['a row of another source', [row(0), row(1, { source: { system: 'nrpti' } })], /row fake-1: source\.system is not fake/]
  ];
  for (const [label, rows, message] of badRows) {
    await t.test(`${label} fails a live run before any write`, async () => {
      const seen = wire({ collect: () => ({ rows, counts: {} }) });

      await assert.rejects(seen.run({ live: true }), message);

      assert.strictEqual(seen.written.length, 0);
    });
  }

  await t.test('under half the rows of the last good run fails before any write', async () => {
    const seen = wire({ record: recordWith(goodRun(9)) });

    await assert.rejects(seen.run({ live: true }), /4 rows is under half of the last good run \(9\)/);

    assert.strictEqual(seen.written.length, 0);
  });

  await t.test('the drop guard applies to a dry run', async () => {
    const seen = wire({ record: recordWith(goodRun(9)) });

    await assert.rejects(seen.run(), /under half/);
  });

  await t.test('exactly half the rows of the last good run is written', async () => {
    const seen = wire({ record: recordWith(goodRun(8)) });

    await seen.run({ live: true });

    assert.strictEqual(seen.written.length, 4);
  });

  await t.test('allowDrop writes the smaller set and makes it the new last good run', async () => {
    const seen = wire({ record: recordWith(goodRun(9)) });

    await seen.run({ live: true, allowDrop: true });

    assert.strictEqual(seen.written.length, 4);
    assert.strictEqual(seen.body().lastGood.rows, 4);
  });

  await t.test('a record of a source that has only failed sets no guard and is not reported', async () => {
    const seen = wire({ record: recordWith(null) });

    await seen.run({ live: true });

    assert.strictEqual(seen.written.length, 4);
    assert.deepStrictEqual(seen.lines.map(l => l.level), ['info']);
  });

  const malformed = [
    ['no body', { id: RECORD_ID }],
    ['no lastGood', { id: RECORD_ID, body: {} }],
    ['a row count that is text', recordWith({ rows: '900' })],
    ['no row count', recordWith({})]
  ];
  for (const [label, record] of malformed) {
    await t.test(`a stored record with ${label} is reported, and the good run replaces it`, async () => {
      const seen = wire({ record });

      await seen.run({ live: true });

      assert.match(seen.lines.find(l => l.level === 'warn')?.message ?? '', /source=fake run record is malformed/);
      assert.strictEqual(seen.body().lastGood.rows, 4);
    });
  }

  for (const stored of [3, 0, undefined]) {
    await t.test(`a write that reports ${stored} of 4 rows stored fails the run`, async () => {
      const seen = wire({ record: recordWith(goodRun(5)), write: () => stored });

      await assert.rejects(seen.run({ live: true }), new RegExp(`stored ${stored} of 4 rows`));

      assert.strictEqual(seen.body().lastRun.result, 'failed');
      assert.deepStrictEqual(seen.body().lastGood, goodRun(5));
    });
  }

  await t.test('a failed live run keeps the last good run, rethrows and logs the failure', async () => {
    const upstream = new Error('CORE answered 503');
    const seen = wire({ record: recordWith(goodRun(5)), collect: () => { throw upstream; } });

    await assert.rejects(seen.run({ live: true }), (err) => err === upstream);

    assert.deepStrictEqual(seen.body().lastGood, goodRun(5));
    assert.strictEqual(seen.body().lastRun.result, 'failed');
    assert.strictEqual(seen.body().lastRun.error, 'CORE answered 503');
    // The alert query matches this text.
    assert.deepStrictEqual(seen.lines, [{
      level: 'error',
      message: '[sync-in] source=fake mode=live result=failed rows=0 failures=1 durationMs=500 error=CORE answered 503'
    }]);
  });

  await t.test('a long error of many lines is one line of 300 characters in the record and the log', async () => {
    const seen = wire({ collect: () => fails(`first\r\n\tsecond\n${'x'.repeat(500)}`) });

    await assert.rejects(seen.run({ live: true }));

    const { error } = seen.body().lastRun;
    assert.strictEqual(error.length, 300);
    assert.match(error, /^first second x+$/);
    assert.ok(seen.lines[0].message.endsWith(` error=${error}`));
  });

  await t.test('a run record that cannot be read fails the run and is not overwritten', async () => {
    const seen = wire({ get: () => fails('cosmos is down') });

    await assert.rejects(seen.run({ live: true }), /cosmos is down/);

    assert.strictEqual(seen.written.length, 0);
    assert.strictEqual(seen.saved.size, 0);
  });

  await t.test('a run record that cannot be saved does not fail a good run, and is logged', async () => {
    const seen = wire({ put: () => fails('no space') });

    const summary = await seen.run({ live: true });

    assert.strictEqual(summary.result, 'written');
    assert.deepStrictEqual(seen.lines.map(l => l.level), ['error', 'info']);
    assert.match(seen.lines[0].message, /run record not saved: no space/);
  });

  await t.test('a run record that cannot be saved does not hide why the run failed', async () => {
    const seen = wire({ collect: () => fails('CORE answered 503'), put: () => fails('no space') });

    await assert.rejects(seen.run({ live: true }), /CORE answered 503/);
  });
});

test('sync-source command line', async (t) => {
  await t.test('a bare name is a dry run with the drop guard on', () => {
    assert.deepStrictEqual(parseArgs(['core']), { name: 'core', live: false, allowDrop: false });
  });

  await t.test('each flag sets its own option', () => {
    assert.deepStrictEqual(parseArgs(['core', '--live']), { name: 'core', live: true, allowDrop: false });
    assert.deepStrictEqual(parseArgs(['--allow-drop', 'core']), { name: 'core', live: false, allowDrop: true });
  });

  await t.test('no name, a second name and an unknown flag are refused with the usage line', () => {
    assert.throws(() => parseArgs(['--live']), /no source named\nusage:/);
    assert.throws(() => parseArgs(['core', 'nrpti']), /unknown argument: nrpti\nusage:/);
    assert.throws(() => parseArgs(['core', '--dry-run']), /unknown argument: --dry-run\nusage:/);
  });
});
