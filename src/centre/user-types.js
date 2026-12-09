'use strict';

// Presentation only: a type grants and refuses nothing. Rows are in precedence order; the groups
// stay empty until the business says how a person gets a type, so every caller is OTHER_IDIR.

const type = (id, label, groups = []) => Object.freeze({ id, label, groups: Object.freeze(groups) });

const USER_TYPES = Object.freeze([
  type('ce', 'C&E'),
  type('eao-exec', 'EAO Exec'),
  type('partner-agency', 'Partner Agency'),
  type('eao-staff', 'EAO Staff')
]);

const OTHER_IDIR = 'other-idir';

module.exports = { USER_TYPES, OTHER_IDIR };
