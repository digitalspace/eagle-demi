'use strict';

// `repositories/documents` loaded first, in a fresh process: an eager `./projects` require in
// `parent-gate` closes a cycle back here and leaves `holdLevel` and `DELETED_CEILING` undefined.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SRC = path.join(__dirname, '..', '..', 'src');

const SCRIPT = `
const documents = require(${JSON.stringify(path.join(SRC, 'repositories', 'documents'))});
const { transformDocument } = require(${JSON.stringify(path.join(SRC, 'seed', 'transform'))});
const { resolveProjectAcl } = require(${JSON.stringify(path.join(SRC, 'merge', 'project'))});
const existing = { id: 'd1', levelHeldAt: '2026-10-01T00:00:00.000Z', read: ['team'], ownRead: ['team'] };
const held = transformDocument({ _id: 'd1', read: ['staff', 'sysadmin'] }, '207', new Map(), { existing });
process.stdout.write(JSON.stringify({
  holdLevel: typeof documents.holdLevel,
  held: held.read,
  deleted: resolveProjectAcl({ read: ['public'] }, true)
}));
`;

test('documents loads first without leaving the hold or the deleted ceiling undefined', () => {
  const out = JSON.parse(execFileSync(process.execPath, ['-e', SCRIPT], {
    env: { ...process.env, NODE_ENV: 'test' }, encoding: 'utf8'
  }));

  assert.strictEqual(out.holdLevel, 'function');
  assert.deepStrictEqual(out.held, ['team']);
  assert.deepStrictEqual(out.deleted, ['staff']);
});
