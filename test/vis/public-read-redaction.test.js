'use strict';

/**
 * `comments.author`, `projects.pins` and `readLevel` depend on `isAnonymous`, `pinsRead[]` and
 * `read[]` of the row itself, so only the redactor can withhold or derive them.
 */

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { redactForAccess, refusedWriteKeys } = require('../../src/vis/redact');

const ANONYMOUS = { level: 4, roles: ['public'] };
const STAFF = { level: 2, roles: ['staff'] };

function comment(overrides = {}) {
  return {
    id: '5b8bcf0d0f5e9c0019a7a1c2',
    periodId: '5b8bcf0d0f5e9c0019a7a1c1',
    projectId: '207',
    author: 'Jane Public',
    comment: 'The turbine setback is too small.',
    isAnonymous: false,
    eaoStatus: 'Published',
    isPublished: true,
    read: ['staff', 'idir', 'public'],
    ...overrides
  };
}

function project(overrides = {}) {
  return {
    id: '207',
    name: 'Nicomen Wind Energy',
    pins: [{ _id: '5cf00c03a266b7e187750001', name: 'Some Nation', province: 'BC' }],
    pinsRead: ['public'],
    isPublished: true,
    read: ['staff', 'idir', 'public'],
    ...overrides
  };
}

test('a comment author is withheld unless the comment is attributed', async (t) => {
  await t.test('an anonymous comment carries no name', () => {
    const out = redactForAccess('comments', comment({ isAnonymous: true }), ANONYMOUS);

    assert.ok(!('author' in out), 'the name must not reach an anonymous caller');
    assert.strictEqual(out.comment, 'The turbine setback is too small.',
      'the comment itself still does — otherwise this passes on an empty response');
  });

  await t.test('a comment with no isAnonymous at all carries no name either', () => {
    // The Eagle model defaults it to true, so absence means anonymous. `!== true` would publish it.
    const row = comment();
    delete row.isAnonymous;

    assert.ok(!('author' in redactForAccess('comments', row, ANONYMOUS)));
  });

  await t.test('an attributed comment carries the name', () => {
    const out = redactForAccess('comments', comment(), ANONYMOUS);

    assert.strictEqual(out.author, 'Jane Public');
  });

  await t.test('staff keep the attribution either way', () => {
    // The EAO needs to know who wrote an anonymous comment; the public does not.
    assert.strictEqual(
      redactForAccess('comments', comment({ isAnonymous: true }), STAFF).author, 'Jane Public');
  });

  await t.test('no response carries the ACL or the raw Eagle record', () => {
    const out = redactForAccess('comments',
      comment({ sources: { eagle: { author: 'Jane Public', eaoNotes: 'staff only' } } }), ANONYMOUS);

    assert.ok(!('read' in out));
    assert.ok(!('sources' in out));
  });
});

test('project pins are withheld unless pinsRead says public', async (t) => {
  await t.test('a public project with unpublished pins carries none', () => {
    const out = redactForAccess('projects', project({ pinsRead: ['sysadmin', 'staff'] }), ANONYMOUS);

    assert.ok(!('pins' in out), 'the project ACL must not be what publishes pins');
    assert.strictEqual(out.name, 'Nicomen Wind Energy', 'the rest of the project still renders');
  });

  await t.test('a project with no pinsRead at all carries none', () => {
    const row = project();
    delete row.pinsRead;

    assert.ok(!('pins' in redactForAccess('projects', row, ANONYMOUS)));
  });

  await t.test('pinsRead including public is what publishes them', () => {
    const out = redactForAccess('projects', project(), ANONYMOUS);

    assert.deepStrictEqual(out.pins,
      [{ _id: '5cf00c03a266b7e187750001', name: 'Some Nation', province: 'BC' }]);
  });

  await t.test('staff see whether the pins are published', () => {
    assert.strictEqual(redactForAccess('projects', project(), STAFF).pinsPublished, true);
    assert.strictEqual(
      redactForAccess('projects', project({ pinsRead: ['sysadmin', 'staff'] }), STAFF).pinsPublished, false);
  });

  await t.test('a project with no pinsRead reads as unpublished pins to staff', () => {
    const row = project();
    delete row.pinsRead;

    assert.strictEqual(redactForAccess('projects', row, STAFF).pinsPublished, false);
  });

  await t.test('an anonymous caller never sees pinsPublished, even when the pins are public', () => {
    const out = redactForAccess('projects', project(), ANONYMOUS);

    assert.ok(!('pinsPublished' in out));
    assert.ok('pins' in out, 'the pins themselves are public here, so only the flag is withheld');
  });

  await t.test('pinsRead itself is never returned', () => {
    assert.ok(!('pinsRead' in redactForAccess('projects', project(), ANONYMOUS)));
    assert.ok(!('pinsRead' in redactForAccess('projects', project(), STAFF)));
  });
});

test('readLevel names the row level for signed-in callers only', async (t) => {
  const IDIR = { level: 3, roles: ['public', 'idir'] };
  const ENTITIES = ['projects', 'documents', 'notifications', 'commentPeriods', 'updates', 'lists', 'users'];
  const row = (overrides = {}) => ({ id: '207', read: ['staff', 'idir', 'public'], ...overrides });

  await t.test('an anonymous caller never gets it, on any searched entity', () => {
    for (const entity of ENTITIES) {
      assert.ok(!('readLevel' in redactForAccess(entity, row(), ANONYMOUS)), entity);
      assert.strictEqual(redactForAccess(entity, row(), IDIR).readLevel, 'public',
        `${entity}: an IDIR caller does, so the anonymous check is not vacuous`);
    }
  });

  await t.test('each ladder ACL maps to its level name', () => {
    for (const [read, name] of [
      [['staff', 'idir', 'public'], 'public'],
      [['staff', 'idir'], 'idir'],
      [['staff'], 'staff'],
      [['team'], 'team']
    ]) {
      assert.strictEqual(redactForAccess('projects', row({ read }), IDIR).readLevel, name, read.join());
    }
  });

  await t.test('a stored readLevel is never served', () => {
    const stored = row({ read: ['staff'], readLevel: 'public' });
    assert.strictEqual(redactForAccess('projects', stored, STAFF).readLevel, 'staff');
    assert.ok(!('readLevel' in redactForAccess('projects', stored, ANONYMOUS)));
    assert.ok(!('readLevel' in redactForAccess('projects', row({ read: undefined, readLevel: 'public' }), STAFF)),
      'nor when there is no ACL to derive one from');
  });

  await t.test('a row with no read array carries no level', () => {
    for (const read of [undefined, 'public', null]) {
      assert.ok(!('readLevel' in redactForAccess('projects', row({ read }), STAFF)), String(read));
    }
  });

  await t.test('a compliance caller reads a sealed row as sealed', () => {
    const out = redactForAccess('documents', row({ read: ['compliance'] }), { level: 2, roles: ['compliance'] });
    assert.strictEqual(out.readLevel, 'sealed');
  });

  await t.test('no writer at any level may store it', () => {
    for (const entity of ENTITIES) {
      for (const level of [0, 1, 2, 3, 4]) {
        assert.deepStrictEqual(refusedWriteKeys(entity, { readLevel: 'public' }, { level }, row()),
          ['readLevel'], `${entity} at level ${level}`);
      }
    }
  });
});
