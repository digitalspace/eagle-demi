'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { trackWorkStaff } = require('../../src/domain/track-work-staff');

const GUID = '00000000-0000-0000-0000-000000000000';
const staffOne = (over = {}) => ({
  id: 1, first_name: 'One', last_name: 'Staff', full_name: 'Staff One', email: 'Staff.One@example.invalid',
  phone: '000-000-0000', idir_user_id: `${GUID}@IDIR`, is_active: true, position: { id: 1, name: 'Officer' }, ...over
});
const roleRow = (role, staff = staffOne(), over = {}) => ({ id: 1, is_active: true, role: { id: 1, name: role }, staff, ...over });

test('a work maps to its team and one entry per active person and role, allow-listed', () => {
  const work = {
    id: 11, eao_team: { id: 1, name: 'Team One' }, work_lead: staffOne(),
    responsible_epd: staffOne({ idir_user_id: null })
  };
  const staffRoles = [
    roleRow('Officer / Analyst'),
    roleRow('Work Lead'),
    roleRow('Former Role', staffOne(), { is_active: false }),
    roleRow('Departed', staffOne({ is_active: false }))
  ];

  assert.deepStrictEqual(trackWorkStaff(work, staffRoles), {
    team: 'Team One',
    staff: [
      { name: 'Staff One', role: 'Work Lead', username: `${GUID}@idir`, email: 'staff.one@example.invalid' },
      { name: 'Staff One', role: 'Responsible EPD', username: null, email: 'staff.one@example.invalid' },
      { name: 'Staff One', role: 'Officer / Analyst', username: `${GUID}@idir`, email: 'staff.one@example.invalid' }
    ]
  });
});

test('a work with no team, lead or staff read gives a null team and no staff', () => {
  assert.deepStrictEqual(trackWorkStaff({ id: 11, eao_team: null, work_lead: null }, null), { team: null, staff: [] });
});
