'use strict';

// Audit loss is alerted on one token. The bicep query moves only on an infra deploy and audit.js
// moves with the app, so the two are pinned together: either one drifting fails this file.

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
  // Here a warn or an error means rows were lost, so each must carry the token the alert matches.
  // Four prefixes once existed and the alert caught one; this keeps a fifth from being a fifth.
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
  // Health, not loss: with the token it would page on every batch under LOG_LEVEL=debug.
  const [, flushed] = SRC.match(/logger\.debug\(\s*(`[^`]*`)/) || [];
  assert.ok(flushed && flushed.includes('flushed'), 'audit.js should log its one success line at debug');
  assert.ok(!flushed.includes('${DROPPED}'), 'the success line must not carry the loss token');
});

test('the token is interpolated, never spelled out a second time', () => {
  // A literal '[Audit] dropped' anywhere but the constant is a copy that can drift out of the alert.
  const literals = [...SRC.matchAll(/\[Audit\] dropped/g)];
  assert.strictEqual(literals.length, 1, 'only the DROPPED constant may spell the token out');
});
