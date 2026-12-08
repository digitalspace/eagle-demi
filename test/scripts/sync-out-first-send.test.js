'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const commentPeriods = require('../../src/repositories/comment-periods');
const comments = require('../../src/repositories/comments');
const documents = require('../../src/repositories/documents');
const lists = require('../../src/repositories/lists');
const notifications = require('../../src/repositories/notifications');
const projects = require('../../src/repositories/projects');
const updates = require('../../src/repositories/updates');
const { logger } = require('../../src/utils/logger');
const { run, WOULD_PUBLISH, WOULD_UNPUBLISH, UNREADABLE } = require('../../src/scripts/sync-out-first-send');

const API = 'https://eagle.example/api';
const CREDENTIALS = {
  EAGLE_PROTECTED_API_BASE: API,
  EAGLE_KC_CLIENT_ID: 'demi-sync-out',
  EAGLE_KC_CLIENT_SECRET: 'not-a-real-value'
};
const PUBLIC = ['public', 'staff', 'sysadmin'];
const STAFF = ['staff', 'sysadmin'];
const EAGLE_ID = '5cf00c03a266b7e1877504db';
const HELD = 'held documents';

const json = (status, body) => ({ status, ok: status < 300, json: async () => body });

/**
 * Cosmos holding `rows` (container name to rows, `HELD` for Eagle's documents DEMI holds down) and an eagle-api
 * answering `records` (path to read[], or to a status) and `[]` elsewhere, as it does for an unknown id.
 */
function setUp(t, { rows = {}, records = {}, env = {} }) {
  const settings = { ...CREDENTIALS, SYNC_OUT_EAGLE_NATIVE_ENABLED: undefined, ...env };
  const before = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]));
  const apply = values => Object.entries(values).forEach(([name, value]) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  });
  apply(settings);
  t.after(() => apply(before));

  const seen = { queries: 0, writes: [], requests: [], output: [], clock: 0 };
  t.mock.method(cosmos, 'query', async (container, { query }) => {
    seen.queries++;
    const held = container === documents.CONTAINER && query.includes('c.sourceSystem != \'demi\'');
    if (!held) return { items: structuredClone(rows[container] || []) };
    const selected = new Set([.../^SELECT (.+?) FROM/.exec(query)[1].matchAll(/c\.(\w+)/g)].map(([, field]) => field));
    return { items: (rows[HELD] || []).map(row =>
      Object.fromEntries(Object.entries(structuredClone(row)).filter(([field]) => selected.has(field)))) };
  });
  for (const write of ['create', 'upsert', 'replace', 'patch', 'remove', 'bulk', 'bulkVerified']) {
    t.mock.method(cosmos, write, async (container) => {
      seen.writes.push(`${write} ${container}`);
      throw new Error(`${write} on ${container} from a read-only script`);
    });
  }
  t.mock.method(logger, 'info', () => {});
  t.mock.method(logger, 'error', () => {});

  const fetch = async (url, { method = 'GET' } = {}) => {
    seen.requests.push({ url, method, at: seen.clock });
    if (url.endsWith('/openid-connect/token')) return json(200, { access_token: 'token', expires_in: 300 });
    const found = records[url.slice(API.length)];
    if (typeof found === 'number') return json(found, null);
    return json(200, found ? [{ _id: EAGLE_ID, read: found }] : []);
  };
  const deps = {
    fetch,
    connect: () => {},
    now: () => seen.clock,
    sleep: async (ms) => { seen.clock += ms; },
    write: line => seen.output.push(line)
  };
  return {
    seen,
    check: async (kind = null) => {
      const code = await run({ kind, json: true }, deps);
      const reports = seen.output.length ? JSON.parse(seen.output[0]) : [];
      return { code, reports, report: reports[0] };
    }
  };
}

const idsIn = (report, name) => report[name].map(entry => entry.id);

/** A row DEMI took over from Eagle and has not sent. */
const taken = (id, fields) => ({ id, eagleId: EAGLE_ID, sourceSystem: 'demi', syncVersion: 1, ...fields });
const takenProject = fields => taken('207', { demiOwnedAt: '2026-12-01T00:00:00.000Z', ...fields });

for (const name of Object.keys(CREDENTIALS)) {
  test(`without ${name} it exits non-zero before any read`, async (t) => {
    const { seen, check } = setUp(t, { env: { [name]: undefined } });

    const { code } = await check();

    assert.strictEqual(code, 1);
    assert.strictEqual(seen.queries + seen.requests.length, 0);
    assert.match(logger.error.mock.calls[0].arguments[0], new RegExp(`${name} not set`));
  });
}

test('a record the GET does not return is listed as absent or unreadable, not as a level move', async (t) => {
  const { check } = setUp(t, { rows: { [documents.CONTAINER]: [taken('d1', { read: PUBLIC, ownRead: PUBLIC })] } });

  const { code, report } = await check('document');

  assert.strictEqual(code, 0);
  assert.deepStrictEqual(idsIn(report, UNREADABLE), ['d1']);
  assert.deepStrictEqual([...report[WOULD_PUBLISH], ...report[WOULD_UNPUBLISH]], []);
});

test('a document public in its own right under a staff-only project, public in Eagle, is not listed', async (t) => {
  const { check } = setUp(t, {
    rows: { [documents.CONTAINER]: [taken('capped', { read: STAFF, ownRead: PUBLIC })] },
    records: { [`/document/${EAGLE_ID}`]: PUBLIC }
  });

  const { report } = await check('document');

  assert.strictEqual(report.checked, 1);
  assert.deepStrictEqual([...report[WOULD_PUBLISH], ...report[WOULD_UNPUBLISH], ...report[UNREADABLE]], []);
});

test('an owned public project that Eagle\'s stored copy holds private would publish, with no GET', async (t) => {
  const { seen, check } = setUp(t, {
    rows: { [projects.CONTAINER]: [takenProject({ name: 'Mine', read: PUBLIC, sources: { eagle: { read: STAFF } } })] }
  });

  const { report } = await check('project');

  assert.deepStrictEqual(report[WOULD_PUBLISH], [{ id: '207', eagleId: EAGLE_ID, name: 'Mine' }]);
  assert.strictEqual(seen.requests.length, 0);
});

test('a project whose legislation year moved is left out, as sync-out skips it', async (t) => {
  const { check } = setUp(t, {
    rows: {
      [projects.CONTAINER]: [takenProject({
        read: PUBLIC, currentLegislationYear: 'legislation_2018',
        sources: { eagle: { read: STAFF, currentLegislationYear: 'legislation_2002' } }
      })]
    }
  });

  const { report } = await check('project');

  assert.strictEqual(report.checked, 0);
});

test('every kind is compared through its own eagle-api GET and level field, two requests a second, with no write', async (t) => {
  const { seen, check } = setUp(t, {
    rows: {
      // `read` and `isPublished` say public on the kinds that send another field.
      [comments.CONTAINER]: [taken('comment', { eaoStatus: 'Rejected', read: PUBLIC })],
      [commentPeriods.CONTAINER]: [taken('period', { isPublished: true, read: PUBLIC, sources: { demi: { read: STAFF } } })],
      [documents.CONTAINER]: [taken('document', { read: STAFF, ownRead: STAFF })],
      [notifications.CONTAINER]: [taken('notification', { read: STAFF })],
      [lists.CONTAINER]: [taken('organization', { read: STAFF })],
      [projects.CONTAINER]: [takenProject({ read: STAFF })],
      [updates.CONTAINER]: [taken('update', { status: 'draft', read: PUBLIC })]
    },
    records: {
      [`/comment/${EAGLE_ID}`]: PUBLIC,
      [`/commentperiod/${EAGLE_ID}`]: PUBLIC,
      [`/document/${EAGLE_ID}`]: PUBLIC,
      [`/search?dataset=Item&_schemaName=ProjectNotification&_id=${EAGLE_ID}`]: PUBLIC,
      [`/organization/${EAGLE_ID}`]: PUBLIC,
      [`/project/${EAGLE_ID}`]: PUBLIC,
      [`/search?dataset=Item&_schemaName=RecentActivity&_id=${EAGLE_ID}`]: PUBLIC
    }
  });

  const { code, reports } = await check();

  assert.strictEqual(code, 0);
  assert.deepStrictEqual(Object.fromEntries(reports.map(report => [report.kind, idsIn(report, WOULD_UNPUBLISH)])), {
    comment: ['comment'],
    commentPeriod: ['period'],
    document: ['document'],
    notification: ['notification'],
    organization: ['organization'],
    project: ['207'],
    update: ['update']
  });
  assert.deepStrictEqual(seen.writes, []);
  const [token, ...reads] = seen.requests;
  assert.match(token.url, /\/openid-connect\/token$/);
  assert.deepStrictEqual([...new Set(reads.map(request => request.method))], ['GET']);
  assert.deepStrictEqual(seen.requests.map(request => request.at), seen.requests.map((_, i) => i * 500));
});

test('rows DEMI created and rows already sent are not checked', async (t) => {
  const { check } = setUp(t, {
    rows: {
      [lists.CONTAINER]: [
        taken('untied', { eagleId: null, read: PUBLIC }),
        taken('minted', { read: PUBLIC, syncOut: { eagle: { mintedId: EAGLE_ID } } }),
        taken('sent', { read: PUBLIC, syncOut: { eagle: { sentVersion: 1 } } }),
        taken('edited-since', { read: PUBLIC, syncVersion: 2, syncOut: { eagle: { sentVersion: 1 } } })
      ]
    },
    records: { [`/organization/${EAGLE_ID}`]: STAFF }
  });

  const { report } = await check('organization');

  assert.strictEqual(report.checked, 1);
  assert.deepStrictEqual(idsIn(report, WOULD_PUBLISH), ['edited-since']);
});

test('an Eagle-owned document DEMI holds down is listed, marked as not taken over', async (t) => {
  const levelHeldAt = '2026-11-20T00:00:00.000Z';
  const { check } = setUp(t, {
    rows: { [HELD]: [{ id: EAGLE_ID, eagleId: EAGLE_ID, projectId: '207', read: STAFF, ownRead: STAFF, levelHeldAt }] },
    records: { [`/document/${EAGLE_ID}`]: PUBLIC }
  });

  const { report } = await check('document');

  assert.deepStrictEqual(report[WOULD_UNPUBLISH],
    [{ id: EAGLE_ID, eagleId: EAGLE_ID, projectId: '207', levelHeldAt, notTakenOver: true }]);
});

test('a held document released to Eagle is checked against Eagle\'s current level, though its version was sent', async (t) => {
  const { check } = setUp(t, {
    rows: {
      [HELD]: [{
        id: EAGLE_ID, eagleId: EAGLE_ID, projectId: '207', read: STAFF, ownRead: STAFF, levelHeldAt: '2026-11-20T00:00:00.000Z',
        syncVersion: 3, syncOut: { eagle: { sentVersion: 3 } }, sources: { eagle: { read: STAFF } }
      }]
    },
    records: { [`/document/${EAGLE_ID}`]: PUBLIC }
  });

  const { report } = await check('document');

  assert.deepStrictEqual(idsIn(report, WOULD_UNPUBLISH), [EAGLE_ID]);
});

test('a document DEMI owns whose version was sent is not checked', async (t) => {
  const { check } = setUp(t, {
    rows: { [documents.CONTAINER]: [taken('d1', { read: STAFF, levelHeldAt: '2026-11-20T00:00:00.000Z', syncOut: { eagle: { sentVersion: 1 } } })] },
    records: { [`/document/${EAGLE_ID}`]: PUBLIC }
  });

  const { report } = await check('document');

  assert.strictEqual(report.checked, 0);
});

test('deleted rows would unpublish a public Eagle record', async (t) => {
  const deleted = { isDeleted: true, read: PUBLIC, isPublished: true };
  const { check } = setUp(t, {
    rows: { [documents.CONTAINER]: [taken('document', deleted)], [commentPeriods.CONTAINER]: [taken('period', deleted)] },
    records: { [`/document/${EAGLE_ID}`]: PUBLIC, [`/commentperiod/${EAGLE_ID}`]: PUBLIC }
  });

  const { reports } = await check();

  assert.deepStrictEqual(reports.flatMap(report => idsIn(report, WOULD_UNPUBLISH)), ['period', 'document']);
});

test('a stored copy Eagle marked deleted is not trusted; the GET decides', async (t) => {
  const { check } = setUp(t, {
    rows: { [notifications.CONTAINER]: [taken('n1', { read: PUBLIC, sources: { eagle: { read: STAFF, isDeleted: true } } })] }
  });

  const { report } = await check('notification');

  assert.deepStrictEqual(idsIn(report, UNREADABLE), ['n1']);
  assert.deepStrictEqual(report[WOULD_PUBLISH], []);
});

test('a failed Eagle read is reported apart from the classes and exits non-zero', async (t) => {
  const { check } = setUp(t, {
    rows: { [documents.CONTAINER]: [taken('d1', { read: PUBLIC })] },
    records: { [`/document/${EAGLE_ID}`]: 503 }
  });

  const { code, report } = await check('document');

  assert.strictEqual(code, 1);
  assert.deepStrictEqual(idsIn(report, 'failed'), ['d1']);
  assert.deepStrictEqual(report[UNREADABLE], []);
});
