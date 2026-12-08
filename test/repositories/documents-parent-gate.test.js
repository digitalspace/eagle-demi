'use strict';

// A document under a notification the caller cannot read is hidden whatever its own `read[]`, unless
// a credential grant names it or that notification.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const documents = require('../../src/repositories/documents');
const { forgetParents } = require('../../src/repositories/parent-gate');
const { resolveAccess } = require('../../src/helpers/access-sql');

const N1 = { id: 'n1', read: ['staff', 'sysadmin'] };
const D7 = { id: 'd7', projectId: 'n1', read: ['staff', 'idir', 'public'], isPublished: true };
const D9 = { id: 'd9', projectId: 'n1', read: ['staff'], isPublished: false };

const anonymous = () => resolveAccess({});
const staff = () => resolveAccess({ user: { realm_access: { roles: ['staff'] } } });
function granted(scope) {
  const access = resolveAccess({ user: { realm_access: { roles: [] } } });
  access.credentials = [{ scope, levels: [2] }];
  return access;
}

/**
 * Parent scans see N1; a documents query answers `row` minus what `@hiddenNotifications` names, and
 * a single-row read answers `row` as the SQL ACL would. Returns every documents spec.
 */
function stored(t, row) {
  forgetParents();
  t.after(() => forgetParents());
  const specs = [];
  const bound = spec => Object.fromEntries(spec.parameters.map(p => [p.name, p.value]));
  t.mock.method(cosmos, 'query', async (container, spec) => {
    if (container === 'notifications') return { items: [N1] };
    if (container !== documents.CONTAINER) return { items: [] };
    specs.push(spec);
    const hidden = bound(spec)['@hiddenNotifications'] || [];
    return { items: hidden.includes(row.projectId) ? [] : [structuredClone(row)] };
  });
  t.mock.method(cosmos, 'queryValue', async (_container, spec) => { specs.push(spec); return 0; });
  t.mock.method(cosmos, 'queryFirst', async () => structuredClone(row));
  t.mock.method(cosmos, 'readItem', async () => structuredClone(row));
  return specs;
}

test('an anonymous caller cannot read a public document under a staff-only notification', async (t) => {
  stored(t, D7);
  const access = anonymous();

  assert.strictEqual(await documents.getById(access, 'd7', 'n1'), null, 'point read');
  assert.strictEqual(await documents.getById(access, 'd7'), null, 'read by id alone');
});

test('staff read the same document, published, both ways', async (t) => {
  stored(t, D7);
  const access = staff();

  assert.strictEqual((await documents.getById(access, 'd7', 'n1')).isPublished, true);
  assert.strictEqual((await documents.getById(access, 'd7')).isPublished, true);
});

test('anonymous list and count carry the hidden notification inside the gate clause', async (t) => {
  const specs = stored(t, D7);
  const access = anonymous();

  await documents.listVisible(access, {});
  await documents.countVisible(access, {});

  for (const spec of specs) {
    assert.ok(spec.query.includes('(NOT IS_DEFINED(c.projectId) OR IS_NULL(c.projectId) OR ' +
      'NOT ARRAY_CONTAINS(@hiddenNotifications, c.projectId)'), spec.query);
    assert.deepStrictEqual(spec.parameters.find(p => p.name === '@hiddenNotifications').value, ['n1']);
  }
});

test('an anonymous read by id list leaves out a document under a staff-only notification', async (t) => {
  stored(t, D7);
  const access = anonymous();

  assert.deepStrictEqual(await documents.listByIds(access, ['d7'], ['n1']), [], 'chunk parents');
  assert.deepStrictEqual(await documents.listByIdsUnscoped(access, ['d7'], 'c.id'), [], 'bulk download');
});

test('parentGate: false leaves the notification gate off', async (t) => {
  stored(t, D7);

  const rows = await documents.listByIdsUnscoped(anonymous(), ['d7'], 'c.id', { parentGate: false });

  assert.deepStrictEqual(rows.map(row => row.id), ['d7']);
});

test('a document grant reads its staff document under the hidden notification, both ways', async (t) => {
  stored(t, D9);
  const access = granted({ type: 'document', ids: ['d9'] });

  assert.strictEqual((await documents.getById(access, 'd9', 'n1')).id, 'd9', 'point read');
  assert.strictEqual((await documents.getById(access, 'd9')).id, 'd9', 'read by id alone');
});

test('a project-scope grant on the notification opens the gate clause for its rows', async (t) => {
  const specs = stored(t, D9);

  await documents.listVisible(granted({ type: 'project', ids: ['n1'] }), {});

  const gate = /\(NOT IS_DEFINED\(c\.projectId\) OR IS_NULL\(c\.projectId\) OR NOT ARRAY_CONTAINS\(@hiddenNotifications, c\.projectId\) OR \(+c\.projectId IN \((@gateCred\w+)\)/
    .exec(specs[0].query);
  assert.ok(gate, specs[0].query);
  assert.strictEqual(specs[0].parameters.find(p => p.name === gate[1]).value, 'n1');
});
