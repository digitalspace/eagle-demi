'use strict';

// The fake Cosmos applies each query's clauses, so what a caller may see is observed in the
// response; the faked index calls expose the OData filter too.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const querystring = require('node:querystring');

// First: the logger's uncaughtException handler would swallow a load failure here into a green run.
const updatesController = require('../../../src/controllers/native/updates');
const notificationsController = require('../../../src/controllers/native/notifications');
const cosmos = require('../../../src/db/cosmos-nosql');
const aiSearch = require('../../../src/search/ai-search');
const audit = require('../../../src/utils/audit');
const updates = require('../../../src/repositories/updates');
const { filterFor } = require('../../../src/helpers/access-odata');
const { resolveAccess } = require('../../../src/helpers/access-sql');
const { makeRes } = require('../../../src/http/router');
const { recordEvents } = require('../../helpers/record-events');
const { logger } = require('../../../src/utils/logger');

const STAFF = { realm_access: { roles: ['staff'] } };
const ANON = resolveAccess({ query: {}, headers: {}, header: () => undefined });

const PROJECT_EAGLE_ID = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const HIDDEN_EAGLE_ID = 'cccccccccccccccccccccccc';
// An API key scoped to both projects by their Track ids, which the updates container does not hold.
const SCOPED = { projectScope: ['p1', 'p2'] };

const CONTAINERS = {
  // Live: u1, u4, u6 (u6 has the null status the backfill leaves). u2 draft, u3 scheduled: staff only.
  // u5 is public, but its parent project p2 is staff-only, so it is hidden below staff.
  updates: [
    // u1 and u4 store `pinned` and the C&E flag as the mirror writes them; the rest lack both.
    { id: 'u1', projectId: PROJECT_EAGLE_ID, type: 'News', headline: 'Bridge opens', documentUrl: '/doc/a.pdf', pinned: false, complianceAndEnforcement: false, read: ['public'], status: 'published', publishDate: '2026-01-02T00:00:00.000Z', dateAdded: '2026-01-02T00:00:00.000Z' },
    { id: 'u2', projectId: PROJECT_EAGLE_ID, type: 'News', headline: 'Draft', documentUrl: '/doc/b.pdf', read: ['public'], status: 'draft', publishDate: '2026-01-03T00:00:00.000Z', dateAdded: '2026-01-03T00:00:00.000Z' },
    { id: 'u3', type: 'News', headline: 'Scheduled', documentUrl: null, read: ['public'], status: 'published', publishDate: '2999-01-01T00:00:00.000Z', dateAdded: '2026-01-01T00:00:00.000Z' },
    { id: 'u4', type: 'Notice', headline: 'Pinned notice', documentUrl: '', pinned: true, complianceAndEnforcement: true, read: ['public'], status: 'published', publishDate: '2025-12-01T00:00:00.000Z', dateAdded: '2025-12-01T00:00:00.000Z' },
    { id: 'u5', projectId: HIDDEN_EAGLE_ID, type: 'News', headline: 'Quarry approved', documentUrl: '/doc/c.pdf', read: ['public'], status: 'published', publishDate: '2026-01-04T00:00:00.000Z', dateAdded: '2026-01-04T00:00:00.000Z' },
    { id: 'u6', type: 'Bulletin', headline: 'Old bulletin', documentUrl: null, read: ['public'], status: null, publishDate: '2025-06-01T00:00:00.000Z', dateAdded: '2025-06-01T00:00:00.000Z' }
  ],
  notifications: [
    { id: 'n1', name: 'Pipeline notice', type: 'Industrial', region: 'Peace', decision: 'Approved', decisionDate: '2025-12-20T00:00:00.000Z', proponent: 'Zed Pipelines', read: ['public'], notificationReceivedDate: '2026-02-01T00:00:00.000Z' },
    { id: 'n2', name: 'Mine notice', type: 'Mines', region: 'Skeena', decision: null, decisionDate: '13/45/2025', proponent: 'Acme Mining', read: ['public'], notificationReceivedDate: '2026-03-01T00:00:00.000Z' },
    { id: 'n-staff', name: 'Unreleased notice', type: 'Transport', region: 'Coast', decision: 'Declined', decisionDate: '2026-01-06T00:00:00.000Z', proponent: null, read: ['staff'], notificationReceivedDate: '2026-04-01T00:00:00.000Z' }
  ],
  projects: [
    { id: 'p1', eagleId: PROJECT_EAGLE_ID, name: 'Site C', decisionDate: '2026-01-03T00:00:00.000Z', read: ['public'] },
    { id: 'p2', eagleId: HIDDEN_EAGLE_ID, name: 'Unreleased quarry', decisionDate: '2026-01-05T00:00:00.000Z', read: ['staff'] },
    { id: 'p3', name: 'Future decision', decisionDate: '2999-01-01T00:00:00.000Z', read: ['public'] }
  ]
};

function param(spec, name) {
  const found = spec.parameters.find(p => p.name === name);
  return found && found.value;
}

// The updates live gate, which admits a row with no status, as `liveClause` does.
const LIVE_GATE = /\(NOT IS_DEFINED\(c\.status\) OR IS_NULL\(c\.status\) OR \(c\.status = (@\w+) AND c\.publishDate <= (@\w+)\)\)/;

/** Rows of `container` the query admits. A query with no role arm (a system read) admits every role. */
function admitted(container, given) {
  const roles = given.parameters.filter(p => p.name.startsWith('@role')).map(p => p.value);
  const tests = [];
  const gate = given.query.match(LIVE_GATE);
  if (gate) {
    const [status, now] = gate.slice(1).map(name => param(given, name));
    tests.push(row => row.status === undefined || row.status === null || (row.status === status && row.publishDate <= now));
  }
  const spec = { ...given, query: given.query.replace(LIVE_GATE, '') };
  for (const [, field, name] of spec.query.matchAll(/c\.(\w+) = (@\w+)/g)) {
    tests.push(row => row[field] === param(spec, name));
  }
  for (const [, field, name] of spec.query.matchAll(/c\.(\w+) <= (@\w+)/g)) {
    tests.push(row => row[field] <= param(spec, name));
  }
  for (const [, field, name] of spec.query.matchAll(/c\.(\w+) >= (@\w+)/g)) {
    tests.push(row => row[field] >= param(spec, name));
  }
  for (const [, not, field] of spec.query.matchAll(/(\(NOT )?\(\(IS_DEFINED\(c\.(\w+)\) AND NOT IS_NULL\(c\.\w+\)\) AND c\.\w+ != ''\)/g)) {
    const filled = row => row[field] !== undefined && row[field] !== null && row[field] !== '';
    tests.push(row => filled(row) !== Boolean(not));
  }
  for (const [, field, names] of spec.query.matchAll(/c\.(\w+) IN \(([@\w, ]+)\)/g)) {
    const values = names.split(', ').map(name => param(spec, name));
    tests.push(row => values.includes(row[field]));
  }
  for (const [, not, field] of spec.query.matchAll(/(\(NOT )?\(IS_BOOL\(c\.(\w+)\) AND c\.\w+ = true\)/g)) {
    tests.push(row => (row[field] === true) !== Boolean(not));
  }
  if (spec.query.includes('c.pinned = true')) tests.push(row => row.pinned === true);
  if (spec.query.includes('c.pinned = false')) tests.push(row => row.pinned !== true);
  if (spec.query.includes('NOT ARRAY_CONTAINS(@hiddenParents, c.projectId)')) {
    tests.push(row => !row.projectId || !param(spec, '@hiddenParents').includes(row.projectId));
  }

  const rows = CONTAINERS[container]
    .filter(row => roles.length === 0 || row.read.some(r => roles.includes(r)))
    .filter(row => tests.every(match => match(row)));
  const order = spec.query.match(/ORDER BY c\.(\w+) (ASC|DESC)/);
  if (!order) return rows;
  const [, field, dir] = order;
  // As Cosmos: ORDER BY drops a row lacking the field, and null sorts before every string.
  const key = row => (row[field] === null ? '' : `~${row[field]}`);
  return rows.filter(row => row[field] !== undefined)
    .sort((a, b) => key(a).localeCompare(key(b)) * (dir === 'DESC' ? -1 : 1));
}

/** A `SELECT c.a, c.b FROM` keeps only those fields, so a read that drops `vis` loses its dials as Cosmos would. */
function projected(query) {
  const listed = query.match(/^SELECT ((?:c\.\w+, )*c\.\w+) FROM/);
  if (!listed) return row => row;
  const fields = listed[1].split(', ').map(field => field.slice(2));
  return row => Object.fromEntries(fields.filter(field => field in row).map(field => [field, row[field]]));
}

function fakeStores(t, { ranked = [] } = {}) {
  updates.forgetParents();
  const searches = [];
  t.mock.method(cosmos, 'query', async (container, spec, opts = {}) => {
    const rows = admitted(container, spec);
    if (spec.query.includes('COUNT(1)')) return { items: [rows.length] };
    return { items: structuredClone(rows.slice(0, opts.maxItemCount || rows.length).map(projected(spec.query))) };
  });
  t.mock.method(cosmos, 'queryFirst', async (container, spec) => structuredClone(admitted(container, spec)[0] || null));
  t.mock.method(cosmos, 'readItem', async (container, id) =>
    structuredClone(CONTAINERS[container].find(row => row.id === id) || null));
  const index = async (opts) => {
    searches.push(opts);
    return { count: ranked.length, items: ranked.map(id => ({ id })) };
  };
  t.mock.method(aiSearch, 'searchActivities', index);
  t.mock.method(aiSearch, 'searchNotifications', index);
  return { searches };
}

async function call(handler, qs, { user, id } = {}) {
  const req = { query: querystring.parse(qs), params: { id }, headers: {}, header: () => undefined, user };
  const res = makeRes('test');
  await handler(req, res);
  return { status: res.statusCode, headers: res.headers, body: res.body ? JSON.parse(res.body) : undefined };
}

const ids = body => body.map(row => row.id);

test('native updates list', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const list = updatesController.getUpdates;

  await t.test('anonymous sees only live rows; staff sees drafts and scheduled rows too', async (t) => {
    fakeStores(t);
    assert.deepStrictEqual(ids((await call(list, '')).body).sort(), ['u1', 'u4', 'u6']);
    assert.deepStrictEqual(ids((await call(list, '', { user: STAFF })).body).sort(), ['u1', 'u2', 'u3', 'u4', 'u5', 'u6']);
  });

  await t.test('count=true counts the live rows only', async (t) => {
    fakeStores(t);
    const res = await call(list, 'count=true');
    assert.strictEqual(res.headers['x-total-count'], '3');
  });

  await t.test('page and pageSize page the sorted list', async (t) => {
    fakeStores(t);
    const res = await call(list, 'sort=dateAdded&pageSize=2&page=2', { user: STAFF });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(ids(res.body), ['u3', 'u1']);
  });

  await t.test('a sort key off the allow-list is refused', async (t) => {
    fakeStores(t);
    assert.strictEqual((await call(list, 'sort=projectName')).status, 400);
  });

  // In the window: u4 (Dec 1), u3, u1, u2 (Jan 3, the end day itself). u5 (Jan 4) is past it.
  const WINDOW = 'dateAddedStart=2025-12-01&dateAddedEnd=2026-01-03';

  await t.test('dateAdded range, hasDocumentUrl and sort=headline narrow and order the list', async (t) => {
    fakeStores(t);
    const filled = await call(list, `${WINDOW}&hasDocumentUrl=true&sort=headline`, { user: STAFF });
    assert.strictEqual(filled.status, 200);
    assert.deepStrictEqual(ids(filled.body), ['u1', 'u2']);
    assert.deepStrictEqual(ids((await call(list, `${WINDOW}&hasDocumentUrl=true&sort=-headline`, { user: STAFF })).body), ['u2', 'u1']);
    // null and '' both read as no document.
    assert.deepStrictEqual(ids((await call(list, `${WINDOW}&hasDocumentUrl=false&sort=headline`, { user: STAFF })).body), ['u4', 'u3']);
  });

  await t.test('sort=type orders by type', async (t) => {
    fakeStores(t);
    assert.deepStrictEqual(ids((await call(list, 'sort=-type&count=true')).body), ['u4', 'u1', 'u6']);
  });

  await t.test('sort=pinned orders by the pinned flag', async (t) => {
    fakeStores(t);
    const res = await call(list, 'sort=-pinned&count=true');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(ids(res.body), ['u4', 'u1']);
    assert.deepStrictEqual(ids((await call(list, 'sort=pinned')).body), ['u1', 'u4']);
  });

  await t.test('sort=status orders by status', async (t) => {
    fakeStores(t);
    const res = await call(list, `project=${PROJECT_EAGLE_ID}&sort=status`, { user: STAFF });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(ids(res.body), ['u2', 'u1']);
    assert.deepStrictEqual(ids((await call(list, `project=${PROJECT_EAGLE_ID}&sort=-status`, { user: STAFF })).body), ['u1', 'u2']);
  });

  await t.test('the q path re-reads the ranked ids in pinned order', async (t) => {
    fakeStores(t, { ranked: ['u5', 'u4', 'u2', 'u3', 'u1'] });
    const res = await call(list, 'q=bridge&sort=-pinned', { user: STAFF });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(ids(res.body), ['u4', 'u1']);
  });

  await t.test('sort=status keeps a row whose status is null, first', async (t) => {
    fakeStores(t);
    const res = await call(list, 'sort=status&count=true', { user: STAFF });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(ids(res.body).slice(0, 2), ['u6', 'u2']);
    assert.strictEqual(res.body.length, 6);
  });

  await t.test('project= repeated matches any of the projects', async (t) => {
    fakeStores(t);
    const res = await call(list, `project=${PROJECT_EAGLE_ID}&project=${HIDDEN_EAGLE_ID}&sort=dateAdded&count=true`, { user: STAFF });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(ids(res.body), ['u1', 'u2', 'u5']);
    assert.strictEqual(res.headers['x-total-count'], '3');
  });

  await t.test('the q path sends repeated projects to the index and re-reads them', async (t) => {
    const { searches } = fakeStores(t, { ranked: ['u5', 'u4', 'u2', 'u3', 'u1'] });
    const res = await call(list, `q=bridge&project=${PROJECT_EAGLE_ID}&project=${HIDDEN_EAGLE_ID}`, { user: STAFF });
    assert.strictEqual(res.status, 200);
    // u4 and u3 have no project; the Cosmos re-read drops them though the index ranked them.
    assert.deepStrictEqual(ids(res.body), ['u5', 'u2', 'u1']);
    assert.ok(searches[0].filter.includes(`search.in(projectId, '${PROJECT_EAGLE_ID},${HIDDEN_EAGLE_ID},p1,p2', ',')`), searches[0].filter);
  });

  await t.test('complianceAndEnforcement=true keeps flagged rows; false keeps the rest, unflagged rows included', async (t) => {
    fakeStores(t);
    const on = await call(list, 'complianceAndEnforcement=true&count=true');
    assert.strictEqual(on.status, 200);
    assert.deepStrictEqual(ids(on.body), ['u4']);
    assert.strictEqual(on.headers['x-total-count'], '1');
    // u1 stores false; u2, u3, u5 and u6 have no flag at all.
    assert.deepStrictEqual(ids((await call(list, 'complianceAndEnforcement=false&sort=dateAdded', { user: STAFF })).body), ['u6', 'u3', 'u1', 'u2', 'u5']);
  });

  await t.test('the q path re-reads complianceAndEnforcement in Cosmos; the index has no such column', async (t) => {
    const { searches } = fakeStores(t, { ranked: ['u5', 'u4', 'u2', 'u3', 'u1'] });
    assert.deepStrictEqual(ids((await call(list, 'q=bridge&complianceAndEnforcement=true', { user: STAFF })).body), ['u4']);
    assert.deepStrictEqual(ids((await call(list, 'q=bridge&complianceAndEnforcement=false', { user: STAFF })).body), ['u5', 'u2', 'u3', 'u1']);
    assert.doesNotMatch(searches[0].filter, /complianceAndEnforcement/);
  });

  await t.test('complianceAndEnforcement takes true or false, once', async (t) => {
    fakeStores(t);
    assert.match((await call(list, 'complianceAndEnforcement=yes')).body.error, /complianceAndEnforcement takes only true or false/);
    assert.match((await call(list, 'complianceAndEnforcement=true&complianceAndEnforcement=false')).body.error, /more than once: complianceAndEnforcement/);
  });

  await t.test('the q path sends the range to the index and re-reads with presence and sort', async (t) => {
    const { searches } = fakeStores(t, { ranked: ['u5', 'u4', 'u2', 'u3', 'u1'] });
    const res = await call(list, `q=bridge&${WINDOW}&hasDocumentUrl=true&sort=headline`, { user: STAFF });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(ids(res.body), ['u1', 'u2']);
    assert.match(searches[0].filter, /\(dateAdded ge 2025-12-01T00:00:00\.000Z\) and \(dateAdded le 2026-01-03T23:59:59\.999Z\)/);
  });

  await t.test('a bad day, a bad presence value or a repeated range is refused', async (t) => {
    fakeStores(t);
    assert.match((await call(list, 'dateAddedStart=2026-02-30')).body.error, /dateAddedStart takes one day/);
    assert.match((await call(list, 'hasDocumentUrl=yes')).body.error, /hasDocumentUrl takes only true or false/);
    assert.match((await call(list, 'dateAddedEnd=2026-01-01&dateAddedEnd=2026-01-02')).body.error, /more than once: dateAddedEnd/);
  });

  await t.test('project= filters projectId and joins the project name', async (t) => {
    fakeStores(t);
    const res = await call(list, `project=${PROJECT_EAGLE_ID}`);
    assert.deepStrictEqual(ids(res.body), ['u1']);
    assert.strictEqual(res.body[0].projectName, 'Site C');
    assert.strictEqual(res.body[0].projectEagleId, PROJECT_EAGLE_ID);
  });

  /** `rows` added to `container` until the test ends. */
  const holding = (t, container, ...rows) => {
    CONTAINERS[container].push(...rows);
    t.after(() => rows.forEach(row => CONTAINERS[container].splice(CONTAINERS[container].indexOf(row), 1)));
  };
  const live = (id, projectId) => ({
    id, projectId, type: 'News', headline: 'Trail work', read: ['public'], status: 'published',
    publishDate: '2026-01-05T00:00:00.000Z', dateAdded: '2026-01-05T00:00:00.000Z'
  });

  for (const [what, asked] of [['Eagle', PROJECT_EAGLE_ID], ['DEMI', 'p1']]) {
    await t.test(`project=<${what} id> finds and counts updates stored under either id, each with the project's name`, async (t) => {
      fakeStores(t);
      holding(t, 'updates', live('u-demi', 'p1'));
      const res = await call(list, `project=${asked}&count=true`);
      assert.deepStrictEqual(res.body.map(row => [row.id, row.projectName, row.projectEagleId]),
        [['u-demi', 'Site C', PROJECT_EAGLE_ID], ['u1', 'Site C', PROJECT_EAGLE_ID]]);
      assert.strictEqual(res.headers['x-total-count'], '2');
    });
  }

  await t.test('the q path sends both ids to the index, once for the page and its count', async (t) => {
    holding(t, 'updates', live('u-demi', 'p1'));
    const { searches } = fakeStores(t, { ranked: ['u-demi', 'u5', 'u1'] });
    const res = await call(list, 'q=trail&project=p1&count=true');
    assert.deepStrictEqual(ids(res.body), ['u-demi', 'u1']);
    assert.strictEqual(searches.length, 1);
    assert.ok(searches[0].filter.includes(`search.in(projectId, 'p1,${PROJECT_EAGLE_ID}', ',')`), searches[0].filter);
  });

  await t.test('an update of a project with no Eagle id is listed by the DEMI id, with the project\'s name', async (t) => {
    fakeStores(t);
    holding(t, 'updates', live('u-native', 'p3'));
    const { body } = await call(list, 'project=p3');
    assert.deepStrictEqual(body.map(row => [row.id, row.projectName, row.projectEagleId]), [['u-native', 'Future decision', undefined]]);
  });

  await t.test('an Eagle id its project hides from the caller does not name the project', async (t) => {
    const DIALLED = 'dddddddddddddddddddddddd';
    fakeStores(t);
    holding(t, 'projects', { id: 'p-dialled', eagleId: DIALLED, name: 'Dialled project', read: ['public'], vis: { eagleId: 1 } });
    holding(t, 'updates', live('u-dialled', DIALLED));
    const { body } = await call(list, `project=${DIALLED}`);
    assert.deepStrictEqual(body.map(row => [row.id, row.projectName]), [['u-dialled', undefined]]);
  });

  await t.test('an Eagle id a notification shares with a project keeps the notification\'s updates apart', async (t) => {
    const SHARED = 'eeeeeeeeeeeeeeeeeeeeeeee';
    fakeStores(t);
    holding(t, 'notifications', { id: SHARED, name: 'Shared notice', read: ['public'] });
    holding(t, 'projects', { id: 'p-shared', eagleId: SHARED, name: 'Shared project', read: ['public'] });
    holding(t, 'updates', live('u-notice', SHARED), live('u-project', 'p-shared'));
    assert.deepStrictEqual(ids((await call(list, `project=${SHARED}`)).body), ['u-notice']);
    assert.deepStrictEqual(ids((await call(list, 'project=p-shared')).body), ['u-project']);
  });

  await t.test('a notification-raised update names its notification only where the caller may read the name', async (t) => {
    fakeStores(t);
    const dialled = { id: 'n-dialled', name: 'Dialled notice', read: ['public'], vis: { name: 2 } };
    CONTAINERS.notifications.push(dialled);
    // u2 keeps the copy it stores; u1 also joins its project, so both joins land on one row.
    const raisedBy = { u1: 'n1', u2: 'n1', u4: 'n-staff', u6: 'n-dialled' };
    const rows = CONTAINERS.updates.filter(row => raisedBy[row.id]);
    rows.forEach((row) => { row.projectNotification = raisedBy[row.id]; });
    CONTAINERS.updates.find(row => row.id === 'u2').notificationName = 'Stored copy';
    t.after(() => {
      CONTAINERS.notifications.splice(CONTAINERS.notifications.indexOf(dialled), 1);
      rows.forEach((row) => { delete row.projectNotification; delete row.notificationName; });
    });

    const named = body => Object.fromEntries(body.map(row => [row.id, row.notificationName]));
    assert.deepStrictEqual(named((await call(list, '')).body),
      { u1: 'Pipeline notice', u4: undefined, u6: undefined });
    assert.deepStrictEqual(named((await call(list, '', { user: STAFF })).body), {
      u1: 'Pipeline notice', u2: 'Stored copy', u3: undefined, u4: 'Unreleased notice', u5: undefined, u6: 'Dialled notice'
    });
  });

  await t.test('type takes several values', async (t) => {
    fakeStores(t);
    const res = await call(list, 'type=News&type=Notice');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(ids(res.body).sort(), ['u1', 'u4']);
  });

  await t.test('unknown, Eagle-shaped and repeated control parameters are refused', async (t) => {
    fakeStores(t);
    assert.match((await call(list, 'dataset=RecentActivity')).body.error, /unknown parameter: dataset/);
    assert.match((await call(list, 'projectId=x')).body.error, /unknown parameter: projectId/);
    assert.match((await call(list, 'page=1&page=2')).body.error, /more than once: page/);
  });

  await t.test('q asks the activities index under the anonymous ACL and publish gate', async (t) => {
    const { searches } = fakeStores(t, { ranked: ['u4', 'u2', 'u1'] });
    const res = await call(list, 'q=bridge');
    assert.strictEqual(res.status, 200);
    // The index ranked a draft; the Cosmos read-back drops it and keeps the index's order.
    assert.deepStrictEqual(ids(res.body), ['u4', 'u1']);
    assert.strictEqual(searches[0].keywords, 'bridge');
    assert.ok(searches[0].filter.includes(filterFor(ANON, 'projectId').filter), searches[0].filter);
    assert.match(searches[0].filter, /status eq 'published' and publishDate le /);
  });

  await t.test('q logs one search event for the updates kind', async (t) => {
    fakeStores(t, { ranked: ['u1'] });
    const events = recordEvents(t);
    await call(list, 'q=bridge');
    const [search] = await events(audit.EVENTS_STREAM);
    assert.strictEqual(search.EventName, 'search');
    assert.strictEqual(search.Detail.kind, 'updates');
  });
});

test('native updates under a parent the caller cannot read', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const list = updatesController.getUpdates;
  const get = updatesController.getUpdate;

  await t.test('anonymous: the list leaves the row out', async (t) => {
    fakeStores(t);
    assert.deepStrictEqual(ids((await call(list, '')).body).sort(), ['u1', 'u4', 'u6']);
  });

  await t.test('anonymous: count=true does not count it', async (t) => {
    fakeStores(t);
    assert.strictEqual((await call(list, 'count=true')).headers['x-total-count'], '3');
  });

  await t.test('anonymous: the q read-back drops it though the index ranked it', async (t) => {
    fakeStores(t, { ranked: ['u5', 'u1'] });
    assert.deepStrictEqual(ids((await call(list, 'q=quarry')).body), ['u1']);
  });

  await t.test('anonymous: by id it is a 404', async (t) => {
    fakeStores(t);
    assert.strictEqual((await call(get, '', { id: 'u5' })).status, 404);
  });

  // The Track ids must become Eagle ids to match projectId at all; the parent gate then drops u5.
  await t.test('scoped: the list holds its readable project\'s row only', async (t) => {
    fakeStores(t);
    assert.deepStrictEqual(ids((await call(list, '', { user: SCOPED })).body), ['u1']);
  });

  await t.test('scoped: count=true counts that row only', async (t) => {
    fakeStores(t);
    assert.strictEqual((await call(list, 'count=true', { user: SCOPED })).headers['x-total-count'], '1');
  });

  await t.test('scoped: the q read-back drops it though the index ranked it', async (t) => {
    fakeStores(t, { ranked: ['u5', 'u1'] });
    assert.deepStrictEqual(ids((await call(list, 'q=quarry', { user: SCOPED })).body), ['u1']);
  });

  await t.test('scoped: by id it is a 404, while its readable project\'s row reads', async (t) => {
    fakeStores(t);
    assert.strictEqual((await call(get, '', { id: 'u5', user: SCOPED })).status, 404);
    assert.strictEqual((await call(get, '', { id: 'u1', user: SCOPED })).status, 200);
  });

  await t.test('staff reads the parent, so the row too', async (t) => {
    fakeStores(t);
    assert.strictEqual((await call(get, '', { id: 'u5', user: STAFF })).status, 200);
  });
});

test('native update by id', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const get = updatesController.getUpdate;

  await t.test('a live update is read by its id', async (t) => {
    fakeStores(t);
    const res = await call(get, '', { id: 'u1' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.headline, 'Bridge opens');
  });

  await t.test('a draft is a 404 for anonymous and readable by staff', async (t) => {
    fakeStores(t);
    assert.strictEqual((await call(get, '', { id: 'u2' })).status, 404);
    assert.strictEqual((await call(get, '', { id: 'u2', user: STAFF })).status, 200);
  });

  await t.test('an unknown id is a 404', async (t) => {
    fakeStores(t);
    const res = await call(get, '', { id: 'missing' });
    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.body.error, 'Update not found');
  });
});

test('native updates feed', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const feed = updatesController.getFeed;

  await t.test('pinned rows lead; updates and decisions follow, newest feedDate first', async (t) => {
    fakeStores(t);
    const res = await call(feed, '');
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(ids(res.body), ['u4', 'p1', 'u1', 'n1']);
    assert.strictEqual(res.body[2].projectName, 'Site C');
  });

  await t.test('every row carries its kind and feedDate', async (t) => {
    fakeStores(t);
    const { body } = await call(feed, '');
    assert.deepStrictEqual(body.map(row => [row.kind, row.feedDate]), [
      ['updates', '2025-12-01T00:00:00.000Z'],
      ['projects', '2026-01-03T00:00:00.000Z'],
      ['updates', '2026-01-02T00:00:00.000Z'],
      ['notifications', '2025-12-20T00:00:00.000Z']
    ]);
  });

  await t.test('limit counts rows of every kind', async (t) => {
    fakeStores(t);
    assert.deepStrictEqual(ids((await call(feed, 'limit=1')).body), ['u4']);
    assert.deepStrictEqual(ids((await call(feed, 'limit=2')).body), ['u4', 'p1']);
  });

  await t.test('anonymous gets no decision from an unpublished project or notification; staff does', async (t) => {
    fakeStores(t);
    assert.ok(!ids((await call(feed, 'limit=20')).body).some(id => id === 'p2' || id === 'n-staff'));
    assert.deepStrictEqual(ids((await call(feed, 'limit=20', { user: STAFF })).body).filter(id => id === 'p2' || id === 'n-staff'), ['n-staff', 'p2']);
  });

  await t.test('a decision dated after now is left out', async (t) => {
    fakeStores(t);
    assert.ok(!ids((await call(feed, 'limit=20')).body).includes('p3'));
  });

  await t.test('type narrows the unpinned updates only, never the pinned rows or the decisions', async (t) => {
    fakeStores(t);
    assert.deepStrictEqual(ids((await call(feed, 'type=Notice')).body), ['u4', 'p1', 'n1']);
  });

  await t.test('a decision with an unparseable date is dropped and logged', async (t) => {
    fakeStores(t);
    const warn = t.mock.method(logger, 'warn', () => {});
    assert.ok(!ids((await call(feed, 'limit=20')).body).includes('n2'));
    assert.deepStrictEqual(warn.mock.calls.map(c => c.arguments[1]), [{ kind: 'notifications', ids: ['n2'] }]);
  });

  await t.test(`limit past ${updatesController.FEED_MAX_ROWS} or given twice is refused`, async (t) => {
    fakeStores(t);
    assert.strictEqual((await call(feed, `limit=${updatesController.FEED_MAX_ROWS}`)).status, 200);
    assert.strictEqual((await call(feed, `limit=${updatesController.FEED_MAX_ROWS + 1}`)).status, 400);
    assert.strictEqual((await call(feed, 'limit=4&limit=5')).status, 400);
  });

  await t.test('an unknown parameter is refused', async (t) => {
    fakeStores(t);
    assert.match((await call(feed, 'pageSize=4')).body.error, /unknown parameter: pageSize/);
  });
});

test('native notifications', async (t) => {
  t.afterEach(() => t.mock.restoreAll());
  const list = notificationsController.getNotifications;
  const get = notificationsController.getNotification;

  await t.test('anonymous lists public rows only; staff sees its own too', async (t) => {
    fakeStores(t);
    assert.deepStrictEqual(ids((await call(list, '')).body).sort(), ['n1', 'n2']);
    assert.strictEqual((await call(list, '', { user: STAFF })).body.length, 3);
  });

  await t.test('the default order is newest received first; sort=name orders by name', async (t) => {
    fakeStores(t);
    assert.deepStrictEqual(ids((await call(list, '')).body), ['n2', 'n1']);
    assert.deepStrictEqual(ids((await call(list, 'sort=name&count=true')).body), ['n2', 'n1']);
    assert.deepStrictEqual(ids((await call(list, 'sort=-name')).body), ['n1', 'n2']);
  });

  await t.test('type filters, and count=true counts the filtered rows', async (t) => {
    fakeStores(t);
    const res = await call(list, 'type=Mines&count=true');
    assert.deepStrictEqual(ids(res.body), ['n2']);
    assert.strictEqual(res.headers['x-total-count'], '1');
  });

  await t.test('type, region and decision take several values; sort=decision keeps a null decision', async (t) => {
    fakeStores(t);
    const res = await call(list, 'type=Industrial&type=Mines&sort=decision&count=true', { user: STAFF });
    assert.strictEqual(res.status, 200);
    // n2's decision is null, which sorts first; the staff-only Transport row is filtered out.
    assert.deepStrictEqual(ids(res.body), ['n2', 'n1']);
    assert.strictEqual(res.headers['x-total-count'], '2');
    assert.deepStrictEqual(ids((await call(list, 'type=Industrial&type=Mines&sort=-decision')).body), ['n1', 'n2']);
    assert.deepStrictEqual(ids((await call(list, 'region=Peace&region=Coast', { user: STAFF })).body), ['n-staff', 'n1']);
    assert.deepStrictEqual(ids((await call(list, 'decision=Approved&decision=Declined', { user: STAFF })).body), ['n-staff', 'n1']);
  });

  await t.test('sort takes type, region and proponent', async (t) => {
    fakeStores(t);
    assert.deepStrictEqual(ids((await call(list, 'sort=-type', { user: STAFF })).body), ['n-staff', 'n2', 'n1']);
    assert.deepStrictEqual(ids((await call(list, 'sort=region', { user: STAFF })).body), ['n-staff', 'n1', 'n2']);
    assert.deepStrictEqual(ids((await call(list, 'sort=proponent', { user: STAFF })).body), ['n-staff', 'n2', 'n1']);
  });

  await t.test('project= is refused: a notification has no projectId', async (t) => {
    fakeStores(t);
    assert.match((await call(list, 'project=p1')).body.error, /unknown parameter: project/);
  });

  await t.test('q asks the notifications index under the role ACL alone', async (t) => {
    const { searches } = fakeStores(t, { ranked: ['n-staff', 'n1'] });
    const res = await call(list, 'q=notice');
    assert.deepStrictEqual(ids(res.body), ['n1']);
    assert.strictEqual(searches[0].filter, `(${filterFor(ANON, null).filter})`);
  });

  await t.test('by id: a public row reads, a staff row is a 404 for anonymous', async (t) => {
    fakeStores(t);
    assert.strictEqual((await call(get, '', { id: 'n1' })).body.name, 'Pipeline notice');
    assert.strictEqual((await call(get, '', { id: 'n-staff' })).status, 404);
    assert.strictEqual((await call(get, '', { id: 'n-staff', user: STAFF })).status, 200);
  });

  await t.test('by Eagle id: a DEMI-created row reads under the same role gate', async (t) => {
    fakeStores(t);
    const row = { id: 'demi-uuid-1', eagleId: 'dddddddddddddddddddddddd', sourceSystem: 'demi', name: 'Synced notice', read: ['staff'] };
    CONTAINERS.notifications.push(row);
    t.after(() => CONTAINERS.notifications.splice(CONTAINERS.notifications.indexOf(row), 1));

    const res = await call(get, '', { id: row.eagleId, user: STAFF });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.id, 'demi-uuid-1');
    assert.strictEqual((await call(get, '', { id: row.eagleId })).status, 404);
  });
});
