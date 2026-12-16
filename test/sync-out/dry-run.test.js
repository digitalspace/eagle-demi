'use strict';

// The dry run against a fake eagle-api and in-memory Cosmos: what it records matches what the worker sends, and
// nothing a sender does, a future one included, leaves the process as a write.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const https = require('node:https');
const Minio = require('minio');
const { CosmosClient } = require('@azure/cosmos');
const { QueueClient, StorageSharedKeyCredential } = require('@azure/storage-queue');
const config = require('../../src/config');
const cosmos = require('../../src/db/cosmos-nosql');
const minio = require('../../src/storage/minio');
const { logger } = require('../../src/utils/logger');
const syncOut = require('../../src/sync-out');
const eagle = require('../../src/sync-out/eagle');
const { COMMENT, COMMENT_PERIOD, DOCUMENT, NOTIFICATION, ORGANIZATION, PROJECT, UPDATE } = require('../../src/sync-out/kinds');
const { withDryRun } = require('../../src/sync-out/dry-run');
const { mirrorStore } = require('../helpers/mirror-store');
const { startStub } = require('../helpers/stub-http');
const { API, useEnv, wireQueue } = require('../helpers/sync-out-eagle');

const NATIVE_SWITCH = 'SYNC_OUT_EAGLE_NATIVE_ENABLED';
const ENV = {
  SYNC_OUT_QUEUE: 'sync-out',
  SYNC_OUT_EAGLE_ENABLED: 'true',
  [NATIVE_SWITCH]: 'false',
  ...Object.fromEntries(['DOCUMENT', 'ORGANIZATION', 'PROJECT', 'UPDATE', 'NOTIFICATION', 'COMMENT']
    .map(kind => [`SYNC_OUT_EAGLE_${kind}_ENABLED`, 'true'])),
  EAGLE_PROTECTED_API_BASE: API,
  EAGLE_KC_CLIENT_ID: 'demi-sync-out',
  EAGLE_KC_CLIENT_SECRET: 'not-a-real-value',
  EAGLE_ENGAGE_MILESTONE: '5cf00c03a266b7e1877504aa'
};
const TOKEN_URL = `${config.keycloakIssuer}/protocol/openid-connect/token`;

const STAFF = ['staff', 'sysadmin'];
const PUBLIC = ['public', ...STAFF];
const [KEY, PROJECT_ID] = ['p/abc.pdf', '1234'];
const [ROW_ID, NOTIFICATION_ID, PERIOD_ID, ORG_ID] = [1, 2, 3, 4].map(n => `7d1e2f40-0000-4000-8000-0000000000f${n}`);
const [EAGLE_ID, PROJECT_EAGLE, NOTIFICATION_EAGLE, PERIOD_EAGLE, ORG_EAGLE, OTHER_PROJECT_EAGLE] =
  [1, 2, 3, 4, 5, 6].map(n => `6720b3c0a1b2c3d4e5f6070${n}`);

/** The records the sent rows name, in Cosmos and in Eagle. */
const PARENTS = [
  { container: 'projects', id: PROJECT_ID, eagleId: PROJECT_EAGLE, read: STAFF },
  { container: 'notifications', id: NOTIFICATION_ID, eagleId: NOTIFICATION_EAGLE, sourceSystem: 'demi', read: STAFF },
  { container: 'commentPeriods', id: PERIOD_ID, projectId: PROJECT_ID, eagleId: PERIOD_EAGLE, sourceSystem: 'demi', read: STAFF },
  { container: 'lists', id: ORG_ID, kind: 'Organization', eagleId: ORG_EAGLE, sourceSystem: 'demi', read: PUBLIC }
];
const EAGLE_PARENTS = [
  { _schemaName: 'Project', _id: PROJECT_EAGLE, read: STAFF },
  { _schemaName: 'ProjectNotification', _id: NOTIFICATION_EAGLE, read: STAFF },
  { _schemaName: 'CommentPeriod', _id: PERIOD_EAGLE, project: PROJECT_EAGLE, read: STAFF },
  { _schemaName: 'Organization', _id: ORG_EAGLE, read: PUBLIC }
];

const rowIn = (container, base) => fields =>
  ({ container, id: ROW_ID, sourceSystem: 'demi', eagleId: null, syncVersion: 2, read: PUBLIC, ...base, ...fields });
/** Per kind, its Eagle schema and a DEMI row Eagle lacks. */
const SCHEMAS = {
  [COMMENT]: 'Comment', [COMMENT_PERIOD]: 'CommentPeriod', [DOCUMENT]: 'Document', [NOTIFICATION]: 'ProjectNotification',
  [ORGANIZATION]: 'Organization', [PROJECT]: 'Project', [UPDATE]: 'RecentActivity'
};
const ROWS = {
  [COMMENT]: rowIn('comments', {
    projectId: PROJECT_ID, periodId: PERIOD_ID, author: 'Jane Doe', comment: 'My view', eaoStatus: 'Published', submittedCAC: true
  }),
  [COMMENT_PERIOD]: rowIn('commentPeriods', { projectId: PROJECT_ID, instructions: 'Text', isPublished: true }),
  [DOCUMENT]: rowIn('documents', { projectId: PROJECT_ID, displayName: 'Report', s3Key: KEY, isFeatured: true }),
  [NOTIFICATION]: rowIn('notifications', { name: 'Notice' }),
  [ORGANIZATION]: rowIn('lists', { kind: 'Organization', name: 'Nicomen', parentCompany: ORG_ID, read: STAFF }),
  [PROJECT]: rowIn('projects', { name: 'Wind', proponentId: ORG_ID, legislationYear: 2018, sources: {} }),
  [UPDATE]: rowIn('updates', { projectId: NOTIFICATION_ID, pcp: PERIOD_ID, headline: 'Open house', status: 'published', pinned: true })
};
const SENT = { eagleId: EAGLE_ID, syncOut: { eagle: { sentVersion: 1, status: 'sent', mintedId: EAGLE_ID } } };
const recordOf = (kind, fields) => ({ _schemaName: SCHEMAS[kind], _id: EAGLE_ID, project: PROJECT_EAGLE, read: STAFF, ...fields });

const CASES = Object.keys(ROWS).flatMap(kind => [
  { name: `${kind}, a create`, kind, stored: ROWS[kind](), records: [], created: true },
  { name: `${kind}, a change`, kind, stored: ROWS[kind](SENT), records: [recordOf(kind)], created: false }
]).concat({
  name: 'a deleted comment period', kind: COMMENT_PERIOD, stored: ROWS[COMMENT_PERIOD]({ ...SENT, isDeleted: true }),
  records: [recordOf(COMMENT_PERIOD)], created: false
});

/** A stateful eagle-api and Keycloak behind the global `fetch`; `answers` maps a path to a function making its Response. */
function wireEagle(t, records, answers) {
  const held = new Map([...EAGLE_PARENTS, ...records].map(record => [record._id, record]));
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, { method = 'GET', body } = {}) => {
    if (url === TOKEN_URL) return Response.json({ access_token: 'token', expires_in: 300 });
    const { pathname, searchParams } = new URL(url);
    const path = url.slice(API.length);
    const sent = body ? JSON.parse(body) : null;
    requests.push({ method, path, body: sent });
    if (answers[path]) return answers[path]();
    if (method === 'POST') held.set(sent._id, { ...sent, read: path === '/organization' ? PUBLIC : STAFF });
    const found = held.get(method === 'POST' ? sent._id : searchParams.get('_id') || pathname.split('/')[3]);
    const [project, schema] = [searchParams.get('project'), searchParams.get('_schemaName')];
    if (method === 'GET' && project) return Response.json([...held.values()].filter(record => record.project === project));
    if (method === 'GET') return Response.json(found && (!schema || schema === found._schemaName) ? [found] : []);
    return found ? Response.json(found) : Response.json({}, { status: 404 });
  });
  return requests;
}

/** Cosmos, Eagle, the queue and NRS for one test; `assertUntouched` fails when any of them saw a write. */
function wireWorld(t, { rows = [], records = [], answers = {} } = {}) {
  eagle.clearToken();
  for (const level of ['info', 'warn', 'error']) t.mock.method(logger, level, () => {});
  t.mock.method(minio, 'statObject', async () => ({ size: 1 }));
  const store = mirrorStore(t, [...PARENTS, ...rows]);
  const queued = wireQueue(t);
  const requests = wireEagle(t, records, answers);
  const writes = () => requests.filter(r => r.method !== 'GET');
  return {
    writes,
    assertUntouched() {
      assert.deepStrictEqual(writes(), [], 'only GET reaches Eagle');
      assert.deepStrictEqual(store.writes, [], 'no Cosmos write');
      assert.deepStrictEqual(queued, [], 'no queue message');
      assert.strictEqual(minio.statObject.mock.callCount(), 0, 'NRS is not called');
    }
  };
}

const plain = ({ container: _container, ...stored }) => stored;
const dryRun = (kind, stored, options = {}, consumer = undefined) =>
  withDryRun(options, ({ send }) => send(kind, plain(stored), consumer));

/** Writes with the id Eagle's new record got replaced, since each run mints its own. */
const comparable = (writes) => {
  const minted = writes.find(w => w.method === 'POST')?.body._id;
  const text = JSON.stringify(writes.map(({ method, path, body }) => ({ method, path, body })));
  return JSON.parse(minted ? text.replaceAll(minted, 'minted') : text);
};

/** A consumer not yet written: it wants every row and does what `send` says. */
const consumerThat = send => ({ name: 'eagle', wants: () => true, send });
const callEagle = (method, path, body = null) => eagle.call(config.syncOut.eagle, method, path, body, {});

test('the dry run records what the worker sends and writes nothing', async (t) => {
  for (const { name, kind, stored, records, created } of CASES) {
    await t.test(name, async (tt) => {
      let sent;
      await tt.test('worker', async (worker) => {
        useEnv(worker, { ...ENV, [NATIVE_SWITCH]: 'true' });
        const { writes } = wireWorld(worker, { rows: [stored], records });
        const outcome = await syncOut.run({ kind, consumer: 'eagle', id: ROW_ID, projectId: stored.projectId ?? null, attempt: 1 });
        assert.strictEqual(outcome.status, 'sent');
        sent = writes();
      });
      useEnv(tt, ENV);
      const { assertUntouched } = wireWorld(tt, { rows: [stored], records });
      const result = await dryRun(kind, stored);
      assert.ok(sent.length > 0);
      assert.deepStrictEqual(comparable(result.calls), comparable(sent));
      assert.deepStrictEqual([result.status, result.reason, result.created], ['sent', null, created]);
      assertUntouched();
    });
  }
});

test('the dry run result', async (t) => {
  t.beforeEach(tt => useEnv(tt, ENV));
  const underNotification = ROWS[DOCUMENT]({ projectId: NOTIFICATION_ID, documentAuthor: 'EAO', isFeatured: false });
  const itemOf = kind => `/search?dataset=Item&_schemaName=${SCHEMAS[kind]}&_id=${EAGLE_ID}`;

  await t.test('a notification document is created with the option', async (tt) => {
    wireWorld(tt);
    const stored = { ...underNotification, documentSource: 'PROJECT-NOTIFICATION' };
    const { status, created, after, nrsKeys } = await dryRun(DOCUMENT, stored, { notificationDocuments: true });
    assert.deepStrictEqual([status, created, nrsKeys], ['sent', true, [KEY]]);
    assert.deepStrictEqual([after.project, after.documentSource, after.documentAuthor, after.read],
      [NOTIFICATION_EAGLE, 'PROJECT-NOTIFICATION', 'EAO', PUBLIC]);
  });

  await t.test('a comment attachment under a notification is created with the option, as a comment document', async (tt) => {
    wireWorld(tt);
    const result = await dryRun(DOCUMENT, { ...underNotification, documentSource: 'COMMENT' }, { notificationDocuments: true });
    assert.deepStrictEqual([result.status, result.created, result.after.documentSource], ['sent', true, 'COMMENT']);
  });

  await t.test('a comment attachment under a project is stored with a blank source without the option', async (tt) => {
    wireWorld(tt);
    const result = await dryRun(DOCUMENT, ROWS[DOCUMENT]({ documentSource: 'COMMENT', isFeatured: false }));
    assert.deepStrictEqual([result.status, result.created, result.after.documentSource], ['sent', true, '']);
  });

  const NO_SOURCE = 'documentSource is required under a project notification';
  for (const [name, stored, reason] of [
    ['a notification document with a null source', { ...underNotification, documentSource: null }, NO_SOURCE],
    ['a notification document with no source field', underNotification, NO_SOURCE],
    ['a project source under a notification', { ...underNotification, documentSource: 'PROJECT' },
      'documentSource PROJECT does not fit a ProjectNotification parent'],
    ['a notification source under a project', ROWS[DOCUMENT]({ documentSource: 'PROJECT-NOTIFICATION', isFeatured: false }),
      'documentSource PROJECT-NOTIFICATION does not fit a Project parent'],
    ['a source eagle-api does not know', ROWS[DOCUMENT]({ documentSource: 'OTHER', isFeatured: false }),
      'documentSource must be one of PROJECT, PROJECT-NOTIFICATION, COMMENT, UPDATE']
  ]) {
    await t.test(`fails with the option for ${name}`, async (tt) => {
      wireWorld(tt);
      const result = await dryRun(DOCUMENT, stored, { notificationDocuments: true });
      assert.deepStrictEqual([result.status, result.reason, result.created], ['failed', reason, false]);
    });
  }

  const featured = ROWS[DOCUMENT](SENT);
  const siblings = Array.from({ length: 5 }, (_, i) => recordOf(DOCUMENT, { _id: `f${i}`, isFeatured: true }));
  for (const [name, stored, world, reason] of [
    ['a notification document without the option', underNotification, {}, 'this eagle-api accepts only a project parent'],
    ['a document under a notification not in Eagle yet', ROWS[DOCUMENT]({ projectId: 'n-2' }),
      { rows: [{ container: 'notifications', id: 'n-2', sourceSystem: 'demi', eagleId: null, read: STAFF }] }, 'waits for notification n-2'],
    ['a featured document under a notification', featured, { records: [recordOf(DOCUMENT, { project: NOTIFICATION_EAGLE })] },
      'eagle-api features only a document under a project'],
    ['a featured document in a project at the limit', featured, { records: [recordOf(DOCUMENT), ...siblings] },
      'Feature document limit reached'],
    ['a comment attachment, without its file key in the text', ROWS[DOCUMENT]({ documentSource: 'COMMENT', s3Key: 'p/Jane Doe letter' }), {},
      `document ${ROW_ID} has no file type in fileExt or s3Key [file]`]
  ]) {
    await t.test(`fails for ${name}`, async (tt) => {
      wireWorld(tt, world);
      const result = await dryRun(DOCUMENT, stored);
      assert.deepStrictEqual([result.status, result.reason, result.created], ['failed', reason, false]);
    });
  }

  for (const [kind, fields] of [[COMMENT, { documents: ['d-2'] }], [UPDATE, { attachments: ['d-2'] }]]) {
    await t.test(`a held ${kind} lists what it waits for`, async (tt) => {
      wireWorld(tt, { rows: [ROWS[DOCUMENT]({ id: 'd-2' })] });
      const result = await dryRun(kind, ROWS[kind](fields));
      assert.deepStrictEqual([result.status, result.waiting, result.calls], ['held', ['document d-2 is not in Eagle yet'], []]);
    });
  }

  await t.test('holds the live record, not the copy stored on the row, and the level the calls leave', async (tt) => {
    const live = recordOf(ORGANIZATION, { name: 'Live name', read: PUBLIC });
    wireWorld(tt, { records: [live] });
    const result = await dryRun(ORGANIZATION, ROWS[ORGANIZATION]({ ...SENT, sources: { eagle: { name: 'Old copy', read: PUBLIC } } }));
    assert.deepStrictEqual(result.live, { eagleId: EAGLE_ID, record: live });
    assert.deepStrictEqual(result.after.read, STAFF);
  });

  await t.test('a create whose id Eagle already holds is a change', async (tt) => {
    wireWorld(tt, { records: [recordOf(DOCUMENT, { read: PUBLIC, isFeatured: true })] });
    const result = await dryRun(DOCUMENT, ROWS[DOCUMENT]({ eagleId: EAGLE_ID, syncOut: { eagle: { mintedId: EAGLE_ID } } }));
    assert.deepStrictEqual(result.calls.map(c => c.status), [409, 200]);
    assert.deepStrictEqual([result.status, result.created], ['sent', false]);
  });

  await t.test('a skipped row says why', async (tt) => {
    wireWorld(tt);
    const result = await dryRun(PROJECT, ROWS[PROJECT]({ demiOwnedAt: '2026-11-01', eagleId: EAGLE_ID }));
    assert.strictEqual(result.status, 'skipped');
    assert.match(result.reason, /^Eagle has no project/);
    assert.deepStrictEqual(result.live, { eagleId: EAGLE_ID, record: null });
  });

  await t.test('a 401 cured by a new token is no failed read', async (tt) => {
    const replies = [Response.json({}, { status: 401 }), Response.json([recordOf(COMMENT)])];
    wireWorld(tt, { answers: { [itemOf(COMMENT)]: () => replies.shift() } });
    assert.strictEqual((await dryRun(COMMENT, ROWS[COMMENT](SENT))).status, 'sent');
  });

  await t.test('is unchecked after a failed Eagle read, with no response body in the text', async (tt) => {
    wireWorld(tt, { answers: { [itemOf(COMMENT)]: () => Response.json({ author: 'Jane Doe' }, { status: 500 }) } });
    const result = await dryRun(COMMENT, ROWS[COMMENT](SENT));
    assert.deepStrictEqual([result.status, result.reason], ['unchecked', `GET ${itemOf(COMMENT)}: HTTP 500`]);
  });

  await t.test('is unchecked, not failed, after a failed Cosmos read', async (tt) => {
    wireWorld(tt);
    const fail = async () => { throw Object.assign(new Error('for Jane Doe'), { code: 429 }); };
    for (const read of ['query', 'queryFirst', 'readItem']) tt.mock.method(cosmos, read, fail);
    const result = await dryRun(COMMENT, ROWS[COMMENT]());
    assert.deepStrictEqual([result.status, result.reason], ['unchecked', 'Error 429']);
  });

  await t.test('is unchecked for a period without its milestone setting', async (tt) => {
    useEnv(tt, { EAGLE_ENGAGE_MILESTONE: '' });
    wireWorld(tt);
    const result = await dryRun(COMMENT_PERIOD, ROWS[COMMENT_PERIOD]());
    assert.deepStrictEqual([result.status, result.reason], ['unchecked', 'EAGLE_ENGAGE_MILESTONE is not set']);
  });

  await t.test('is unchecked when the sender lists records after its own write', async (tt) => {
    const { assertUntouched } = wireWorld(tt, { records: [recordOf(COMMENT_PERIOD, { project: OTHER_PROJECT_EAGLE })] });
    const result = await dryRun(COMMENT_PERIOD, ROWS[COMMENT_PERIOD]({
      sourceSystem: 'engage', eagleId: EAGLE_ID, eagleProjectId: PROJECT_EAGLE, syncOut: { eagle: { projectId: OTHER_PROJECT_EAGLE } },
      sources: { engage: { metURL: 'https://engage.example/wind' } }
    }));
    assert.deepStrictEqual([result.status, result.calls.map(c => c.method)], ['unchecked', ['DELETE']]);
    assertUntouched();
  });
});

test('a consumer added later cannot write', async (t) => {
  t.beforeEach(tt => useEnv(tt, ENV));
  for (const [name, send, refused] of [
    ['an eagle-api route the dry run does not know', () => callEagle('PATCH', '/project/p1', { name: 'x' }), /PATCH \/project\/p1/],
    ['a POST to another host', () => fetch('https://notify.example/api/events', { method: 'POST', body: '{}' }), /POST https:\/\/notify/],
    ['a GET of another host', () => fetch('https://notify.example/api/events'), /GET https:\/\/notify/],
    ['a path beside the Eagle base', () => fetch(`${API}/../other`), /GET https:\/\/eagle\.example\/other/],
    ['a Request object', () => fetch(new Request(`${API}/user/u1`, { method: 'PUT', body: '{}' })), /PUT \/user\/u1/],
    ['another Keycloak route', () => fetch(`${config.keycloakIssuer}/users`, { method: 'POST', body: '{}' }), /POST .*\/users/],
    ['a body that is not JSON', () => fetch(`${API}/project/p1`, { method: 'PUT', body: 'x' }), /a write got no answer/]
  ]) {
    await t.test(`through ${name}, and the row is unchecked though it caught the error`, async (tt) => {
      wireWorld(tt);
      const { fetch: network } = globalThis;
      const result = await dryRun(PROJECT, ROWS[PROJECT](), {}, consumerThat(() => send().then(() => ({}), () => ({}))));
      assert.strictEqual(result.status, 'unchecked');
      assert.match(result.reason, refused);
      assert.deepStrictEqual(network.mock.calls.map(c => c.arguments[0]).filter(url => url !== TOKEN_URL), []);
    });
  }

  await t.test('through an https agent with its own addRequest, which only an allowed read reaches', async (tt) => {
    wireWorld(tt);
    useEnv(tt, { COSMOS_ENDPOINT: 'https://localhost:9' });
    const before = Object.getOwnPropertyDescriptor(https.Agent.prototype, 'addRequest');
    tt.after(() => (before ? Object.defineProperty(https.Agent.prototype, 'addRequest', before) : delete https.Agent.prototype.addRequest));
    const own = https.Agent.prototype.addRequest = tt.mock.fn();
    let read;
    const result = await dryRun(PROJECT, ROWS[PROJECT](), {}, consumerThat(async () => {
      read = https.request('https://localhost:9/dbs', { method: 'GET' }).on('error', () => {});
      read.destroy();
      assert.throws(() => https.request('https://notify.example/api/events', { method: 'POST' }), /refused POST notify\.example/);
      return {};
    }));
    assert.deepStrictEqual(own.mock.calls.map(call => call.arguments[0]), [read], 'the read went through https\'s own method');
    assert.match(result.reason, /POST notify\.example/);
  });

  await t.test('through the Cosmos, queue and NRS clients, while a Cosmos query still goes out', async (tt) => {
    const stub = await startStub(req => ({
      json: req.url === '/' ? { writableLocations: [], readableLocations: [] } : { Documents: [{ id: 'a' }], _count: 1 }
    }));
    tt.after(stub.close);
    wireWorld(tt);
    useEnv(tt, { COSMOS_ENDPOINT: stub.url });
    const port = Number(new URL(stub.url).port);
    const secret = Buffer.from('not-a-real-value').toString('base64');
    const container = new CosmosClient({ endpoint: stub.url, key: secret, connectionPolicy: { enableEndpointDiscovery: false } })
      .database('demi').container('projects');
    const queue = new QueueClient(`http://localhost:${port}/acct/sync-out`, new StorageSharedKeyCredential('acct', secret));
    const nrs = new Minio.Client({ endPoint: 'localhost', port, useSSL: false, accessKey: 'a', secretKey: 'b', region: 'r' });

    let read;
    const outcomes = [];
    const attempt = write => write.then(() => outcomes.push('landed'), err => outcomes.push(err.message));
    const result = await dryRun(PROJECT, ROWS[PROJECT](), {}, consumerThat(async () => {
      read = (await container.items.query({ query: 'SELECT * FROM c', parameters: [] }, { partitionKey: 'a' }).fetchNext()).resources;
      await attempt(container.items.upsert({ id: 'a' }));
      await attempt(container.item('a', 'a').delete());
      await attempt(queue.sendMessage('{}'));
      await attempt(nrs.putObject('bucket', 'key', Buffer.from('x')));
    }));
    assert.deepStrictEqual(read.map(item => item.id), ['a']);
    assert.deepStrictEqual(outcomes.map(text => text.startsWith('[sync-out dry run] refused')), [true, true, true, true]);
    assert.deepStrictEqual(stub.requests.filter(r => r.method !== 'GET' && !r.body.includes('SELECT')), []);
    assert.strictEqual(result.status, 'unchecked');
  });
});

test('rows of one dry run share no recorded state', async (t) => {
  useEnv(t, ENV);
  wireWorld(t);
  const put = () => callEagle('PUT', `/organization/${EAGLE_ID}`, { name: 'New' });
  let created;
  const afterCreate = new Promise((resolve) => { created = resolve; });
  const creator = consumerThat(async () => {
    await callEagle('POST', '/organization', { _id: EAGLE_ID, name: 'New' });
    created();
    await put();
  });
  const other = consumerThat(() => afterCreate.then(put).then(() => ({})));
  const [first, second] = await withDryRun({}, ({ send }) =>
    Promise.all([creator, other].map(consumer => send(ORGANIZATION, plain(ROWS[ORGANIZATION]()), consumer))));
  assert.deepStrictEqual(first.calls.map(c => [c.method, c.status]), [['POST', 200], ['PUT', 200]]);
  assert.deepStrictEqual(second.calls.map(c => [c.method, c.status]), [['PUT', 404]]);
});

test('the end of a dry run', async (t) => {
  t.beforeEach(tt => useEnv(tt, ENV));
  /** What a dry run replaces, as it stands now. */
  const replaced = () => [globalThis.fetch, process.env[NATIVE_SWITCH], logger.info, logger.debug,
    http.Agent.prototype.addRequest, https.Agent.prototype.addRequest];

  await t.test('puts fetch, the switch, the logs and the HTTP and HTTPS agents back when the work throws, not before', async (tt) => {
    wireWorld(tt);
    delete process.env[NATIVE_SWITCH];
    const before = replaced();
    await assert.rejects(withDryRun({}, async () => {
      await assert.rejects(withDryRun({}, async () => {}), /another dry run is under way/);
      replaced().forEach((value, i) => assert.notStrictEqual(value, before[i]));
      throw new Error('stopped');
    }), /stopped/);
    replaced().forEach((value, i) => assert.strictEqual(value, before[i]));
  });

  await t.test('refuses to start, and puts everything back, when an agent inherits a method it did not guard', async (tt) => {
    wireWorld(tt);
    const own = Object.getOwnPropertyDescriptor(https.Agent.prototype, 'addRequest');
    const parent = Object.getPrototypeOf(https.Agent.prototype);
    tt.after(() => {
      Object.setPrototypeOf(https.Agent.prototype, parent);
      if (own) Object.defineProperty(https.Agent.prototype, 'addRequest', own);
    });
    delete https.Agent.prototype.addRequest;
    Object.setPrototypeOf(https.Agent.prototype, Object.create(parent, { addRequest: { value: () => {} } }));
    const before = replaced();
    await assert.rejects(withDryRun({}, async () => assert.fail('the work ran')), /cannot guard https/);
    replaced().forEach((value, i) => assert.strictEqual(value, before[i]));
  });

  await t.test('silences the sender only', async (tt) => {
    wireWorld(tt);
    const { info } = logger;
    await withDryRun({}, async ({ send }) => {
      await send(NOTIFICATION, plain(ROWS[NOTIFICATION]()));
      logger.info('from the script');
    });
    assert.deepStrictEqual(info.mock.calls.map(c => c.arguments[0]), ['from the script']);
  });

  await t.test('catches writes the sender left running when it threw', async (tt) => {
    const { assertUntouched } = wireWorld(tt);
    const path = `/organization/${ORG_EAGLE}`;
    const result = await dryRun(ORGANIZATION, ROWS[ORGANIZATION](), {}, consumerThat(async () => {
      callEagle('PUT', path, { name: 'Late' }).then(() => callEagle('PUT', `${path}/publish`));
      throw new Error('gave up');
    }));
    assert.deepStrictEqual([result.status, result.reason], ['failed', 'gave up']);
    assert.deepStrictEqual(result.calls.map(c => c.path), [path, `${path}/publish`]);
    assertUntouched();
  });

  await t.test('waits for a send the work did not await, and refuses one started later', async (tt) => {
    const { assertUntouched } = wireWorld(tt);
    let running;
    const kept = await withDryRun({}, async ({ send }) => {
      running = send(PROJECT, plain(ROWS[PROJECT]()));
      return send;
    });
    assert.strictEqual((await running).created, true);
    await assert.rejects(kept(PROJECT, plain(ROWS[PROJECT]())), /the dry run is over/);
    assertUntouched();
  });
});

test('the given fetch carries every request, also one that calls the global fetch late', async (t) => {
  useEnv(t, ENV);
  const { assertUntouched } = wireWorld(t);
  const seen = [];
  const result = await dryRun(NOTIFICATION, ROWS[NOTIFICATION](), { fetch: (url, init) => seen.push(url) && fetch(url, init) });
  assert.deepStrictEqual(seen, [TOKEN_URL, `${API}/search?dataset=Item&_schemaName=ProjectNotification&_id=${result.eagleId}`]);
  assertUntouched();
});
