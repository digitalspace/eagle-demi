'use strict';

// Keycloak group paths per user type, in table order. A caller holds every type whose group they
// are in. The groups stay empty until types are assigned, so every caller is OTHER_IDIR.

const type = (id, groups = []) => Object.freeze({ id, groups: Object.freeze(groups) });

const USER_TYPES = Object.freeze([
  type('ce'),
  type('eao-exec'),
  type('partner-agency'),
  type('eao-staff')
]);

const OTHER_IDIR = 'other-idir';

module.exports = { USER_TYPES, OTHER_IDIR };
