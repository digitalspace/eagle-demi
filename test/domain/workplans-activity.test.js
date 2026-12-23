'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { activityGroupOf, projectPeopleOf } = require('../../src/domain/workplans-activity');

const decided = (name) => ({ eacDecision: { _id: 'list-1', name, legislation: 2002, listOrder: 1 } });
const sheetWork = (workState) => ({ source: 'sheet', workState, isActive: true });
const trackWork = (workState, isActive = true) => ({ source: 'track', workState, isActive });

test('a project with a running work of any type is active, even with an ending decision', () => {
  assert.strictEqual(activityGroupOf(decided('Certificate Issued'), [sheetWork('completed'), sheetWork('in-progress')]), 'active');
  assert.strictEqual(activityGroupOf(decided('Certificate Refused'), [trackWork('IN_PROGRESS')]), 'active');
});

test('a suspended work counts as active', () => {
  assert.strictEqual(activityGroupOf(decided('Withdrawn'), [trackWork('SUSPENDED')]), 'active');
});

test('each ending decision gives its end group in any case and with surrounding spaces', () => {
  const groupsOf = (names) => names.map(name => activityGroupOf(decided(name), []));
  assert.deepStrictEqual(groupsOf(['  WITHDRAWN', 'Application Withdrawn ', 'terminated', ' Assessment TERMINATED ',
    'certificate refused', 'Certificate Expired']), Array(6).fill('did-not-proceed'));
  assert.deepStrictEqual(groupsOf([' project designated NON-REVIEWABLE', 'Not Designated Reviewable  ', 'REGULATORY transfer']),
    Array(3).fill('no-longer-regulated'));
});

test('a decision stored as a bare string is read as its name', () => {
  assert.strictEqual(activityGroupOf({ eacDecision: ' Terminated ' }, []), 'did-not-proceed');
});

test('a project with no running work and no ending decision is steady-state', () => {
  const idle = [sheetWork('completed'), sheetWork('inactive'), trackWork('IN_PROGRESS', false)];
  assert.strictEqual(activityGroupOf(decided('Certificate Issued'), idle), 'steady-state');
  assert.strictEqual(activityGroupOf(decided('Certificate Not Required'), []), 'steady-state');
  assert.strictEqual(activityGroupOf(decided('Exemption Order'), []), 'steady-state');
  assert.strictEqual(activityGroupOf(decided('Pre-EA Act Approval'), []), 'steady-state');
});

test('a missing, null or redacted decision is steady-state unless a work runs', () => {
  assert.strictEqual(activityGroupOf({}, []), 'steady-state');
  assert.strictEqual(activityGroupOf({ eacDecision: null }, undefined), 'steady-state');
  assert.strictEqual(activityGroupOf(decided(null), []), 'steady-state');
  assert.strictEqual(activityGroupOf({}, [sheetWork('in-progress')]), 'active');
});

test('a paused work before any decision is active', () => {
  const pausedTrack = trackWork('IN_PROGRESS', false);
  assert.strictEqual(activityGroupOf({}, [pausedTrack]), 'active');
  assert.strictEqual(activityGroupOf(decided(' in PROGRESS '), [trackWork('SUSPENDED', false)]), 'active');
  assert.strictEqual(activityGroupOf({ eacDecision: null }, [sheetWork('completed'), sheetWork('inactive')]), 'active');
});

test('a paused work leaves an ended project in its end group', () => {
  assert.strictEqual(activityGroupOf(decided('Withdrawn'), [trackWork('IN_PROGRESS', false), sheetWork('inactive')]), 'did-not-proceed');
});

test('a paused work leaves a project steady-state when its stored decision is hidden from the caller', () => {
  assert.strictEqual(activityGroupOf({ decisionHidden: true }, [trackWork('IN_PROGRESS', false), sheetWork('inactive')]), 'steady-state');
});

const TODAY = '2026-06-30';
const shownAs = (name) => ({ name, username: null, email: `${name.toLowerCase().replace(' ', '.')}@example.invalid` });
const person = (name, role) => ({ ...shownAs(name), role });
const work = (workId, fields, staff = []) => ({ workId, source: 'track', workState: null, isActive: true, ...fields, staff });
const peopleOf = (works, group = 'active') => projectPeopleOf(works, w => w.staff, TODAY, group);
const lead = (name) => person(name, 'Work Lead');
const epd = (name) => person(name, 'Responsible EPD');

test('the project EPD comes from the latest-started work that names one, an undated start last, ties by work id', () => {
  const works = [work('w-1', { startDate: '2020-01-01' }, [epd('Person Old')]),
    work('w-3', { startDate: '2022-01-01' }, [epd('Person Late')]), work('w-2', { startDate: '2022-01-01' }, [epd('Person Tie')]),
    work('w-4', { startDate: null }, [epd('Person Undated')]), work('w-5', { startDate: '2024-01-01' }, [lead('Person Lead')])];
  assert.deepStrictEqual(peopleOf(works).projectEpd, shownAs('Person Tie'));
  assert.deepStrictEqual(peopleOf([works[3]]).projectEpd, shownAs('Person Undated'));
});

test('the project Lead comes from the latest-started ongoing work, then an upcoming one, then one finished in the last 90 days', () => {
  const running = work('w-run', { startDate: '2024-01-01', workState: 'IN_PROGRESS', isActive: true }, [lead('Person Running')]);
  const paused = work('w-pause', { startDate: '2023-01-01', workState: 'inactive', source: 'sheet' }, [lead('Person Paused')]);
  const upcoming = work('w-next', { startDate: '2026-08-01' }, [lead('Person Next')]);
  const later = work('w-later', { startDate: '2027-01-01' }, [lead('Person Later')]);
  const finished = work('w-done', { startDate: '2025-01-01', decisionDate: '2026-04-01' }, [lead('Person Done')]);
  const leadOf = (works) => peopleOf(works).projectLead;
  assert.deepStrictEqual([leadOf([finished, later, upcoming, paused, running]), leadOf([finished, upcoming, paused]),
    leadOf([finished, later, upcoming]), leadOf([finished])], [shownAs('Person Running'), shownAs('Person Paused'),
    shownAs('Person Next'), shownAs('Person Done')]);
});

test('a paused work gives no Lead to a project that is not active, in any tier, but still gives the EPD', () => {
  const paused = (workId, fields) => work(workId, { workState: 'inactive', source: 'sheet', ...fields }, [lead('Person Paused'), epd('Person Epd')]);
  const ongoing = work('w-track', { startDate: '2023-01-01', workState: 'IN_PROGRESS', isActive: false }, [lead('Person Paused'), epd('Person Epd')]);
  const upcoming = paused('w-next', { startDate: '2026-08-01' });
  const finished = paused('w-done', { startDate: '2025-01-01', decisionDate: '2026-04-01' });
  const noLead = { projectEpd: shownAs('Person Epd'), projectLead: null };
  assert.deepStrictEqual([peopleOf([ongoing], 'steady-state'), peopleOf([upcoming], 'steady-state'),
    peopleOf([finished], 'steady-state'), peopleOf([ongoing], 'no-longer-regulated')], [noLead, noLead, noLead, noLead]);
  const decided = work('w-decided', { startDate: '2024-01-01', decisionDate: '2026-05-01' }, [lead('Person Decided')]);
  assert.deepStrictEqual(peopleOf([ongoing, decided], 'steady-state').projectLead, shownAs('Person Decided'));
});

test('a work decided 91 days ago, or with no valid decision date, gives no Lead but still gives the EPD; 90 days ago gives the Lead', () => {
  const decidedOn = (decisionDate) => work('w-1', { startDate: '2025-01-01', decisionDate }, [lead('Person Lead'), epd('Person Epd')]);
  const noLead = { projectEpd: shownAs('Person Epd'), projectLead: null };
  assert.deepStrictEqual(['2026-03-31', null, 'not-a-date'].map(date => peopleOf([decidedOn(date)])), [noLead, noLead, noLead]);
  assert.deepStrictEqual(peopleOf([decidedOn('2026-04-01')]).projectLead, shownAs('Person Lead'));
});

test('a project with no staff on its works has no EPD and no Lead', () => {
  const running = work('w-1', { startDate: '2025-01-01', workState: 'IN_PROGRESS', isActive: true });
  assert.deepStrictEqual([peopleOf([running]), peopleOf([])],
    [{ projectEpd: null, projectLead: null }, { projectEpd: null, projectLead: null }]);
});
