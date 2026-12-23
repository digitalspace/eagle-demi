'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const { mapMines } = require('../../src/domain/core-map');
const table = require('../../src/data/core-mine-projects.json');

const SYNCED_AT = '2026-12-17T10:45:00.000Z';

const permit = (fields) => ({
  permit_no: 'M-1', permit_status_code: 'O', first_issued_date: '1990-01-02', authorization_end_date: null,
  permittee_name: 'Example Mining Ltd.', bc_registration_number: null, ...fields
});
const record = (fields) => ({
  mine_no: '0000001', mine_name: 'Example Mine', mine_class: 'major', mine_tenure_type_codes: ['MIN'],
  latitude: '56.4701000', longitude: '-130.1900000', deleted_ind: false, permits: [], ...fields
});
const link = (mineNo, ...eagleIds) => ({ mineNo, name: 'Example Mine', links: eagleIds.map(eagleId => ({ eagleId })) });

const map = ({ records = [record()], links = [link('0000001', 'e1')], projects = { e1: 'p1' } } = {}) =>
  mapMines({ records, links, eagleIdToProjectId: new Map(Object.entries(projects)), syncedAt: SYNCED_AT });

test('a linked mine becomes one staff-only row with its permits', () => {
  const { rows } = map({
    records: [record({
      permits: [
        permit(),
        permit({
          permit_no: 'C-2', permit_status_code: 'C', authorization_end_date: '2030-12-31', permittee_name: null,
          bc_registration_number: 'BC0000000'
        })
      ]
    })]
  });

  assert.deepStrictEqual(rows, [{
    id: 'core-0000001:p1',
    projectId: 'p1',
    eagleId: 'e1',
    mineNo: '0000001',
    name: 'Example Mine',
    location: { type: 'Point', coordinates: [-130.19, 56.4701] },
    permits: [
      {
        permitNo: 'M-1', status: 'open', firstIssuedAt: '1990-01-02', authorizationEndDate: null,
        permittee: 'Example Mining Ltd.', bcRegistrationNumber: null
      },
      {
        permitNo: 'C-2', status: 'closed', firstIssuedAt: '1990-01-02', authorizationEndDate: '2030-12-31',
        permittee: null, bcRegistrationNumber: 'BC0000000'
      }
    ],
    source: { system: 'core', upstream: null, id: '0000001', updatedAt: null },
    read: ['staff', 'sysadmin'],
    syncedAt: SYNCED_AT
  }]);
});

test('the date CORE sends for an unknown one is stored as null, and a real date as sent', () => {
  const { rows } = map({
    records: [record({
      permits: [
        permit({ first_issued_date: '9999-12-31', authorization_end_date: '9999-12-31' }),
        permit({ first_issued_date: '2001-02-03', authorization_end_date: '2030-12-31' })
      ]
    })]
  });

  assert.deepStrictEqual(rows[0].permits.map(p => [p.firstIssuedAt, p.authorizationEndDate]),
    [[null, null], ['2001-02-03', '2030-12-31']]);
});

test('a mine without both coordinates has no location, never a point at zero', () => {
  const blanks = [{ latitude: null, longitude: null }, { longitude: null }, { latitude: '' }];
  const { rows } = map({
    records: blanks.map((fields, i) => record({ mine_no: `m${i}`, ...fields })),
    links: blanks.map((_, i) => link(`m${i}`, 'e1'))
  });

  assert.deepStrictEqual(rows.map(row => row.location), [null, null, null]);
});

test('a mine linked to two projects gives one row for each', () => {
  const { rows } = map({ links: [link('0000001', 'e1', 'e2')], projects: { e1: 'p1', e2: 'p2' } });

  assert.deepStrictEqual(rows.map(row => [row.id, row.projectId, row.eagleId]), [
    ['core-0000001:p1', 'p1', 'e1'],
    ['core-0000001:p2', 'p2', 'e2']
  ]);
});

test('two Eagle ids on one DEMI project give one row', () => {
  const { rows } = map({ links: [link('0000001', 'e1', 'e2')], projects: { e1: 'p1', e2: 'p1' } });

  assert.deepStrictEqual(rows.map(row => row.id), ['core-0000001:p1']);
});

test('a duplicate, a missing mine and an unknown Eagle id are skipped and counted', () => {
  const { rows, counts, missingMineNos } = map({
    records: [record(), record({ mine_no: 'twice' }), record({ mine_no: 'twice' })],
    links: [link('0000001', 'e1', 'unknown'), link('twice', 'e1'), link('gone', 'e1')]
  });

  assert.deepStrictEqual(rows.map(row => row.mineNo), ['0000001']);
  assert.deepStrictEqual(counts, { requested: 3, returned: 3, missing: 1, unknownEagleId: 1, duplicate: 1 });
  assert.deepStrictEqual(missingMineNos, ['gone']);
});

test('the link table holds each mine once, and only well-formed ids', () => {
  const mineNos = table.map(mine => mine.mineNo);
  const eagleIds = table.flatMap(mine => mine.links.map(({ eagleId }) => eagleId));

  assert.strictEqual(new Set(mineNos).size, mineNos.length);
  assert.deepStrictEqual(mineNos.filter(mineNo => !/^\d{7}$/.test(mineNo)), []);
  assert.deepStrictEqual(eagleIds.filter(eagleId => !/^[0-9a-f]{24}$/.test(eagleId)), []);
});
