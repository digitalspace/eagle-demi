'use strict';

// Unscoped CommentPeriod reads sweep every partition, so the visibility predicate is the whole
// defence: cases check the emitted SQL. Harness and fixtures: `test/helpers/search-reads.js`.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { logger } = require('../../src/utils/logger');
const projectsRepo = require('../../src/repositories/projects');
const {
  PROJECT_EAGLE_ID, PERIOD_EAGLE_ID, PUBLIC_ACL, PRIVATE_ACL, PROJECT_ROW,
  stubCosmos, stubPeriods, specsFor, boundValues, bound, get, getAsStaff, periodRow
} = require('../helpers/search-reads');

const OPEN = '/api/search?dataset=CommentPeriod&and%5Bstatus%5D=open';
const LIST = '/api/search?dataset=CommentPeriod';

/** The period reads and counts, in order, without the parent-id lookup an unscoped list makes first. */
const periodSpecs = (seen) =>
  specsFor(seen, 'commentPeriods').filter(spec => !/^SELECT DISTINCT VALUE c\.projectId /.test(spec.query));

/** `days` from now, as the mirror stores a date. */
const daysOut = (days) => new Date(Date.now() + days * 86400000).toISOString();

// One period per state, dated relative to the run: "open" is a question about now, and a fixed
// date stops testing anything once the window passes it.
const NOT_STARTED = periodRow({
  id: 'CP-future', eagleId: 'CP-future',
  dateStarted: daysOut(3), dateCompleted: daysOut(30)
});
const OPEN_NOW = periodRow({
  id: PERIOD_EAGLE_ID,
  dateStarted: daysOut(-3), dateCompleted: daysOut(10)
});
const CLOSED = periodRow({
  id: 'CP-past', eagleId: 'CP-past',
  dateStarted: daysOut(-40), dateCompleted: daysOut(-5)
});
const STATE_ROWS = [NOT_STARTED, OPEN_NOW, CLOSED];

/** A period with no start date: eagle-public's `getStatusCode` gives it no status at all. */
const UNDATED = periodRow({ id: 'CP-undated', eagleId: 'CP-undated', dateStarted: null });

// The stub ignores WHERE, so this runs the emitted date criterion over the fixtures as Cosmos
// would: "excludes the closed one" then asserts the query, not the stub.
function applyOpenPredicate(spec, rows) {
  const { '@now': now, '@closingDayStart': dayStart, '@closingDayEnd': dayEnd } = bound(spec);
  assert.ok(now && dayStart && dayEnd, 'the open read must bind @now and the closing day, not interpolate them');
  assert.match(spec.query, /c\.dateStarted <= @now AND \(c\.dateCompleted >= @now OR \(c\.dateCompleted >= @closingDayStart AND c\.dateCompleted < @closingDayEnd\)\)/);
  return rows.filter(r => r.dateStarted <= now &&
    (r.dateCompleted >= now || (r.dateCompleted >= dayStart && r.dateCompleted < dayEnd)));
}

/** Runs the emitted status clause over the fixtures the way Cosmos would; `null` never compares. */
function applyStatusPredicate(spec, rows) {
  const { '@now': now, '@closingDayStart': dayStart, '@closingDayEnd': dayEnd } = bound(spec);
  assert.ok(now, 'the status clause must bind a single @now');
  const cmp = (a, op, b) => typeof a === 'string' && typeof b === 'string' &&
    (op === '>' ? a > b : a < b);
  if (/c\.dateStarted > @now AND IS_STRING\(c\.dateCompleted\)/.test(spec.query)) {
    return rows.filter(r => cmp(r.dateStarted, '>', now) && typeof r.dateCompleted === 'string');
  }
  if (/c\.dateCompleted < @now AND NOT \(c\.dateCompleted >= @closingDayStart AND c\.dateCompleted < @closingDayEnd\) AND IS_STRING\(c\.dateStarted\)/.test(spec.query)) {
    assert.ok(dayStart && dayEnd, 'the closed clause must bind the closing day');
    return rows.filter(r => cmp(r.dateCompleted, '<', now) && typeof r.dateStarted === 'string' &&
      !(r.dateCompleted >= dayStart && r.dateCompleted < dayEnd));
  }
  throw new Error(`no status clause in: ${spec.query}`);
}

/** Runs the emitted keyword clause over the fixtures, its dials at the caller's `level` (4 anonymous). */
function applyKeywordPredicate(spec, rows, level = 4) {
  const dial = field => `\\(NOT IS_DEFINED\\(c\\.vis\\["${field}"\\]\\) OR c\\.vis\\["${field}"\\] >= ${level}\\)`;
  assert.match(spec.query, new RegExp(
    `\\(\\(${dial('informationLabel')} AND CONTAINS\\(c\\.informationLabel, @keywords, true\\)\\) OR ` +
    `\\(${dial('projectId')} AND ARRAY_CONTAINS\\(@keywordProjects, c\\.projectId\\)\\)\\)`));
  const params = bound(spec);
  const text = params['@keywords'].toLowerCase();
  const shows = (row, field) => !(row.vis && field in row.vis) || row.vis[field] >= level;
  return rows.filter(r => (shows(r, 'informationLabel') && r.informationLabel.toLowerCase().includes(text)) ||
    (shows(r, 'projectId') && params['@keywordProjects'].includes(r.projectId)));
}

/** Runs the emitted ORDER BY and OFFSET paging over the fixtures, as Cosmos would page them. */
function pageOf(spec, rows) {
  const m = / ORDER BY c\.(\w+) (ASC|DESC) OFFSET @skip LIMIT @size$/.exec(spec.query);
  assert.ok(m, `no one-key ORDER BY paged by OFFSET in: ${spec.query}`);
  const [, field, direction] = m;
  const sign = direction === 'DESC' ? -1 : 1;
  const { '@skip': skip, '@size': size } = bound(spec);
  return [...rows].sort((a, b) => sign * a[field].localeCompare(b[field])).slice(skip, skip + size);
}

test('GET /search?dataset=CommentPeriod&and[status]=open', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test('the predicate admits the open period and neither of its neighbours', async () => {
    const seen = stubPeriods(t, STATE_ROWS);

    const { status } = await get(OPEN);

    assert.strictEqual(status, 200);
    const [read] = periodSpecs(seen);
    assert.deepStrictEqual(applyOpenPredicate(read, STATE_ROWS).map(r => r.id), [PERIOD_EAGLE_ID],
      'a period that has not started, and one that has closed, are both outside the window');
    // Soonest to close first: the rail's whole ordering claim, and a key `SORTABLE` already allows.
    assert.match(read.query, /ORDER BY c\.dateCompleted ASC$/);
  });

  await t.test('it is cross-partition, and capped rather than paged', async () => {
    const seen = stubPeriods(t, [OPEN_NOW]);

    await get(`${OPEN}&pageSize=7`);

    const [{ options }] = seen.filter(s => s.container === 'commentPeriods');
    assert.strictEqual(options.partitionKey, undefined,
      '"open" is not a property of any one project, so this read cannot bind a parent');
    // An absent maxItemCount puts cosmos.query on the fetchAll path, which drains every partition.
    assert.strictEqual(options.maxItemCount, 7);
  });

  await t.test('the caller ACL reaches Cosmos on the open read and on the closed count', async () => {
    const seen = stubPeriods(t, [OPEN_NOW]);

    await get(OPEN);

    const specs = periodSpecs(seen);
    assert.strictEqual(specs.length, 2, 'the list and the count are two reads');
    for (const spec of specs) {
      assert.ok(boundValues(spec).includes('public'),
        'the anonymous ACL must be in every cross-partition predicate');
    }
  });

  // A cross-partition read is where an ACL slip stops being one project's problem, so this is the
  // case that matters most: the same URL, two callers, two different corpora.
  await t.test('a private period is withheld from the public and answered to staff', async () => {
    const privatePeriod = periodRow({
      id: 'CP-private', eagleId: 'CP-private',
      dateStarted: daysOut(-1), dateCompleted: daysOut(5),
      read: PRIVATE_ACL, isPublished: false
    });
    const rows = [OPEN_NOW, privatePeriod];

    const anon = stubPeriods(t, rows);
    await get(OPEN);
    const anonAcl = boundValues(periodSpecs(anon)[0]);
    t.mock.restoreAll();

    const staff = stubPeriods(t, rows);
    const staffRes = await getAsStaff(t, OPEN);

    assert.strictEqual(staffRes.status, 200);
    const staffAcl = boundValues(periodSpecs(staff)[0]);
    assert.ok(anonAcl.includes('public'), 'the anonymous read asks for public rows');
    assert.ok(!anonAcl.includes('staff'),
      'and must not carry a role it did not present — that is the whole isolation');
    assert.ok(staffAcl.includes('staff'), 'the staff credential widens the predicate');
    // The rows are the same fixtures; only the predicate differs, which is the point.
    assert.ok(PUBLIC_ACL.includes('public') && !PRIVATE_ACL.includes('public'),
      'the fixture pair is only meaningful while one of them is non-public');
  });

  await t.test('the closed count is a 30-day window that stops at now', async () => {
    const seen = stubPeriods(t, [OPEN_NOW], { commentPeriods: 4 });

    const { body } = await get(OPEN);

    // A SECOND MEASUREMENT, not a second total: `count` is the open rows, `closedCount` is what
    // shut recently, and the envelope keeps them apart.
    assert.strictEqual(body[0].closedCount, 4);
    assert.strictEqual(body[0].count, 1);
    assert.strictEqual(body[0].meta[0].searchResultsTotal, 1);

    const specs = periodSpecs(seen);
    const openRead = specs.find(s => /dateStarted/.test(s.query));
    const count = specs.find(s => /COUNT\(1\)/.test(s.query));
    assert.match(count.query, /\(\(c\.dateCompleted < @now AND NOT .*\)\) AND \(c\.dateCompleted >= @since\)$/);
    assert.match(count.query, /NOT \(IS_BOOL\(c\.isDeleted\) AND c\.isDeleted = true\)/);

    const countBound = bound(count);
    const openBound = bound(openRead);
    const since = Date.parse(countBound['@since']);
    const now = Date.parse(countBound['@now']);
    // Exact, not "close to" 30 days: both edges come from the one `new Date()` `openPeriods`
    // captures; a second clock read would drift by milliseconds.
    assert.strictEqual(now - since, 30 * 86400000, `window was ${(now - since) / 86400000} days`);
    // ...and the count's `@now` and closing day are the LITERAL SAME as the open read's: one shared
    // capture, not two `new Date()` calls a moment apart — the invariant `countClosedSince`'s doc claims.
    for (const name of ['@now', '@closingDayStart', '@closingDayEnd']) {
      assert.strictEqual(countBound[name], openBound[name], name);
    }
  });

  await t.test('the closed count leaves out a period whose parent the public cannot read', async () => {
    stubPeriods(t, [CLOSED, { ...CLOSED, id: 'CP-hidden', eagleId: 'CP-hidden', projectId: '999' }]);

    const { body } = await get(OPEN);

    assert.strictEqual(body[0].closedCount, 1);
  });

  await t.test('closedCount is omitted by every branch that did not measure one', async () => {
    stubPeriods(t, [OPEN_NOW]);

    const { body } = await get(
      `/api/search?dataset=CommentPeriod&and%5B_id%5D=${PERIOD_EAGLE_ID}`);

    assert.ok(!('closedCount' in body[0]),
      'a key that is sometimes a number and sometimes absent must never be a silent zero');
  });

  await t.test('status is reported applied, not dropped', async () => {
    stubPeriods(t, [OPEN_NOW]);

    const { body } = await get(OPEN);

    assert.strictEqual(body[0].meta[0].dropped, undefined,
      'a filter the branch consumed must not also be reported as ignored');
  });

  await t.test('each open row carries its project name', async () => {
    stubPeriods(t, [OPEN_NOW]);

    const { body } = await get(OPEN);

    const [row] = body[0].searchResults;
    assert.strictEqual(row.projectName, PROJECT_ROW.name);
    assert.strictEqual(row.project, PROJECT_ROW.eagleId);
  });

  await t.test('a privileged caller keeps a row whose project does not resolve, with no name', async () => {
    stubCosmos(t, { projects: [], commentPeriods: [OPEN_NOW] });

    const { body } = await getAsStaff(t, OPEN, ['sysadmin']);

    const [row] = body[0].searchResults;
    assert.strictEqual(row._id, PERIOD_EAGLE_ID, 'the period is still answered');
    assert.ok(!('projectName' in row), 'a name that was not read must not be made up');
  });

  // A failed publish cascade leaves a public period under a project the caller cannot read. The
  // total is the rows answered, not the rows read, or the page promises rows it never sends.
  const OPEN_TOO = periodRow({ id: 'CP-2', eagleId: 'CP-2', dateStarted: daysOut(-2), dateCompleted: daysOut(4) });
  for (const [name, path] of [['the rail', OPEN], ['an _id read', `${LIST}&and%5B_id%5D=${PERIOD_EAGLE_ID}`]]) {
    await t.test(`the public never sees a period whose project it cannot read: ${name}`, async () => {
      stubCosmos(t, { projects: [], notifications: [], commentPeriods: [OPEN_NOW, OPEN_TOO] });
      const warn = t.mock.method(logger, 'warn', () => {});

      const { status, body } = await get(path);

      assert.strictEqual(status, 200);
      assert.deepStrictEqual(body[0].searchResults, []);
      assert.strictEqual(body[0].count, 0);
      assert.strictEqual(body[0].meta[0].searchResultsTotal, 0);
      const withheld = warn.mock.calls.filter(c => /CommentPeriod withheld/.test(c.arguments[0]));
      assert.strictEqual(withheld.length, 1, 'one warning per request, not one per row');
    });
  }

  await t.test('project names come from one read for the page, not one per row', async () => {
    const other = { id: '208', eagleId: 'P-208', name: 'Bear Creek Quarry', read: PUBLIC_ACL };
    const rows = [
      OPEN_NOW,
      periodRow({ id: 'CP-2', eagleId: 'CP-2', projectId: '208',
        dateStarted: daysOut(-2), dateCompleted: daysOut(4) }),
      periodRow({ id: 'CP-3', eagleId: 'CP-3', projectId: '207',
        dateStarted: daysOut(-2), dateCompleted: daysOut(6) })
    ];
    const seen = stubCosmos(t, { projects: [PROJECT_ROW, other], commentPeriods: rows });

    const { body } = await get(OPEN);

    assert.deepStrictEqual(body[0].searchResults.map(r => r.projectName),
      [PROJECT_ROW.name, other.name, PROJECT_ROW.name]);
    assert.strictEqual(specsFor(seen, 'projects').length, 2,
      'one read for the three rows, one for the parents the closed count keeps to');
  });

  // AN UNKNOWN STATUS IS THE DANGEROUS ONE: falling through would answer the whole corpus under a
  // 200, which reads exactly like "every period matches your filter".
  await t.test('an unknown status is a 400, never a full corpus', async () => {
    const seen = stubPeriods(t, [OPEN_NOW, CLOSED]);

    const { status, body } = await get(
      '/api/search?dataset=CommentPeriod&and%5Bstatus%5D=finished');

    assert.strictEqual(status, 400);
    assert.match(body.error, /and\[status\] must be one of open, upcoming, closed/);
    assert.deepStrictEqual(periodSpecs(seen), [],
      'and it is refused before any read is made');
  });

  await t.test('an empty status is refused too, not read as "no filter"', async () => {
    const { status } = await get('/api/search?dataset=CommentPeriod&and%5Bstatus%5D=');
    assert.strictEqual(status, 400);
  });
});

test('GET /search?dataset=CommentPeriod with no project lists every period', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  const ROWS = ['CP-a', 'CP-b', 'CP-c', 'CP-d'].map(id => periodRow({ id, eagleId: id }));

  await t.test('it is paged, and searchResultsTotal is the whole list', async () => {
    const seen = stubPeriods(t, ROWS, { commentPeriods: 9 });

    const { status, body } = await get(`${LIST}&pageNum=1&pageSize=2`);

    assert.strictEqual(status, 200);
    assert.deepStrictEqual(body[0].searchResults.map(r => r._id), ['CP-c', 'CP-d']);
    assert.strictEqual(body[0].meta[0].searchResultsTotal, 9);
    const read = seen.find(s => s.container === 'commentPeriods' && /OFFSET @skip/.test(s.spec.query));
    assert.strictEqual(read.options.partitionKey, undefined, 'no project, so no partition');
  });

  // A period whose parent the caller cannot read (unpublished, or gone) is left out by the read
  // itself, so the total is every row the pages send and no page comes back short.
  await t.test('a period under a parent the public cannot read is neither paged nor counted', async () => {
    const hidden = periodRow({ id: 'CP-hidden', eagleId: 'CP-hidden', projectId: '999' });
    stubPeriods(t, [hidden, ...ROWS]);

    const { body } = await get(`${LIST}&pageNum=0&pageSize=2`);

    assert.deepStrictEqual(body[0].searchResults.map(r => r._id), ['CP-a', 'CP-b'], 'a full page');
    assert.strictEqual(body[0].count, ROWS.length);
  });

  await t.test('the last of more than 200 parents still has its period listed and counted', async () => {
    const projects = Array.from({ length: 201 }, (_, i) => ({ ...PROJECT_ROW, id: `P-${i}`, eagleId: `E-${i}` }));
    stubCosmos(t, {
      projects,
      commentPeriods: projects.map(({ id }) => periodRow({ id: `CP-${id}`, eagleId: `CP-${id}`, projectId: id }))
    });
    // `stubCosmos` ignores an id list, so one batch would answer every parent.
    t.mock.method(projectsRepo, 'listByIds', async (access, ids) => projects.filter(p => ids.includes(p.id)));

    const { body } = await get(`${LIST}&pageNum=2&pageSize=100`);

    assert.deepStrictEqual(body[0].searchResults.map(r => r._id), ['CP-P-200']);
    assert.strictEqual(body[0].count, 201);
  });

  await t.test('staff still page and count a period whose parent does not resolve', async () => {
    const hidden = periodRow({ id: 'CP-hidden', eagleId: 'CP-hidden', projectId: '999' });
    stubPeriods(t, [hidden, ...ROWS]);

    const { body } = await getAsStaff(t, `${LIST}&pageNum=0&pageSize=2`, ['sysadmin']);

    assert.deepStrictEqual(body[0].searchResults.map(r => r._id), ['CP-hidden', 'CP-a']);
    assert.strictEqual(body[0].count, ROWS.length + 1);
  });

  await t.test('rows carry their Eagle project id and project name', async () => {
    stubPeriods(t, [OPEN_NOW]);

    const { body } = await get(LIST);

    assert.strictEqual(body[0].searchResults[0].project, PROJECT_ROW.eagleId);
    assert.strictEqual(body[0].searchResults[0].projectName, PROJECT_ROW.name);
  });

  await t.test('a parent name or Eagle id dialled below the caller never labels its period', async () => {
    const dialled = { ...PROJECT_ROW, vis: { name: 2, eagleId: 2 } };
    stubCosmos(t, { projects: [dialled], commentPeriods: [OPEN_NOW] });

    const { body } = await get(LIST);

    const [row] = body[0].searchResults;
    assert.strictEqual(row._id, PERIOD_EAGLE_ID, 'the period itself is still answered');
    assert.strictEqual(row.project, null);
    assert.ok(!('projectName' in row), 'a staff-only name must not reach an anonymous caller');
  });

  await t.test('the anonymous ACL reaches the list and the count, and staff widens it', async () => {
    const anon = stubPeriods(t, ROWS);
    await get(LIST);
    const [anonRead, anonCount] = periodSpecs(anon);
    t.mock.restoreAll();
    const staff = stubPeriods(t, ROWS);
    await getAsStaff(t, LIST);
    const [staffRead] = periodSpecs(staff);

    assert.ok(boundValues(anonRead).includes('public'));
    assert.ok(!boundValues(anonRead).includes('staff'), 'no role the caller did not present');
    assert.ok(boundValues(anonCount).includes('public'), 'the total uses the same predicate');
    assert.ok(boundValues(staffRead).includes('staff'));
  });

  await t.test('keywords match the period label or the project name, not the corpus', async () => {
    const other = periodRow({ id: 'CP-other', eagleId: 'CP-other', projectId: '208',
      informationLabel: 'Draft terms' });
    const labelled = periodRow({ id: 'CP-label', eagleId: 'CP-label', projectId: '208',
      informationLabel: 'Wind farm open house' });
    const rows = [OPEN_NOW, other, labelled];
    const quarry = { id: '208', eagleId: 'P-208', name: 'Bear Creek Quarry', read: PUBLIC_ACL };
    const seen = stubCosmos(t, { projects: [PROJECT_ROW, quarry], commentPeriods: rows });

    // Quoted, as eagle-api allowed: the quotes are stripped before matching.
    const { status } = await get(`${LIST}&keywords=%22WIND%22`);

    assert.strictEqual(status, 200);
    const [read, count] = periodSpecs(seen);
    assert.deepStrictEqual(bound(read)['@keywordProjects'], ['207'], 'only the project named "wind"');
    assert.deepStrictEqual(applyKeywordPredicate(read, rows).map(r => r.id),
      [PERIOD_EAGLE_ID, 'CP-label'],
      'OPEN_NOW via its project name, CP-label via its own label, CP-other by neither');
    assert.deepStrictEqual(applyKeywordPredicate(count, rows).map(r => r.id),
      [PERIOD_EAGLE_ID, 'CP-label']);
  });

  await t.test('a label or project link its row dials below the caller does not match', async () => {
    const hiddenLabel = periodRow({ id: 'CP-hidden-label', eagleId: 'CP-hidden-label', projectId: '208',
      informationLabel: 'Wind survey', vis: { informationLabel: 2 } });
    const hiddenLink = periodRow({ id: 'CP-hidden-link', eagleId: 'CP-hidden-link', projectId: '207',
      informationLabel: 'Draft terms', vis: { projectId: 2 } });
    const rows = [hiddenLabel, hiddenLink];

    let seen = stubCosmos(t, { projects: [PROJECT_ROW], commentPeriods: rows });
    await get(`${LIST}&keywords=wind`);
    assert.strictEqual(periodSpecs(seen).length, 2, 'the page and its count');
    for (const spec of periodSpecs(seen)) {
      assert.deepStrictEqual(bound(spec)['@keywordProjects'], ['207']);
      assert.deepStrictEqual(applyKeywordPredicate(spec, rows).map(r => r.id), [], 'anonymous, level 4');
    }

    t.mock.restoreAll();
    seen = stubCosmos(t, { projects: [PROJECT_ROW], commentPeriods: rows });
    await getAsStaff(t, `${LIST}&keywords=wind`);
    assert.strictEqual(periodSpecs(seen).length, 2, 'the page and its count');
    for (const spec of periodSpecs(seen)) {
      assert.deepStrictEqual(applyKeywordPredicate(spec, rows, 2).map(r => r.id), ['CP-hidden-label', 'CP-hidden-link'],
        'staff, level 2');
    }
  });

  await t.test('the project-name lookup runs under the caller ACL', async () => {
    const seen = stubPeriods(t, [OPEN_NOW]);

    await get(`${LIST}&keywords=wind`);

    const [lookup] = specsFor(seen, 'projects');
    assert.match(lookup.query, /CONTAINS\(c\.name, @name, true\)/);
    assert.ok(boundValues(lookup).includes('public'),
      'a private project name must not pull its periods into a public answer');
  });

  for (const [status, expected] of [['upcoming', ['CP-future']], ['closed', ['CP-past']]]) {
    await t.test(`status=${status} admits only ${expected}, on the list and the count`, async () => {
      const rows = [...STATE_ROWS, UNDATED];
      const seen = stubPeriods(t, rows);

      const res = await get(`${LIST}&and%5Bstatus%5D=${status}`);

      assert.strictEqual(res.status, 200);
      const [read, count] = periodSpecs(seen);
      assert.deepStrictEqual(applyStatusPredicate(read, rows).map(r => r.id), expected);
      assert.deepStrictEqual(applyStatusPredicate(count, rows).map(r => r.id), expected);
      assert.strictEqual(res.body[0].meta[0].dropped, undefined, 'status is applied, not dropped');
    });
  }

  // The search tab sends `open` with `sortBy` always and keywords often; the rail sends neither. The
  // tab must get the paged, keyword-filtered list, not the capped rail that ignores both.
  const OPEN_LABELLED = periodRow({ id: 'CP-open-label', eagleId: 'CP-open-label', projectId: '208',
    informationLabel: 'Wind farm open house', dateStarted: daysOut(-1), dateCompleted: daysOut(9) });
  const OPEN_OTHER = periodRow({ id: 'CP-open-other', eagleId: 'CP-open-other', projectId: '208',
    informationLabel: 'Draft terms', dateStarted: daysOut(-1), dateCompleted: daysOut(9) });
  const TAB_ROWS = [...STATE_ROWS, OPEN_LABELLED, OPEN_OTHER];

  /** The list read and count, each narrowed to open periods matching `wind`, as Cosmos would. */
  function assertOpenKeywordList(seen) {
    const [read, count] = periodSpecs(seen);
    for (const spec of [read, count]) {
      assert.deepStrictEqual(
        applyKeywordPredicate(spec, applyOpenPredicate(spec, TAB_ROWS)).map(r => r.id),
        [PERIOD_EAGLE_ID, 'CP-open-label'],
        'open AND (label or project name): neither neighbour, nor the open period matching neither');
    }
    return read;
  }

  await t.test('status=open with sortBy is the paged list, with keywords applied', async () => {
    const seen = stubPeriods(t, TAB_ROWS, { commentPeriods: 9 });

    const { status, body } = await get(
      `${OPEN}&sortBy=-dateStarted&keywords=wind&pageNum=1&pageSize=2`);

    assert.strictEqual(status, 200);
    const read = assertOpenKeywordList(seen);
    assert.deepStrictEqual([bound(read)['@skip'], bound(read)['@size']], [2, 2], 'paged');
    assert.strictEqual(body[0].meta[0].searchResultsTotal, 9, 'the whole list, not the page');
    assert.ok(!('closedCount' in body[0]), 'the rail count belongs to the rail read only');
  });

  await t.test('status=open with sortBy and no keywords is the list, not the rail', async () => {
    const seen = stubPeriods(t, TAB_ROWS, { commentPeriods: 9 });

    const { body } = await get(`${OPEN}&sortBy=-dateStarted`);

    const [read] = periodSpecs(seen);
    assert.deepStrictEqual(applyOpenPredicate(read, TAB_ROWS).map(r => r.id),
      [PERIOD_EAGLE_ID, 'CP-open-label', 'CP-open-other']);
    assert.strictEqual(body[0].meta[0].searchResultsTotal, 9);
  });

  await t.test('status=open with keywords and no sortBy is the list too', async () => {
    const seen = stubPeriods(t, TAB_ROWS, { commentPeriods: 9 });

    const { body } = await get(`${OPEN}&keywords=wind`);

    assertOpenKeywordList(seen);
    assert.strictEqual(body[0].meta[0].searchResultsTotal, 9);
    assert.ok(!('closedCount' in body[0]));
  });

  // Every sort key puts a different pair on page 2, so a wrong key, direction or offset shows.
  const SORT_ROWS = [
    ['CP-a', '2026-01-01', '2026-03-01'], ['CP-b', '2026-02-01', '2026-01-15'],
    ['CP-c', '2026-03-01', '2026-02-01'], ['CP-d', '2026-04-01', '2026-04-15']
  ].map(([id, started, completed]) => periodRow({
    id, eagleId: id, dateStarted: `${started}T00:00:00.000Z`, dateCompleted: `${completed}T00:00:00.000Z`
  }));

  for (const [sortBy, page, meaning] of [
    ['', ['CP-b', 'CP-a'], 'newest start first, the default'],
    ['&sortBy=%2BdateStarted', ['CP-c', 'CP-d'], 'oldest start first'],
    ['&sortBy=-dateCompleted', ['CP-c', 'CP-b'], 'latest close first'],
    ['&sortBy=%2BdateCompleted', ['CP-a', 'CP-d'], 'soonest close first']
  ]) {
    await t.test(`page 2 of ${decodeURIComponent(sortBy) || 'no sortBy'} is ${meaning}`, async () => {
      const seen = stubPeriods(t, SORT_ROWS);

      await get(`${LIST}${sortBy}&pageNum=1&pageSize=2`);

      const [read] = periodSpecs(seen);
      assert.deepStrictEqual(pageOf(read, SORT_ROWS).map(r => r.id), page);
    });
  }
});

test('GET /search/counts carries a CommentPeriod total', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  await t.test('it is the list predicate counted under the caller ACL', async () => {
    const seen = stubPeriods(t, [OPEN_NOW], { commentPeriods: 6 });

    const { status, body } = await get('/api/search/counts?datasets=CommentPeriod&keywords=wind');

    assert.strictEqual(status, 200);
    assert.strictEqual(body[0].counts.CommentPeriod, 6);
    const [count] = periodSpecs(seen);
    assert.match(count.query, /COUNT\(1\)/);
    assert.ok(boundValues(count).includes('public'));
    assert.deepStrictEqual(applyKeywordPredicate(count, [OPEN_NOW]).map(r => r.id), [PERIOD_EAGLE_ID]);
  });

  await t.test('it leaves out a period whose parent the public cannot read, as the list does', async () => {
    stubPeriods(t, [OPEN_NOW, periodRow({ id: 'CP-hidden', eagleId: 'CP-hidden', projectId: '999' })]);

    const { body } = await get('/api/search/counts?datasets=CommentPeriod');

    assert.strictEqual(body[0].counts.CommentPeriod, 1);
  });
});

test('the unscoped CommentPeriod list: paging, limits and routing', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  // DEMI holds ~1200 periods; a page past row 1000 must still be answered.
  const MANY = Array.from({ length: 1200 }, (_, i) => {
    const id = `CP-${String(i).padStart(4, '0')}`;
    return periodRow({ id, eagleId: id });
  });

  await t.test('a page past row 1000 is answered from the whole list', async () => {
    const seen = stubPeriods(t, MANY);

    const { status, body } = await getAsStaff(t, `${LIST}&pageNum=11&pageSize=100`);

    assert.strictEqual(status, 200);
    assert.strictEqual(body[0].searchResults.length, 100);
    assert.strictEqual(body[0].searchResults[0]._id, 'CP-1100');
    assert.strictEqual(body[0].searchResults[99]._id, 'CP-1199');
    assert.strictEqual(body[0].meta[0].searchResultsTotal, 1200);
    const [read] = periodSpecs(seen);
    assert.deepStrictEqual([bound(read)['@skip'], bound(read)['@size']], [1100, 100]);
  });

  await t.test('a page past the end is empty and the total still stands', async () => {
    stubPeriods(t, MANY);

    const { body } = await getAsStaff(t, `${LIST}&pageNum=50&pageSize=100`);

    assert.deepStrictEqual(body[0].searchResults, []);
    assert.strictEqual(body[0].meta[0].searchResultsTotal, 1200);
  });

  await t.test('a staff pageSize over 1000 is clamped to 1000', async () => {
    const seen = stubPeriods(t, MANY);

    const { body } = await getAsStaff(t, `${LIST}&pageSize=2000`);

    assert.strictEqual(bound(periodSpecs(seen)[0])['@size'], 1000);
    assert.strictEqual(body[0].searchResults.length, 1000);
  });

  await t.test('an anonymous pageSize over its cap is refused, not truncated', async () => {
    const seen = stubPeriods(t, MANY);

    const over = await get(`${LIST}&pageSize=101`);
    assert.strictEqual(over.status, 400);
    assert.match(over.body.error, /pageSize above 100 requires an authenticated request/);
    assert.deepStrictEqual(periodSpecs(seen), [], 'refused before any read');

    const atCap = await get(`${LIST}&pageSize=100`);
    assert.strictEqual(atCap.status, 200);
    assert.strictEqual(atCap.body[0].searchResults.length, 100);
  });

  await t.test('the open rail refuses an anonymous pageSize over the cap too', async () => {
    stubPeriods(t, [OPEN_NOW]);
    const { status } = await get(`${OPEN}&pageSize=500`);
    assert.strictEqual(status, 400);
  });

  await t.test('deleted periods are excluded from the list and the count', async () => {
    const seen = stubPeriods(t, [OPEN_NOW]);

    await get(LIST);

    const [read, count] = periodSpecs(seen);
    for (const spec of [read, count]) {
      assert.match(spec.query, /NOT \(IS_BOOL\(c\.isDeleted\) AND c\.isDeleted = true\)/);
    }
  });

  await t.test('open plus pageNum, with no sortBy, is the paged list, not the rail', async () => {
    const seen = stubPeriods(t, STATE_ROWS);

    const { body } = await get(`${OPEN}&pageNum=1&pageSize=2`);

    const [read] = periodSpecs(seen);
    assert.deepStrictEqual([bound(read)['@skip'], bound(read)['@size']], [2, 2]);
    assert.ok(!('closedCount' in body[0]), 'the rail count belongs to the rail read only');
  });

  await t.test('open with an empty or quotes-only keyword is still the rail', async () => {
    for (const extra of ['&keywords=', '&q=%22%22']) {
      stubPeriods(t, [OPEN_NOW], { commentPeriods: 3 });
      const { body } = await get(`${OPEN}${extra}`);
      assert.strictEqual(body[0].closedCount, 3, `${extra} is the rail`);
      t.mock.restoreAll();
    }
  });

  await t.test('q is an alias for keywords on the list', async () => {
    const seen = stubPeriods(t, [OPEN_NOW]);

    await get(`${LIST}&q=wind`);

    assert.strictEqual(bound(periodSpecs(seen)[0])['@keywords'], 'wind');
  });

  await t.test('a one-character keyword matches labels only, with no project-name read', async () => {
    const seen = stubPeriods(t, [OPEN_NOW]);

    await get(`${LIST}&keywords=w`);

    assert.deepStrictEqual(specsFor(seen, 'projects').filter(s => /CONTAINS\(c\.name/.test(s.query)), []);
    const [read] = periodSpecs(seen);
    assert.strictEqual(bound(read)['@keywords'], 'w');
    assert.deepStrictEqual(bound(read)['@keywordProjects'], []);
  });

  await t.test('a repeated status is refused, not narrowed to the first', async () => {
    const seen = stubPeriods(t, [OPEN_NOW]);

    const { status, body } = await get(`${LIST}&and%5Bstatus%5D=open&and%5Bstatus%5D=closed`);

    assert.strictEqual(status, 400);
    assert.match(body.error, /and\[status\] takes one value/);
    assert.deepStrictEqual(periodSpecs(seen), []);
  });

  await t.test('an unusable sortBy is reported dropped and the default order applies', async () => {
    const seen = stubPeriods(t, [OPEN_NOW]);

    const { body } = await get(`${LIST}&sortBy=-score`);

    assert.deepStrictEqual(body[0].meta[0].dropped, { filter: [], sort: ['score'] });
    assert.match(periodSpecs(seen)[0].query, /ORDER BY c\.dateStarted DESC/);
  });

  await t.test('status beside a project filter is reported dropped', async () => {
    stubPeriods(t, [OPEN_NOW]);

    const { status, body } = await get(
      `${LIST}&and%5Bproject%5D=${PROJECT_EAGLE_ID}&and%5Bstatus%5D=open`);

    assert.strictEqual(status, 200);
    assert.deepStrictEqual(body[0].meta[0].dropped.filter, ['status']);
  });

  await t.test('the badge and the list bind the same keyword for "wind  farm"', async () => {
    const list = stubPeriods(t, [OPEN_NOW]);
    await get(`${LIST}&keywords=wind%20%20farm`);
    const listCount = periodSpecs(list).find(s => /COUNT\(1\)/.test(s.query));
    t.mock.restoreAll();

    const badge = stubPeriods(t, [OPEN_NOW]);
    await get('/api/search/counts?datasets=CommentPeriod&keywords=wind%20%20farm');
    const [badgeCount] = periodSpecs(badge);

    assert.strictEqual(bound(listCount)['@keywords'], 'wind farm');
    assert.strictEqual(bound(badgeCount)['@keywords'], bound(listCount)['@keywords']);
    assert.deepStrictEqual(bound(badgeCount)['@keywordProjects'], bound(listCount)['@keywordProjects']);
  });
});

// eagle-public's `closesAt`: a `dateCompleted` at exactly Pacific midnight stays open to the end of
// that Pacific day. The server must label the same rows the page does.
test('the closing day follows the Pacific calendar, as eagle-public does', async (t) => {
  t.afterEach(() => t.mock.restoreAll());

  const closing = (id, dateCompleted) =>
    periodRow({ id, eagleId: id, dateStarted: '2026-09-01T07:00:00.000Z', dateCompleted });
  // 11:00 PDT; that day's Pacific midnight is 07:00Z.
  const NOW = '2026-09-22T18:00:00.000Z';
  const ROWS = [
    closing('today', '2026-09-22T07:00:00.000Z'),
    closing('today-no-ms', '2026-09-22T07:00:00Z'),
    closing('this-morning', '2026-09-22T09:00:00.000Z'),
    closing('yesterday', '2026-09-21T07:00:00.000Z'),
    closing('tomorrow', '2026-09-23T07:00:00.000Z')
  ];
  const at = (tt, iso) => tt.mock.timers.enable({ apis: ['Date'], now: new Date(iso) });

  await t.test('the list: open keeps midnight-today, closed takes yesterday and this morning', async (tt) => {
    at(tt, NOW);
    const open = stubPeriods(tt, ROWS);
    await get(`${OPEN}&sortBy=-dateStarted`);
    const [openRead, openCount] = periodSpecs(open);
    for (const spec of [openRead, openCount]) {
      assert.deepStrictEqual(applyOpenPredicate(spec, ROWS).map(r => r.id), ['today', 'today-no-ms', 'tomorrow']);
    }
    tt.mock.restoreAll();

    const closed = stubPeriods(tt, ROWS);
    await get(`${LIST}&and%5Bstatus%5D=closed`);
    for (const spec of periodSpecs(closed)) {
      assert.deepStrictEqual(applyStatusPredicate(spec, ROWS).map(r => r.id), ['this-morning', 'yesterday']);
    }
  });

  await t.test('the rail shows midnight-today and does not count it as recently closed', async (tt) => {
    at(tt, NOW);
    const seen = stubPeriods(tt, ROWS);

    await get(OPEN);

    const [read, count] = periodSpecs(seen);
    assert.match(count.query, /COUNT\(1\)/);
    assert.deepStrictEqual(applyOpenPredicate(read, ROWS).map(r => r.id), ['today', 'today-no-ms', 'tomorrow']);
    assert.deepStrictEqual(applyStatusPredicate(count, ROWS).map(r => r.id), ['this-morning', 'yesterday']);
  });

  // DST ended at 09:00Z that day: midnight was 00:00 PDT (07:00Z), 08:00Z was 01:00 PDT. Year 2025
  // because tz 2026c keeps Vancouver on PDT through November 2026, so 2026 has no fall-back day.
  await t.test('on the day DST ends, only the PDT midnight counts as the closing day', async (tt) => {
    at(tt, '2025-11-02T20:00:00.000Z');
    const fallBack = (id, dateCompleted) =>
      periodRow({ id, eagleId: id, dateStarted: '2025-10-01T07:00:00.000Z', dateCompleted });
    const rows = [fallBack('pdt-midnight', '2025-11-02T07:00:00.000Z'), fallBack('one-am', '2025-11-02T08:00:00.000Z')];
    const seen = stubPeriods(tt, rows);

    await get(OPEN);

    const [read, count] = periodSpecs(seen);
    assert.deepStrictEqual(applyOpenPredicate(read, rows).map(r => r.id), ['pdt-midnight']);
    assert.deepStrictEqual(applyStatusPredicate(count, rows).map(r => r.id), ['one-am']);
  });
});
