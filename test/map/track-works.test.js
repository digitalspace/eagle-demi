'use strict';

// Track's works summary read for the map card. Track and Keycloak are faked; rows are synthetic.

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');
const config = require('../../src/config');
const trackWorks = require('../../src/map/track-works');

const TRACK = 'https://track.example';
const TOKEN_URL = `${config.keycloakIssuer}/protocol/openid-connect/token`;
const PROJECT = { trackProjectId: 42, description: 'A mine near the river.' };

/** Fakes Keycloak and Track; `answer(url, init)` gives Track's response. Returns every call made. */
function track(t, answer, { expiresIn = 300 } = {}) {
  const held = { base: config.trackApiBase, id: config.trackClientId, secret: config.trackClientSecret };
  Object.assign(config, { trackApiBase: TRACK, trackClientId: 'map-client', trackClientSecret: 'fake' });
  t.after(() => Object.assign(config, { trackApiBase: held.base, trackClientId: held.id, trackClientSecret: held.secret }));
  trackWorks.reset();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url, auth: init.headers && init.headers.Authorization });
    if (url === TOKEN_URL) return Response.json({ access_token: 'tok', expires_in: expiresIn });
    return answer(url, init);
  });
  return calls;
}

const work = (id, fields) => ({ id, work_type: { name: 'Amendment' }, simple_title: `Work ${id}`, ...fields });

test('returns every work type from the summary, including types 4 and 14', async (t) => {
  const rows = [1, 4, 8, 12, 13, 14].map(type => work(type, { work_type: { id: type, name: `Type ${type}` }, work_state: 'COMPLETED' }));
  track(t, () => Response.json(rows));
  const works = await trackWorks.projectWorks(PROJECT);
  assert.deepStrictEqual(works.map(w => w.id).sort((a, b) => a - b), [1, 4, 8, 12, 13, 14]);
  assert.strictEqual(works.find(w => w.id === 4).title, 'Type 4 - Work 4');
});

test('maps a row to the card fields; decision only with a decision date', async (t) => {
  track(t, () => Response.json([
    work(1, { work_state: 'COMPLETED', current_work_phase: { name: 'Decision' }, start_date: '2020-01-01T00:00:00+00:00', decision_date: '2021-02-03T00:00:00+00:00', decision: 'Amendment Granted' }),
    work(2, { work_state: 'IN_PROGRESS', work_type: null, simple_title: '  ', title: 'Fallback title', decision: 'Earlier outcome' })
  ]));
  const [inProgress, decided] = await trackWorks.projectWorks(PROJECT);
  assert.deepStrictEqual(decided, {
    id: 1, title: 'Amendment - Work 1', state: 'COMPLETED', phaseName: 'Decision', startDate: '2020-01-01T00:00:00+00:00',
    decisionDate: '2021-02-03T00:00:00+00:00', description: null, decision: 'Amendment Granted'
  });
  assert.strictEqual(inProgress.title, 'Fallback title');
  assert.strictEqual(inProgress.decision, null);
  assert.strictEqual(inProgress.decisionDate, null);
});

test('description falls back to epic_description and drops one equal to the project description', async (t) => {
  track(t, () => Response.json([
    work(1, { report_description: ' Report text ', epic_description: 'Epic text', work_decision_date: '2024-01-01' }),
    work(2, { report_description: '', epic_description: 'Epic text', work_decision_date: '2023-01-01' }),
    work(3, { epic_description: ' A mine near the river. ', work_decision_date: '2022-01-01' })
  ]));
  const works = await trackWorks.projectWorks(PROJECT);
  assert.deepStrictEqual(works.map(w => [w.id, w.description]), [[1, 'Report text'], [2, 'Epic text'], [3, null]]);
});

test('in-progress works first by start date, then by decision date', async (t) => {
  track(t, () => Response.json([
    work('done-old', { work_state: 'COMPLETED', decision_date: '2019-05-01T00:00:00' }),
    work('undated', { work_state: 'SUSPENDED' }),
    work('run-old', { work_state: 'IN_PROGRESS', start_date: '2021-01-01T00:00:00+00:00' }),
    work('done-new', { work_state: 'COMPLETED', work_decision_date: '2023-07-01T00:00:00+00:00', decision_date: '2018-01-01' }),
    work('run-new', { work_state: 'IN_PROGRESS', start_date: '2024-03-01T00:00:00+00:00' })
  ]));
  const works = await trackWorks.projectWorks(PROJECT);
  assert.deepStrictEqual(works.map(w => w.id), ['run-new', 'run-old', 'done-new', 'done-old', 'undated']);
});

test('calls exactly <trackApiBase>/api/v1/projects/<trackProjectId>/works/summary once, with the token', async (t) => {
  const calls = track(t, () => Response.json([]));
  await trackWorks.projectWorks(PROJECT);
  assert.deepStrictEqual(calls.filter(c => c.url !== TOKEN_URL), [{ url: `${TRACK}/api/v1/projects/42/works/summary`, auth: 'Bearer tok' }]);
});

test('second read inside 5 minutes makes no Track call; after 5 minutes it reads again with the same token', async (t) => {
  const calls = track(t, () => Response.json([work(1, {})]), { expiresIn: 3600 });
  const now = Date.now();
  await trackWorks.projectWorks(PROJECT, now);
  const again = await trackWorks.projectWorks(PROJECT, now + 4 * 60_000);
  assert.strictEqual(again.length, 1);
  assert.deepStrictEqual(calls.map(c => c.url === TOKEN_URL ? 'token' : 'works'), ['token', 'works']);
  await trackWorks.projectWorks(PROJECT, now + 5 * 60_000);
  assert.deepStrictEqual(calls.map(c => c.url === TOKEN_URL ? 'token' : 'works'), ['token', 'works', 'works']);
});

test('a token Track refuses is dropped, so the next read fetches a fresh one', async (t) => {
  let status = 401;
  const calls = track(t, () => (status === 401 ? new Response('', { status }) : Response.json([])));
  await assert.rejects(trackWorks.projectWorks(PROJECT), { name: 'TrackWorksError', timeout: false });
  status = 200;
  await trackWorks.projectWorks(PROJECT);
  assert.deepStrictEqual(calls.map(c => c.url === TOKEN_URL ? 'token' : 'works'), ['token', 'works', 'token', 'works']);
});

test('a token with no lifetime is not reused', async (t) => {
  const calls = track(t, () => Response.json([]), { expiresIn: null });
  await trackWorks.projectWorks({ trackProjectId: 1 });
  await trackWorks.projectWorks({ trackProjectId: 2 });
  assert.strictEqual(calls.filter(c => c.url === TOKEN_URL).length, 2);
});

test('a reply that is not a list fails and is not cached', async (t) => {
  let body = { message: 'oops' };
  const calls = track(t, () => Response.json(body));
  await assert.rejects(trackWorks.projectWorks(PROJECT), { name: 'TrackWorksError', timeout: false });
  body = [];
  assert.deepStrictEqual(await trackWorks.projectWorks(PROJECT), []);
  assert.strictEqual(calls.filter(c => c.url !== TOKEN_URL).length, 2);
});

test('the works call gives up within 16 s, so APIM\'s 30 s never runs out first', () => {
  assert.ok(trackWorks.TIMEOUTS.worksMs + trackWorks.TIMEOUTS.tokenMs < 30_000);
  assert.ok(trackWorks.TIMEOUTS.worksMs <= 16_000);
});
