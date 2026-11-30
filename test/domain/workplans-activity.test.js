'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { activityGroupOf } = require('../../src/domain/workplans-activity');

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

test('each ending decision is completed in any case and with surrounding spaces', () => {
  const names = ['  WITHDRAWN', 'Application Withdrawn ', 'terminated', ' Assessment TERMINATED ', 'certificate refused',
    'Certificate Expired', ' project designated NON-REVIEWABLE', 'Not Designated Reviewable  ', 'REGULATORY transfer'];
  assert.deepStrictEqual(names.map(name => activityGroupOf(decided(name), [])), Array(9).fill('completed'));
});

test('a decision stored as a bare string is read as its name', () => {
  assert.strictEqual(activityGroupOf({ eacDecision: ' Terminated ' }, []), 'completed');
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
