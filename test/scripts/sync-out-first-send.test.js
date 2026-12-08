'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const cosmos = require('../../src/db/cosmos-nosql');
const { logger } = require('../../src/utils/logger');
const eagle = require('../../src/sync-out/eagle');
const { mirrorStore } = require('../helpers/mirror-store');
const { API } = require('../helpers/sync-out-eagle');
const script = require('../../src/scripts/sync-out-first-send');

const {
  run, WOULD_PUBLISH, WOULD_UNPUBLISH, WOULD_CREATE, WOULD_CHANGE, NO_CHANGE, WOULD_HOLD, WOULD_FAIL, WOULD_SKIP, UNREADABLE
} = script;

const CREDENTIALS = {
  EAGLE_PROTECTED_API_BASE: API,
  EAGLE_KC_CLIENT_ID: 'demi-sync-out',
  EAGLE_KC_CLIENT_SECRET: 'not-a-real-value',
  KEYCLOAK_URL: 'https://keycloak.example/auth'
};
const STAFF = ['staff', 'sysadmin'];
const PUBLIC = ['public', ...STAFF];
const [EAGLE_ID, PROJECT_EAGLE, PERIOD_EAGLE, ORG_EAGLE, PHASE_A, PHASE_B, IMAGE, FILE, MILESTONE, NOTICE_EAGLE] =
  Array.from({ length: 10 }, (_, i) => `6720b3c0a1b2c3d4e5f6070${i}`);

const PARENTS = [
  { container: 'projects', id: '207', eagleId: PROJECT_EAGLE, read: STAFF, trackId: 207 },
  { container: 'commentPeriods', id: 'period-1', projectId: '207', eagleId: PERIOD_EAGLE, sourceSystem: 'eagle', read: STAFF },
  { container: 'notifications', id: 'notice-1', eagleId: NOTICE_EAGLE, sourceSystem: 'eagle', read: STAFF },
  { container: 'lists', id: 'org-1', kind: 'Organization', eagleId: ORG_EAGLE, sourceSystem: 'eagle', read: PUBLIC }
];
const EAGLE_PARENTS = [
  { _schemaName: 'Project', _id: PROJECT_EAGLE, read: STAFF },
  { _schemaName: 'CommentPeriod', _id: PERIOD_EAGLE, read: STAFF },
  { _schemaName: 'ProjectNotification', _id: NOTICE_EAGLE, read: STAFF },
  { _schemaName: 'List', _id: PHASE_A, name: 'Early Engagement', read: PUBLIC },
  { _schemaName: 'List', _id: PHASE_B, name: 'Readiness Decision', read: PUBLIC }
];

const isPending = ({ syncVersion = 0, ...row }) => (row.sourceSystem === 'demi' || row.demiOwnedAt) &&
  syncVersion > 0 && syncVersion > (row.syncOut?.eagle?.sentVersion ?? -1);

/** The store's `query`, with the filters its parameters do not carry and the columns the query selects. */
function filterQueries(t) {
  const { query } = cosmos;
  t.mock.method(cosmos, 'query', async (container, spec) => {
    const { query: text, parameters } = spec;
    const naming = text.includes('ARRAY_CONTAINS(c.documents, @id)') || text.includes('c.pcp = @id');
    const { items } = await query(container, naming ? { query: 'SELECT * FROM c', parameters: [] } : spec);
    const id = parameters.find(p => p.name === '@id')?.value;
    const columns = [.../^SELECT (.+?) FROM/.exec(text)[1].matchAll(/c\.(\w+)/g)].map(([, field]) => field);
    return {
      items: items
        .filter(row => !text.includes('syncOut.eagle.sentVersion') || isPending(row) || row.sourceSystem === 'engage')
        .filter(row => !text.includes("c.sourceSystem != 'demi'") || (row.sourceSystem !== 'demi' && row.levelHeldAt))
        .filter(row => !naming || [...(row.documents || []), ...(row.attachments || []), row.projectId].includes(id))
        .map(row => (columns.length && !text.startsWith('SELECT *') ? Object.fromEntries(Object.entries(row).filter(([field]) => columns.includes(field))) : row))
    };
  });
}

/** Cosmos holding `rows`, and an eagle-api holding `records` behind the script's `fetch`; `answers` maps a path to a Response maker. */
function setUp(t, { rows = [], records = [], answers = {}, env = {} } = {}) {
  const settings = { ...CREDENTIALS, EAGLE_ENGAGE_MILESTONE: MILESTONE, SYNC_OUT_EAGLE_NATIVE_ENABLED: undefined, ...env };
  const before = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]));
  const apply = values => Object.entries(values).forEach(([name, value]) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  });
  apply(settings);
  t.after(() => apply(before));
  eagle.clearToken();
  const logs = ['info', 'warn', 'error'].map(level => t.mock.method(logger, level, () => {}));

  const seen = { requests: [], output: [], clock: 0, logged: () => JSON.stringify(logs.map(log => log.mock.calls.map(c => c.arguments))) };
  const store = mirrorStore(t, [...PARENTS, ...rows]);
  filterQueries(t);
  const held = [...EAGLE_PARENTS, ...records];
  const fetch = async (url, { method = 'GET' } = {}) => {
    seen.requests.push({ url, method, at: seen.clock });
    if (url.endsWith('/openid-connect/token')) return Response.json({ access_token: 'token', expires_in: 300 });
    const path = url.slice(API.length);
    if (answers[path]) return answers[path]();
    const { pathname, searchParams } = new URL(url);
    const id = searchParams.get('_id') || pathname.split('/')[3];
    const schema = searchParams.get('_schemaName');
    return Response.json(held.filter(record => record._id === id && (!schema || schema === record._schemaName)));
  };
  const deps = {
    fetch, connect: () => {}, now: () => seen.clock, sleep: async (ms) => { seen.clock += ms; }, write: line => seen.output.push(line)
  };
  return {
    seen,
    store,
    check: async (kind = null, options = {}) => {
      const code = await run({ kind, ...options, json: true }, deps);
      const reports = seen.output.length ? JSON.parse(seen.output[0]) : [];
      return { code, reports, report: reports[0] };
    },
    log: kind => run({ kind, json: false }, deps)
  };
}

const ALL = [WOULD_PUBLISH, WOULD_UNPUBLISH, WOULD_CREATE, WOULD_CHANGE, NO_CHANGE, WOULD_HOLD, WOULD_FAIL, WOULD_SKIP, UNREADABLE, 'failed'];
/** `{ class: [ids] }` without the empty classes. */
const placed = report => Object.fromEntries(ALL.filter(name => report[name].length).map(name => [name, report[name].map(entry => entry.id)]));

const CONTAINER = {
  comment: 'comments', commentPeriod: 'commentPeriods', document: 'documents', notification: 'notifications', organization: 'lists',
  project: 'projects', update: 'updates'
};
const SCHEMA = {
  comment: 'Comment', commentPeriod: 'CommentPeriod', document: 'Document', notification: 'ProjectNotification',
  organization: 'Organization', project: 'Project', update: 'RecentActivity'
};
/** A row DEMI wrote and sync-out has not sent. */
const row = (kind, id, fields) => ({
  container: CONTAINER[kind], id, sourceSystem: 'demi', eagleId: null, syncVersion: 1, read: STAFF,
  ...(kind === 'organization' ? { kind: 'Organization' } : {}), ...fields
});
const taken = (kind, id, fields) => row(kind, id, {
  eagleId: EAGLE_ID, ...(kind === 'project' ? { sourceSystem: 'eagle', demiOwnedAt: '2026-12-01T00:00:00.000Z', proponentId: 'org-1' } : {}), ...fields
});
const record = (kind, fields) => ({ _schemaName: SCHEMA[kind], _id: EAGLE_ID, read: STAFF, ...fields });
const YEAR = 'legislation_2018';
const projectRecord = (block, fields) => record('project', {
  currentLegislationYear: YEAR,
  [YEAR]: {
    proponent: ORG_EAGLE, legislation: '2018 Environmental Assessment Act', legislationYear: 2018,
    currentPhaseName: PHASE_A, status: 'Early Engagement', phaseHistory: [PHASE_A], ...block
  },
  ...fields
});

for (const name of Object.keys(CREDENTIALS)) {
  test(`without ${name} it exits non-zero before any read`, async (t) => {
    const { seen, check } = setUp(t, { env: { [name]: undefined } });

    const { code } = await check();

    assert.strictEqual(code, 1);
    assert.strictEqual(cosmos.query.mock.callCount() + seen.requests.length, 0);
    assert.match(logger.error.mock.calls[0].arguments[0], new RegExp(`${name} not set`));
  });
}

test('each row lands in the class of what its send would do, with no write and two requests a second', async (t) => {
  const { seen, store, check } = setUp(t, {
    rows: [
      row('organization', 'new-org', { name: 'New Org' }),
      taken('notification', 'n-public', { name: 'Notice', read: PUBLIC }),
      row('document', 'd-waits', { projectId: 'gone', s3Key: 'p/a.pdf' }),
      row('update', 'u-held', { headline: 'Open house', status: 'draft', attachments: ['d-waits'] }),
      row('comment', 'c-orphan', { projectId: '207', periodId: 'gone', eaoStatus: 'Pending' }),
      taken('project', '300', { name: 'Absent' })
    ],
    records: [record('notification', { name: 'Notice' })]
  });

  const { code, reports } = await check();

  assert.strictEqual(code, 0);
  assert.deepStrictEqual(Object.fromEntries(reports.map(report => [report.kind, placed(report)])), {
    comment: { [WOULD_FAIL]: ['c-orphan'] },
    commentPeriod: {},
    document: { [WOULD_FAIL]: ['d-waits'] },
    notification: { [WOULD_PUBLISH]: ['n-public'] },
    organization: { [WOULD_CREATE]: ['new-org'] },
    project: { [UNREADABLE]: ['300'] },
    update: { [WOULD_HOLD]: ['u-held'] }
  });
  const entry = (kind, name) => reports.find(report => report.kind === kind)[name][0];
  assert.match(entry('comment', WOULD_FAIL).reason, /comment period gone is not in DEMI/);
  assert.deepStrictEqual(entry('update', WOULD_HOLD).waitsFor, ['document d-waits is not in Eagle yet']);
  assert.deepStrictEqual(store.writes, []);
  assert.deepStrictEqual(seen.requests.filter(r => r.method !== 'GET' && !r.url.endsWith('/openid-connect/token')), []);
  assert.deepStrictEqual(seen.requests.map(request => request.at), seen.requests.map((_, i) => i * 500));
});

test('an absent record says what the send does if Eagle truly lacks it', async (t) => {
  const sentBefore = { syncVersion: 2, syncOut: { eagle: { mintedId: EAGLE_ID, sentVersion: 1 } } };
  const { check } = setUp(t, {
    rows: [taken('project', '300', { name: 'Mine', read: PUBLIC }), taken('organization', 'o-1', { name: 'Org', ...sentBefore })]
  });

  const { reports } = await check();

  const entries = reports.flatMap(report => report[UNREADABLE]);
  assert.deepStrictEqual(entries.map(entry => [entry.id, entry.ifAbsent, entry.demiLevel]),
    [['o-1', WOULD_CREATE, 'staff only'], ['300', WOULD_SKIP, 'public']]);
  assert.strictEqual(entries[1].sends.name.to, 'Mine');
});

test('a minted id whose create was never recorded is a create, not an absent record', async (t) => {
  const { check } = setUp(t, { rows: [taken('organization', 'o-1', { name: 'Org', syncOut: { eagle: { mintedId: EAGLE_ID } } })] });

  const { report } = await check('organization');

  assert.deepStrictEqual(placed(report), { [WOULD_CREATE]: ['o-1'] });
});

test('a deleted row and an Update archived before Eagle held it are listed as skipped', async (t) => {
  const { check } = setUp(t, {
    rows: [row('organization', 'o-1', { name: 'Org', isDeleted: true }), row('update', 'u-1', { headline: 'Old', status: 'archived' })]
  });

  const { reports } = await check();

  assert.deepStrictEqual(reports.flatMap(report => report[WOULD_SKIP]).map(entry => entry.id), ['o-1', 'u-1']);
});

test('the live record is compared, not the copy stored on the row', async (t) => {
  const fields = { name: 'Same', description: 'New text', currentPhaseName: PHASE_A };
  const { check } = setUp(t, {
    rows: [taken('project', '300', { ...fields, read: STAFF, sources: { eagle: { currentLegislationYear: YEAR, [YEAR]: fields, read: STAFF } } })],
    records: [projectRecord({ name: 'Same', description: 'Old text' }, { read: PUBLIC })]
  });

  const { report } = await check('project');

  assert.deepStrictEqual(placed(report), { [WOULD_UNPUBLISH]: ['300'] });
  const [entry] = report[WOULD_UNPUBLISH];
  assert.deepStrictEqual(entry.changes, {
    description: { from: 'Old text', to: 'New text' }, read: { from: JSON.stringify(PUBLIC), to: JSON.stringify(STAFF) }
  });
  assert.strictEqual(entry.levelNotSent, undefined);
});

test('a comment whose status eagle-api does not know is listed with the level that stays', async (t) => {
  const { check } = setUp(t, {
    rows: [taken('comment', 'c-1', { projectId: '207', periodId: 'period-1', eaoStatus: 'Withdrawn' })],
    records: [record('comment', { eaoStatus: 'Published', period: PERIOD_EAGLE, read: PUBLIC })]
  });

  const { report } = await check('comment');

  assert.strictEqual(report[WOULD_CHANGE][0].levelNotSent, 'DEMI asks for staff only, Eagle stays public');
});

test('eagle-api\'s rules decide which fields move and which Eagle keeps', async (t) => {
  const longAgo = '2020-01-01T00:00:00.000Z';
  const cases = [
    {
      name: 'a project: omitted fields clear, the phase sets status and history, a map point differs by rounding',
      kind: 'project',
      stored: {
        name: 'Wind', projectLeadId: null, currentPhaseName: { _id: PHASE_B, name: 'Readiness Decision' }, decisionDate: '2022-10-05T07:00:00Z',
        centroid: { type: 'Point', coordinates: [-115.3817, 49.5042] }, commodity: 'Coal', substantially: false
      },
      live: projectRecord({
        name: 'Wind', region: 'Kootenay', decisionDate: '2022-10-05T07:00:00.000Z', centroid: ['-115.381667', '49.504167'], commodity: 'Gold',
        projectLeadId: FILE, projectLead: 'Jane Doe'
      }),
      changes: {
        region: { from: 'Kootenay', to: null },
        substantially: { from: null, to: 'false' },
        centroid: { from: '[-115.381667,49.504167]', to: '[-115.3817,49.5042]', note: 'rounding' },
        projectLeadId: { from: FILE, to: null },
        currentPhaseName: { from: PHASE_A, to: PHASE_B },
        projectLead: { changed: true, cleared: true },
        status: { from: 'Early Engagement', to: 'Readiness Decision' },
        phaseHistory: { from: JSON.stringify([PHASE_A]), to: JSON.stringify([PHASE_A, PHASE_B]) }
      },
      eagleKeeps: { commodity: { eagle: 'Gold', demi: 'Coal' } }
    },
    {
      name: 'a notification: omitted fields become blank',
      kind: 'notification',
      stored: { name: 'Notice', isMet: false },
      live: record('notification', { name: 'Notice', region: 'Peace', isMet: false }),
      changes: { region: { from: 'Peace', to: null } }
    },
    {
      name: 'an organization: omitted fields stay',
      kind: 'organization',
      stored: { name: 'New name' },
      live: record('organization', { name: 'Old name', city: 'Victoria' }),
      changes: { name: { from: 'Old name', to: 'New name' } }
    },
    {
      name: 'a comment: only the review fields move',
      kind: 'comment',
      stored: { projectId: '207', periodId: 'period-1', eaoStatus: 'Deferred', comment: 'New words', isAnonymous: false },
      live: record('comment', { eaoStatus: 'Pending', comment: 'Old words', isAnonymous: false, period: PERIOD_EAGLE }),
      changes: { eaoStatus: { from: 'Pending', to: 'Deferred' } },
      eagleKeeps: { comment: { differs: true } }
    },
    {
      name: 'a comment period: the project and the ENGAGE admin link stay',
      kind: 'commentPeriod',
      stored: { projectId: '207', isPublished: false, instructions: 'New', metURLAdmin: 'https://engage.example/b', syncVersion: 2, syncOut: { eagle: { sentVersion: 1 } } },
      live: record('commentPeriod', { project: ORG_EAGLE, isMet: false, isPublished: false, milestone: MILESTONE, instructions: 'Old', metURLAdmin: 'https://engage.example/a' }),
      changes: { instructions: { from: 'Old', to: 'New' } },
      eagleKeeps: {
        project: { eagle: ORG_EAGLE, demi: PROJECT_EAGLE },
        metURLAdmin: { eagle: 'https://engage.example/a', demi: 'https://engage.example/b' }
      }
    },
    {
      name: 'a document: empty values are not taken',
      kind: 'document',
      stored: { projectId: '207', displayName: 'New title', description: '', typeId: null },
      live: record('document', { project: PROJECT_EAGLE, displayName: 'Old title', description: 'Old text', type: FILE }),
      changes: { displayName: { from: 'Old title', to: 'New title' } },
      eagleKeeps: { description: { eagle: 'Old text', demi: null }, type: { eagle: FILE, demi: null } }
    },
    {
      name: 'a live Update: an empty publish date keeps the stored one',
      kind: 'update',
      stored: { status: 'published', headline: 'New', publishDate: null },
      live: record('update', { status: 'published', active: true, headline: 'Old', publishDate: longAgo, read: PUBLIC }),
      changes: { headline: { from: 'Old', to: 'New' } },
      eagleKeeps: { publishDate: { eagle: longAgo, demi: null } }
    }
  ];
  for (const { name, kind, stored, live, changes, eagleKeeps } of cases) {
    await t.test(name, async (tt) => {
      const { check } = setUp(tt, { rows: [taken(kind, 'r-1', stored)], records: [live] });

      const { report } = await check(kind);

      assert.deepStrictEqual(placed(report), { [WOULD_CHANGE]: ['r-1'] });
      assert.deepStrictEqual(report[WOULD_CHANGE][0].changes, changes);
      assert.deepStrictEqual(report[WOULD_CHANGE][0].eagleKeeps, eagleKeeps);
    });
  }
});

test('an Update going live with no publish date gets a new one, whatever date Eagle holds', async (t) => {
  const { check } = setUp(t, {
    rows: [taken('update', 'u-1', { status: 'published', headline: 'News', publishDate: null })],
    records: [record('update', { status: 'draft', active: false, headline: 'News', publishDate: '2020-01-01T00:00:00.000Z' })]
  });

  const { report } = await check('update');

  assert.strictEqual(report[WOULD_PUBLISH][0].changes.publishDate.to, 'the time of the send');
});

test('a row Eagle already matches is listed as no change, ids, dates and empty values aside', async (t) => {
  const { check } = setUp(t, {
    rows: [taken('project', '300', { name: 'Same', currentPhaseName: { _id: PHASE_A, name: 'x' }, decisionDate: '2022-10-05', region: '' })],
    records: [projectRecord({ name: 'Same', decisionDate: '2022-10-05T00:00:00.000Z', region: null, centroid: [] })]
  });

  const { report } = await check('project');

  assert.deepStrictEqual(placed(report), { [NO_CHANGE]: ['300'] });
});

test('a long value is cut, with its length', async (t) => {
  const { check } = setUp(t, {
    rows: [taken('organization', 'o-1', { name: 'Org', description: 'x'.repeat(500) })], records: [record('organization', { name: 'Org' })]
  });

  const { report } = await check('organization');

  assert.strictEqual(report[WOULD_CHANGE][0].changes.description.to, `${'x'.repeat(200)}... (500 characters)`);
});

test('an id Eagle cannot store makes the send fail', async (t) => {
  const { check } = setUp(t, {
    rows: [taken('document', 'd-1', { projectId: '207', typeId: 'demi-list-id' })], records: [record('document', { project: PROJECT_EAGLE })]
  });

  const { report } = await check('document');

  assert.deepStrictEqual(report[WOULD_FAIL].map(entry => entry.reason), ['not an Eagle id: type']);
});

test('the files of an Update', async (t) => {
  const image = fields => record('document', { _id: IMAGE, documentSource: 'UPDATE', project: PROJECT_EAGLE, ...fields });
  const rowsWith = fields => [
    row('update', 'u-1', { headline: 'News', projectId: PROJECT_EAGLE, status: 'published', ...fields }),
    ...[IMAGE, FILE].map(id => ({ container: 'documents', id, eagleId: id, projectId: '207', sourceSystem: 'eagle', read: STAFF }))
  ];
  const shown = { featuredImage: { document: IMAGE, alt: 'A hall' } };

  await t.test('a private image uploaded with a published Update is listed as going public', async (tt) => {
    const { check } = setUp(tt, { rows: rowsWith(shown), records: [image()] });
    const { report } = await check('update');
    assert.deepStrictEqual(report[WOULD_CREATE][0].sideEffects, [{ effect: 'private Update images become public', ids: [IMAGE] }]);
  });

  for (const [name, fields, files] of [
    ['a private attachment', { attachments: [FILE] }, [record('document', { _id: FILE, project: PROJECT_EAGLE })]],
    ['an image of another project', shown, [image({ project: ORG_EAGLE })]],
    ['an upload of the form shown as an attachment', { attachments: [IMAGE] }, [image()]],
    ['a file Eagle does not show', { attachments: [FILE] }, []]
  ]) {
    await t.test(`${name} makes the send fail, and no image is listed as going public`, async (tt) => {
      const { check } = setUp(tt, { rows: rowsWith(fields), records: files });
      const { report } = await check('update');
      assert.deepStrictEqual(placed(report), { [WOULD_FAIL]: ['u-1'] });
      assert.match(report[WOULD_FAIL][0].reason, /^eagle-api answers 400: not public in Eagle/);
      assert.strictEqual(report[WOULD_FAIL][0].sideEffects, undefined);
    });
  }

  await t.test('a pin alone does not fail on a file that went private', async (tt) => {
    const { check } = setUp(tt, {
      rows: rowsWith({ eagleId: EAGLE_ID, pinned: true, attachments: [FILE] }),
      records: [record('update', { status: 'published', headline: 'News', read: PUBLIC, attachments: [FILE] }), record('document', { _id: FILE })]
    });
    const { report } = await check('update');
    assert.deepStrictEqual(placed(report), { [WOULD_CHANGE]: ['u-1'] });
  });

  await t.test('an Update leaving published may take its public image private', async (tt) => {
    const { check } = setUp(tt, {
      rows: rowsWith({ ...shown, eagleId: EAGLE_ID, status: 'archived' }),
      records: [record('update', { ...shown, status: 'published', headline: 'News', read: PUBLIC }), image({ read: PUBLIC })]
    });
    const { report } = await check('update');
    const [{ effect, ids }] = report[WOULD_UNPUBLISH][0].sideEffects;
    assert.match(effect, /become private unless another published Update shows them/);
    assert.deepStrictEqual(ids, [IMAGE]);
  });
});

test('side effects beside the record itself', async (t) => {
  const effectsOf = async (tt, kind, name, world) => (await setUp(tt, world).check(kind)).report[name][0].sideEffects.map(({ effect, ids }) => [effect, ids]);

  await t.test('a new staff-only organization is public for a moment', async (tt) => {
    const [[effect]] = await effectsOf(tt, 'organization', WOULD_CREATE, { rows: [row('organization', 'o-1', { name: 'Org' })] });
    assert.match(effect, /public from the create until the unpublish/);
  });

  await t.test('a renamed organization renames it on its users', async (tt) => {
    const [[effect]] = await effectsOf(tt, 'organization', WOULD_CHANGE, {
      rows: [taken('organization', 'o-1', { name: 'New' })], records: [record('organization', { name: 'Old' })]
    });
    assert.match(effect, /orgName changes on the users/);
  });

  await t.test('a deleted comment period is deleted in Eagle for good', async (tt) => {
    const [[effect]] = await effectsOf(tt, 'commentPeriod', WOULD_UNPUBLISH, {
      rows: [taken('commentPeriod', 'p-1', { projectId: '207', isDeleted: true })], records: [record('commentPeriod', { read: PUBLIC })]
    });
    assert.strictEqual(effect, 'Eagle deletes the record for good');
  });

  await t.test('a sent document queues the comments and Updates that wait for it', async (tt) => {
    const effects = await effectsOf(tt, 'document', WOULD_CREATE, {
      rows: [
        row('document', 'd-1', { projectId: '207', displayName: 'Plan', s3Key: 'p/a.pdf' }),
        row('comment', 'c-1', { projectId: '207', periodId: 'period-1', documents: ['d-1'] }),
        row('update', 'u-1', { headline: 'News', status: 'draft', attachments: ['d-1'] })
      ]
    });
    assert.deepStrictEqual(effects.at(-1), ['sync-out then queues the pending rows that name this one', ['update u-1', 'comment c-1']]);
  });

  await t.test('a new comment raises the counter of its Eagle period', async (tt) => {
    const effects = await effectsOf(tt, 'comment', WOULD_CREATE, {
      rows: [row('comment', 'c-1', { projectId: '207', periodId: 'period-1', eaoStatus: 'Pending' })]
    });
    assert.deepStrictEqual(effects, [['the Eagle period\'s comment counter goes up by one', [PERIOD_EAGLE]]]);
  });

  await t.test('a new document has its file copied to NRS', async (tt) => {
    const effects = await effectsOf(tt, 'document', WOULD_CREATE, {
      rows: [row('document', 'd-1', { projectId: '207', displayName: 'Plan', s3Key: 'p/a.pdf' })]
    });
    assert.deepStrictEqual(effects, [['the file is copied to NRS when NRS lacks it', undefined]]);
  });

  await t.test('a project under another Act than Eagle\'s is written into Eagle\'s Act', async (tt) => {
    const effects = await effectsOf(tt, 'project', WOULD_CHANGE, {
      rows: [taken('project', '300', { name: 'Wind', currentPhaseName: PHASE_A, currentLegislationYear: 'legislation_2002' })],
      records: [projectRecord({ name: 'Wind' })]
    });
    assert.deepStrictEqual(effects, [[`the send writes Eagle's ${YEAR} block while DEMI's row is under legislation_2002`, undefined]]);
  });
});

test('a project with no block for its current Act in Eagle makes the send fail', async (t) => {
  const { check } = setUp(t, { rows: [taken('project', '300', { name: 'Wind' })], records: [record('project', { currentLegislationYear: null })] });

  const { report } = await check('project');

  assert.deepStrictEqual(report[WOULD_FAIL].map(entry => [entry.id, entry.reason]), [['300', 'the Eagle project has no block for its current Act']]);
});

test('what landed before a send fails is listed with the failure', async (t) => {
  const { check } = setUp(t, {
    rows: [taken('document', 'd-1', { projectId: 'notice-1', displayName: 'New title', read: PUBLIC, isFeatured: true })],
    records: [record('document', { project: NOTICE_EAGLE, displayName: 'Old title' })]
  });

  const { report } = await check('document');

  const [{ reason, doneBeforeFailure }] = report[WOULD_FAIL];
  assert.strictEqual(reason, 'eagle-api features only a document under a project');
  assert.strictEqual(doneBeforeFailure.level, 'public');
  assert.deepStrictEqual(doneBeforeFailure.changes.displayName, { from: 'Old title', to: 'New title' });
});

const NOTICE_FILE = { projectId: 'notice-1', displayName: 'Letter', documentAuthor: 'EAO', s3Key: 'p/a.pdf' };

test('a notification document is a create only with --eagle-notification-documents', async (t) => {
  const args = script.parseArgs(['--kind', 'document', '--eagle-notification-documents']);
  const world = { rows: [row('document', 'd-1', { ...NOTICE_FILE, documentSource: 'PROJECT-NOTIFICATION' })] };

  const without = await setUp(t, world).check('document');
  const { report } = await setUp(t, world).check(args.kind, args);

  assert.deepStrictEqual(placed(without.report), { [WOULD_FAIL]: ['d-1'] });
  const { changes, level } = report[WOULD_CREATE][0];
  assert.deepStrictEqual([changes.project.to, changes.documentSource.to, changes.documentAuthor.to, level],
    [NOTICE_EAGLE, 'PROJECT-NOTIFICATION', 'EAO', 'staff only']);
});

test('a notification document with no source fails with --eagle-notification-documents', async (t) => {
  const args = script.parseArgs(['--kind', 'document', '--eagle-notification-documents']);
  const { report } = await setUp(t, { rows: [row('document', 'd-1', NOTICE_FILE)] }).check(args.kind, args);

  assert.deepStrictEqual(report[WOULD_FAIL].map(entry => [entry.id, entry.reason]),
    [['d-1', 'documentSource is required under a project notification']]);
});

test('documents come from all three lists once each, read in full, and sealed ones are only counted', async (t) => {
  const levelHeldAt = '2026-11-20T00:00:00.000Z';
  const doc = (id, n, fields) => taken('document', id, { eagleId: `6720b3c0a1b2c3d4e5f6080${n}`, projectId: '207', displayName: 'Title', ...fields });
  const rows = [
    doc('version-zero', 1, { syncVersion: undefined }),
    doc('pending', 2, {}),
    doc('sent', 3, { syncOut: { eagle: { sentVersion: 1 } } }),
    doc('held', 4, { sourceSystem: 'eagle', levelHeldAt, syncOut: { eagle: { sentVersion: 1 } } }),
    row('document', 'sealed-row', { projectId: '207', displayName: 'Sealed title', s3Key: 'p/s.pdf', read: ['compliance'], sealedAt: levelHeldAt })
  ];
  const { check } = setUp(t, { rows, records: rows.map(({ eagleId }) => record('document', { _id: eagleId, displayName: 'Title', read: PUBLIC })) });

  const { report } = await check('document');

  assert.deepStrictEqual([report.checked, report.sealed], [3, 1]);
  assert.deepStrictEqual(report[WOULD_UNPUBLISH].map(entry => entry.id).sort(), ['held', 'pending', 'version-zero']);
  assert.deepStrictEqual(report[WOULD_UNPUBLISH].filter(entry => entry.notTakenOver).map(entry => [entry.id, entry.levelHeldAt]), [['held', levelHeldAt]]);
  assert.deepStrictEqual(report[WOULD_UNPUBLISH][0].changes.eaoStatus, { from: null, to: 'Rejected' });
});

test('nothing of a sealed document is printed, as JSON or in the log, not even through a row that names it', async (t) => {
  const seal = {
    projectId: '207', displayName: 'Hush title', description: 'Hush text', documentFileName: 'Hush.pdf', s3Key: 'p/Hush.pdf',
    read: ['compliance'], sealedAt: '2026-11-20T00:00:00.000Z'
  };
  const copyId = 'a5ea1ed0a1b2c3d4e5f60700';
  const open = Array.from({ length: 7 }, (_, i) => `6720b3c0a1b2c3d4e5f6091${i}`);
  const { seen, check, log } = setUp(t, {
    rows: [
      row('document', 'hush-new', seal),
      taken('document', 'hush-sent', { ...seal, eagleId: copyId }),
      ...open.map(id => ({ container: 'documents', id, eagleId: id, projectId: '207', sourceSystem: 'eagle', read: PUBLIC })),
      row('update', 'u-waits', { headline: 'A', status: 'draft', attachments: ['hush-new'] }),
      // Long enough that a cut list would end inside the sealed id.
      row('update', 'u-shows', { headline: 'B', status: 'draft', attachments: [...open, 'hush-sent'] }),
      row('update', 'u-refused', { headline: 'C', status: 'published', attachments: ['hush-sent'] }),
      row('comment', 'c-waits', { projectId: '207', periodId: 'period-1', documents: ['hush-new'] })
    ],
    records: [record('document', { _id: copyId, displayName: 'Hush title' })]
  });

  const { reports } = await check();
  await log(null);

  const [comments, , documents, , , , updates] = reports;
  assert.deepStrictEqual([documents.checked, documents.sealed, placed(documents)], [0, 2, {}]);
  assert.deepStrictEqual(placed(comments), { [WOULD_HOLD]: ['c-waits'] });
  assert.deepStrictEqual(placed(updates), { [WOULD_CREATE]: ['u-shows'], [WOULD_HOLD]: ['u-waits'], [WOULD_FAIL]: ['u-refused'] });
  assert.deepStrictEqual(updates[WOULD_HOLD][0].waitsFor, ['document [sealed] is not in Eagle yet']);
  const logged = seen.logged();
  assert.match(logged, /document: checked=0 sealed=2/);
  assert.doesNotMatch(seen.output[0] + logged, /hush|a5ea1ed/i);
});

test('a document public in its own right under a staff-only project keeps its public Eagle copy', async (t) => {
  const { check } = setUp(t, {
    rows: [taken('document', 'capped', { projectId: '207', displayName: 'Title', ownRead: PUBLIC })],
    records: [record('document', { displayName: 'Title', read: PUBLIC })]
  });

  const { report } = await check('document');

  assert.deepStrictEqual(placed(report), { [NO_CHANGE]: ['capped'] });
  assert.strictEqual(report[NO_CHANGE][0].levelNotSent, undefined);
});

test('an ENGAGE period is left out, and a DEMI one is not checked without the milestone setting', async (t) => {
  const { check } = setUp(t, {
    rows: [row('commentPeriod', 'mine', { projectId: '207' }), row('commentPeriod', 'theirs', { projectId: '207', sourceSystem: 'engage' })],
    env: { EAGLE_ENGAGE_MILESTONE: undefined }
  });

  const { code, report } = await check('commentPeriod');

  assert.strictEqual(code, 1);
  assert.deepStrictEqual(placed(report), { failed: ['mine'] });
});

test('a failed Eagle read, the sender\'s or the script\'s own, leaves the row unchecked and exits non-zero', async (t) => {
  const itemOf = (schema, id) => `/search?dataset=Item&_schemaName=${schema}&_id=${id}`;
  const { check } = setUp(t, {
    rows: [taken('organization', 'o-1', { name: 'Org' }), taken('project', '300', { name: 'Mine', currentPhaseName: PHASE_B })],
    records: [projectRecord({ name: 'Mine' })],
    answers: {
      [itemOf('Organization', EAGLE_ID)]: () => new Response(null, { status: 503 }),
      [itemOf('List', PHASE_B)]: () => new Response('not JSON')
    }
  });

  const { code, reports } = await check();

  assert.strictEqual(code, 1);
  assert.deepStrictEqual(reports.flatMap(report => report.failed).map(entry => [entry.id, entry.error]), [
    ['o-1', `GET ${itemOf('Organization', EAGLE_ID)}: HTTP 503`], ['300', `GET ${itemOf('List', PHASE_B)}: SyntaxError`]
  ]);
});

test('no personal data of a comment or its attachment is printed, as JSON or in the log', async (t) => {
  const secret = { author: 'Jane Doe', comment: 'My secret view', location: 'Secret Lane', eaoNotes: 'Secret note', rejectedNotes: 'Secret why' };
  const comment = (id, fields) => row('comment', id, { projectId: '207', periodId: 'period-1', eaoStatus: 'Rejected', isAnonymous: false, ...secret, ...fields });
  const file = { projectId: '207', displayName: 'Jane Doe letter', documentFileName: 'Jane Doe.pdf', s3Key: 'p/Jane Doe.pdf', documentAuthor: 'Jane Doe' };
  const [commentId, oldFile, typelessFile] = [1, 2, 3].map(n => `6720b3c0a1b2c3d4e5f6090${n}`);
  const world = {
    rows: [
      comment('c-new'), comment('c-changed', { eagleId: commentId }), comment('c-absent', { eagleId: FILE }),
      comment('c-failing', { periodId: 'gone' }),
      row('document', 'f-new', { ...file, documentSource: 'COMMENT' }),
      row('document', 'f-failing', { ...file, documentSource: 'COMMENT', s3Key: 'p/Jane Doe' }),
      taken('document', 'f-changed', { ...file, eagleId: oldFile, documentSource: 'COMMENT' }),
      // Only Eagle says this one belongs to a comment.
      taken('document', 'f-eagle', { ...file, eagleId: typelessFile })
    ],
    records: [
      record('comment', { _id: commentId, eaoStatus: 'Pending', isAnonymous: false, author: 'John Roe', comment: 'Old secret', location: 'Old Secret Lane' }),
      record('document', { _id: oldFile, documentSource: 'COMMENT', displayName: 'John Roe letter' }),
      record('document', { _id: typelessFile, documentSource: 'COMMENT', displayName: 'John Roe letter' })
    ]
  };

  const { seen, check, log } = setUp(t, world);
  const { reports: [comments, , documents] } = await check();
  await log(null);

  assert.deepStrictEqual(placed(comments),
    { [WOULD_CREATE]: ['c-new'], [WOULD_CHANGE]: ['c-changed'], [WOULD_FAIL]: ['c-failing'], [UNREADABLE]: ['c-absent'] });
  assert.deepStrictEqual(placed(documents), { [WOULD_CREATE]: ['f-new'], [WOULD_CHANGE]: ['f-changed', 'f-eagle'], [WOULD_FAIL]: ['f-failing'] });
  assert.deepStrictEqual(comments[WOULD_CHANGE][0].changes, {
    eaoStatus: { from: 'Pending', to: 'Rejected' }, eaoNotes: { changed: true }, rejectedNotes: { changed: true }
  });
  assert.deepStrictEqual(documents[WOULD_CHANGE][0].changes, { displayName: { changed: true } });
  const logged = seen.logged();
  assert.match(logged, /c-changed/);
  assert.doesNotMatch(seen.output[0] + logged, /Jane|John|Doe|Roe|secret/i);
});
