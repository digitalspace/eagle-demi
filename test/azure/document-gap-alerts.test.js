'use strict';

// A rule whose query misses its line still compiles and deploys, then stays quiet while documents go missing.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const { resourceBlock, withoutLineComments } = require('../helpers/bicep-resource');
const { loadIndex } = require('../helpers/load-index');
const documents = require('../../src/repositories/documents');
const { summaryLine } = require('../../src/jobs/store-sync');
const syncOut = require('../../src/sync-out');
const { logger } = require('../../src/utils/logger');

const ROOT = path.join(__dirname, '..', '..');
const read = (file) => withoutLineComments(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const OBSERVABILITY = read('azure/modules/observability.bicep');
const INTAKE = read('azure/modules/document-intake.bicep');

function queryOf(source, symbol) {
  const found = /query: (?:'''\n([\s\S]+?)'''|'(.+)'\n)/.exec(resourceBlock(source, symbol));
  assert.ok(found, `${symbol} declares a query`);
  return (found[1] ?? found[2]).trim();
}

/** True when `message` passes a KQL `where` expression, for the few operators these rules use. */
function passes(expression, message, columns = {}) {
  const js = expression
    .replace(/toint\(extract\("([^"]+)", 1, Message\)\)/g, 'count(/$1/)')
    .replace(/Message startswith ("[^"]*")/g, 'startsWith($1)')
    .replace(/Message contains ("[^"]*")/g, 'contains($1)')
    .replace(/Message matches regex "([^"]*)"/g, '/$1/.test(message)')
    .replace(/\band\b/g, '&&')
    .replace(/\bor\b/g, '||');
  const lower = message.toLowerCase();
  return vm.runInNewContext(js, {
    message,
    startsWith: (text) => lower.startsWith(text.toLowerCase()),
    contains: (text) => lower.includes(text.toLowerCase()),
    count: (pattern) => Number(pattern.exec(message)?.[1] ?? NaN),
    ...columns
  });
}

/** The `name = toint(extract(..))` columns of a KQL pipeline, read from `message`. */
function columnsOf(pipeline, message) {
  const found = [...pipeline.matchAll(/(\w+) = toint\(extract\("([^"]+)", 1, Message\)\)/g)];
  return Object.fromEntries(found.map(([, name, pattern]) => [name, Number(new RegExp(pattern).exec(message)?.[1] ?? NaN)]));
}

/** The line `enqueueQuietly` writes when `enqueue` behaves as `enqueue`. */
async function enqueueLine(t, enqueue) {
  t.mock.method(syncOut, 'enqueue', enqueue);
  const error = t.mock.method(logger, 'error', () => {});
  const done = syncOut.enqueueQuietly({ id: 'd1', projectId: 'p1' });
  t.mock.timers.tick(10 * 60 * 1000);
  await done;
  return error.mock.calls[0].arguments[0];
}

const syncOutWhere = () => {
  const query = queryOf(OBSERVABILITY, 'syncOutPoisonAlert');
  return query.slice(query.indexOf('| where ') + '| where '.length);
};

test('the sync-out alert fires on the line a failed re-send run logs', async (t) => {
  const { index } = loadIndex(t, 'SYNC_OUT_QUEUE', 'sync-out');
  t.mock.method(documents, 'listSyncPending', async () => { throw new Error('Cosmos is down'); });
  const error = t.mock.method(logger, 'error', () => {});

  await index.documentResend();

  const [line, meta] = error.mock.calls[0].arguments;
  assert.strictEqual(meta.error, 'Cosmos is down');
  assert.strictEqual(passes(syncOutWhere(), line), true, `must alert on ${line}`);
});

test('the sync-out alert fires on a failed job, a lost enqueue and an overdue document', async (t) => {
  const where = syncOutWhere();
  const resend = (overdue) => `[document-resend] pending=12 overdue=${overdue} queued=3 stray=1 held=2`;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bad = [
    '[sync-out] job failed eagle-document d1: Eagle answered 500',
    await enqueueLine(t, async () => { throw new Error('queue down'); }),
    await enqueueLine(t, () => new Promise(() => {})),
    resend(1),
    resend(10)
  ];
  for (const line of bad) assert.strictEqual(passes(where, line), true, `must alert on ${line}`);
  for (const line of [resend(0), '[extraction] enqueue failed']) {
    assert.strictEqual(passes(where, line), false, `must stay quiet on ${line}`);
  }
});

/** A summary line with every counter 0 but the ones given. */
function storeLine(fields) {
  const summary = {
    pass: 'recent', rows: 4, keys: 4, nrsObjects: 4, nrsBytes: 9, azureObjects: 4, azureBytes: 9,
    present: 4, toAzure: 0, toNrs: 0, nrsDeleted: 0, nrsRemoved: 0, azureRemoved: 0, conflict: 0, held: 0, noMd5: 0,
    deferred: 0, failed: 0, originalsRemoved: 0, ...fields
  };
  return summaryLine(summary);
}

const STORE_QUERY = queryOf(OBSERVABILITY, 'storeSyncAlert');
const statement = (name) => new RegExp(`^let ${name} = (.+);$`, 'm').exec(STORE_QUERY)?.[1] ?? '';

test('the store sync alert fires on removed originals and on keys a full pass left over', () => {
  const failing = statement('failing');
  const where = /\| where (failures .+?) \| summarize/.exec(failing)?.[1];
  assert.ok(where, 'the failing branch filters on the counts');
  const fires = (line) => passes(where, line, columnsOf(failing, line));

  for (const fields of [
    { originalsRemoved: 1 }, { pass: 'full', originalsRemoved: 5 }, { pass: 'full', deferred: 1 }, { failed: 1 }, { conflict: 1 }
  ]) {
    assert.strictEqual(fires(storeLine(fields)), true, `must alert on ${storeLine(fields)}`);
  }
  // A recent pass that runs out of time leaves the rest to the next tick; nrsRemoved is a backup key.
  for (const fields of [{}, { pass: 'full', nrsRemoved: 2, nrsDeleted: 3 }, { deferred: 7 }]) {
    assert.strictEqual(fires(storeLine(fields)), false, `must stay quiet on ${storeLine(fields)}`);
  }
});

test('the store sync alert fires when nrsDeleted rises between the last two full passes', () => {
  const passesRead = statement('fullPasses');
  const prefix = /Message startswith ("[^"]+")/.exec(passesRead)?.[0] ?? 'false';
  assert.strictEqual(passes(prefix, storeLine({ pass: 'full' })), true);
  assert.strictEqual(passes(prefix, storeLine({})), false, 'a recent pass counts only the keys of recent rows');
  assert.match(passesRead, /ago\(48h\) .+\| sort by TimeGenerated asc \| extend previous = prev\(gone\)$/);

  const rose = statement('rose');
  assert.match(rose, /^fullPasses \| top 1 by TimeGenerated \|/, 'only the newest pass is judged');
  const where = /\| where (.+?) \| project/.exec(rose)?.[1];
  const fires = (before, after) => {
    const count = (nrsDeleted) => columnsOf(passesRead, storeLine({ pass: 'full', nrsDeleted })).gone;
    return passes(where, '', { gone: count(after), previous: count(before) });
  };
  assert.strictEqual(fires(2, 3), true);
  assert.strictEqual(fires(3, 3), false, 'the same missing files must not alert every night');
  assert.strictEqual(fires(3, 1), false);
  assert.match(STORE_QUERY, /^union absent, failing, rose$/m);
});

/** Whether `rose` returns a row half an hour after the last of these nightly full passes, oldest first. */
function roseFires(...nights) {
  const pipeline = statement('fullPasses');
  const windowHours = Number(/ago\((\d+)h\)/.exec(pipeline)?.[1]);
  const [, ...filters] = pipeline.split(' | ').filter((stage) => stage.startsWith('where '));
  const read = nights.map((fields, night) => {
    const line = storeLine({ pass: 'full', ...fields });
    return { line, age: (nights.length - 1 - night) * 24 + 0.5, ...columnsOf(pipeline, line) };
  }).filter((row) => row.age < windowHours && filters.every((stage) => passes(stage.slice('where '.length), row.line, row)));
  const where = /\| where (.+?) \| project/.exec(statement('rose'))?.[1];
  return passes(where, '', { gone: read.at(-1)?.gone ?? NaN, previous: read.at(-2)?.gone ?? NaN });
}

const FAILED_NIGHT = { nrsDeleted: 0, failed: 1 };

test('the store sync alert reports files that left NRS across a failed night', () => {
  assert.strictEqual(roseFires({ nrsDeleted: 2 }, FAILED_NIGHT, { nrsDeleted: 3 }), true);
});

test('known false alarm: the store sync alert reports a rise after a failed night when no file left NRS', () => {
  assert.strictEqual(roseFires({ nrsDeleted: 2 }, FAILED_NIGHT, { nrsDeleted: 2 }), true);
});

test('the store sync alert reports no rise while the newest full pass is a failed one', () => {
  assert.strictEqual(roseFires({ nrsDeleted: 2 }, FAILED_NIGHT), false);
});

test('the intake attention alert fires on any number above 0 and on nothing else', () => {
  const query = queryOf(INTAKE, 'attentionAlert');
  const where = query.slice(query.indexOf('| where ') + '| where '.length);
  const fields = ['failed', 'cleanWaiting', 'awaitingOverHour', 'refusedNotMalicious'];
  const line = (counts) => `[intake] attention ${fields.map((f) => `${f}=${counts[f] ?? 0}`).join(' ')}`;

  for (const field of fields) {
    for (const n of [1, 10]) assert.strictEqual(passes(where, line({ [field]: n })), true, `${field}=${n}`);
  }
  assert.strictEqual(passes(where, line({})), false, 'a normal run');
  assert.strictEqual(passes(where, '[intake] month-to-date scannedBytes=5 capBytes=10'), false);

  const alert = resourceBlock(INTAKE, 'attentionAlert');
  assert.match(alert, /name: 'demi-intake-attention-\$\{environmentName\}'/);
  assert.match(alert, /enabled: true\n\s+scopes: \[ logsWorkspaceId \]/);
  assert.match(alert, /timeAggregation: 'Count'\n\s+operator: 'GreaterThan'\n\s+threshold: 0\n/);
  assert.match(alert, /actionGroups: \[ actionGroupId \]/);
});
