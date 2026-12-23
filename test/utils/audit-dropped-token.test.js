'use strict';

// Audit loss is alerted on one token. The alert query lives in bicep and changes only on an infra
// deploy, while audit.js changes with the app, so the two are pinned together here: a new loss path
// that invents its own prefix, or an alert query that stops matching the token, fails this file.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const audit = require('../../src/utils/audit');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'utils', 'audit.js'), 'utf8');
const BICEP = fs.readFileSync(path.join(__dirname, '..', '..', 'azure', 'modules', 'audit-logs.bicep'), 'utf8');

test('the alert in audit-logs.bicep matches the token audit.js emits', () => {
  assert.strictEqual(audit.DROPPED, '[Audit] dropped');
  assert.ok(
    BICEP.includes(`Message contains "${audit.DROPPED}"`),
    `audit-logs.bicep must alert on ${audit.DROPPED}; the four loss paths all carry it`
  );
});

test('every warn or error audit.js logs builds its message from the token', () => {
  // In this file a warn or an error means rows were lost, so each one has to carry the token the
  // alert matches. The four paths the review found were four different prefixes, of which the alert
  // caught one: this is the assertion that keeps a fifth from being a fifth prefix.
  const calls = [...SRC.matchAll(/logger\.(warn|error)\(\s*(`[^`]*`|[^;]*?)[,)]/gs)]
    .map(([, level, message]) => ({ level, message }));

  assert.ok(calls.length >= 5, `expected audit.js's loss paths to be found, got ${calls.length}`);

  for (const { level, message } of calls) {
    assert.ok(
      message.includes('${DROPPED}'),
      `logger.${level} in audit.js means rows were lost and must build its message from DROPPED, got: ${message}`
    );
  }
});

test('the success line stays a debug line and out of the alert', () => {
  // `[Audit] flushed` is health, not loss. It must not pick up the token, or the alert pages on
  // every successful batch under LOG_LEVEL=debug.
  const [, flushed] = SRC.match(/logger\.debug\(\s*(`[^`]*`)/) || [];
  assert.ok(flushed && flushed.includes('flushed'), 'audit.js should log its one success line at debug');
  assert.ok(!flushed.includes('${DROPPED}'), 'the success line must not carry the loss token');
});

test('the token is interpolated, never spelled out a second time', () => {
  // A literal '[Audit] dropped' anywhere but the constant is a copy that can drift out of the alert.
  const literals = [...SRC.matchAll(/\[Audit\] dropped/g)];
  assert.strictEqual(literals.length, 1, 'only the DROPPED constant may spell the token out');
});
