'use strict';

/** `az vm run-command invoke` returns the last 4 KB of output. These pin what a cut run may claim. */

const test = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, innerOf, withRunner, deletes, order } = require('../helpers/devbox-fake-az');

const CUT = /the start of the output was cut/;
const USE_MANAGED = /DEVBOX_RUN_MODE=managed/;

test('demi-devbox.sh with cut output', async (t) => {
  await t.test('a cut dry run stops apply before any write', () => {
    // The lost part holds the DIFFERS line, so going on would skip the data source and its reset.
    const r = run(['apply', '--only', 'documents', '--yes'],
      { env: { AZ_DS_DIFFERS: '1', AZ_NOISY: 'apply-search-definitions.js' } });
    assert.strictEqual(r.status, 1, r.stdout);
    assert.deepStrictEqual(order(r), ['dry']);
    assert.match(r.stderr, CUT);
    assert.match(r.stderr, USE_MANAGED);
    assert.strictEqual(deletes(r.calls).length, 1, 'the grant must still be revoked');
  });

  await t.test('a cut drift check fails and names managed mode', () => {
    const r = run(['drift'], { env: { AZ_NOISY: '--check' } });
    assert.strictEqual(r.status, 1, r.stdout);
    assert.match(r.stderr, CUT);
    assert.match(r.stderr, USE_MANAGED);
  });

  await t.test('a cut early data source PUT stops apply, without calling the PUT failed', () => {
    const r = run(['apply', '--datasources', 'demi-documents-ds', '--yes'],
      { env: { AZ_NOISY: 'put-search-datasources.js' } });
    assert.strictEqual(r.status, 1, r.stdout);
    assert.deepStrictEqual(order(r), ['datasource']);
    assert.match(r.stderr, CUT);
    assert.match(r.stderr, USE_MANAGED);
    assert.doesNotMatch(r.stderr, /PUT failed/);
  });

  await t.test('a cut live write that exits 0 warns and still resets the indexer', () => {
    // Stopping here would leave the new columns written and never filled.
    const r = run(['apply', '--only', 'documents', '--yes'], { env: { AZ_DS_DIFFERS: '1', AZ_NOISY: '--live' } });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(order(r), ['dry', 'index', 'datasource', 'indexers']);
    assert.match(r.stderr, CUT);
  });

  await t.test('a cut live write that fails stops before the indexer reset', () => {
    const r = run(['apply', '--only', 'documents', '--yes'],
      { env: { AZ_DS_DIFFERS: '1', AZ_LIVE_FAIL: '1', AZ_NOISY: '--live' } });
    assert.strictEqual(r.status, 1, r.stdout);
    assert.ok(!order(r).includes('indexers'));
    assert.match(r.stderr, /the write failed.*reason may be in the cut part/);
  });

  await t.test('a cut indexer run that exits 0 warns and exits 0', () => {
    const r = run(['apply', '--only', 'documents', '--yes'],
      { env: { AZ_DS_DIFFERS: '1', AZ_NOISY: 'reset-and-run-indexers.js' } });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stderr, /lines may be missing/);
    assert.match(r.stderr, CUT);
  });

  await t.test('a cut indexer run that fails says the reason may be in the cut part', () => {
    const r = run(['watch', '--datasources', 'demi-documents-ds'],
      { env: { AZ_INDEXER_INPROGRESS: '1', AZ_NOISY: 'reset-and-run-indexers.js' } });
    assert.strictEqual(r.status, 1, r.stdout);
    assert.match(r.stderr, /reset and run of documents-indexer failed.*reason may be in the cut part/);
  });

  await t.test('a cut run warns on one line and keeps the remote exit code', () => {
    const r = run(['run', '--', 'true'], { env: { AZ_RUN_LINES: '3000', AZ_RUN_EXIT: '4' } });
    assert.strictEqual(r.status, 4, r.stderr);
    assert.strictEqual(r.stderr.split('\n').filter(l => CUT.test(l)).length, 1, r.stderr);
  });

  await t.test('a whole run is not called cut, in either mode', () => {
    const invoke = run(['run', '--', 'true'], { env: { AZ_RUN_LINES: '1' } });
    assert.strictEqual(invoke.status, 0, invoke.stderr);
    assert.doesNotMatch(invoke.stderr, CUT);
    const managed = run(['run', '--', 'true'], { env: { AZ_RUN_LINES: '3000', DEVBOX_RUN_MODE: 'managed' } });
    assert.strictEqual(managed.status, 0, managed.stderr);
    assert.doesNotMatch(managed.stderr, CUT);
  });

  await t.test('output with no exit line is lost, not cut', () => {
    const r = run(['run', '--', 'true'], { env: { AZ_NOISY: 'demi-run', AZ_NO_EXIT_LINE: '1' } });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /its output was lost/);
    assert.doesNotMatch(r.stderr, CUT);
  });

  await t.test('names DEVBOX_RUNNER when managed mode alone would not help', () => {
    const r = withRunner('echo tail; echo DEMI_EXIT=0', ['run', '--', 'true']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stderr, /DEVBOX_RUN_MODE=managed.*DEVBOX_RUNNER unset/);
  });

  await t.test('the git pull does not fill the output with the files it brought', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demi-pull-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com'
    };
    const upstream = path.join(dir, 'upstream');
    const checkout = path.join(dir, 'checkout');
    const git = (...args) => execFileSync('git', args, { env, stdio: 'pipe' });
    git('init', '-q', upstream);
    git('-C', upstream, 'commit', '-q', '--allow-empty', '-m', 'first');
    git('clone', '-q', upstream, checkout);
    const files = Array.from({ length: 150 }, (_, i) => `a-file-with-an-ordinary-name-${i}.txt`);
    files.forEach(f => fs.writeFileSync(path.join(upstream, f), 'x\n'));
    git('-C', upstream, 'add', '.');
    git('-C', upstream, 'commit', '-q', '-m', 'second');

    const [payload] = run(['drift'], { env: { DEVBOX_CHECKOUT: checkout } }).payloads;
    const ran = spawnSync('bash', ['-c', innerOf(payload)], { encoding: 'utf8', env });
    assert.ok(fs.existsSync(path.join(checkout, files[0])), `the pull did not run: ${ran.stderr}`);
    assert.ok(ran.stdout.length < 4096, `${ran.stdout.length} bytes`);
  });
});
