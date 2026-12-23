'use strict';

// Pure: Track staff rows to the team and staff of one work, by allow-list, so no other staff field is kept.

/** One `works` document per project holding every Track work's team and staff, keyed by work document id. */
const TRACK_STAFF_ID = 'track-staff';
const TRACK_STAFF_KIND = 'track-staff';
const WORK_LEAD = 'Work Lead';
const RESPONSIBLE_EPD = 'Responsible EPD';

/** The staff routes are served, and Track staff read and stored, only on dev and test. */
const isDevOrTest = (environmentName) => ['dev', 'test'].includes(environmentName);

const emailKey = (staff) => (staff.email ? String(staff.email).trim().toLowerCase() : '');

/** The Keycloak username for a Track staff row, or null when nothing identifies them. */
function usernameFor(staff, usernameByEmail = new Map()) {
  // Track stores the id either bare or already suffixed (`<guid>@idir`).
  if (staff.idir_user_id) return `${String(staff.idir_user_id).trim().toLowerCase().replace(/@idir$/, '')}@idir`;
  const email = emailKey(staff);
  return email ? usernameByEmail.get(email) || null : null;
}

const isPresent = (staff) => Boolean(staff) && typeof staff === 'object' && staff.is_active !== false;

/**
 * `{team, staff: [{name, role, username, email}]}` for a raw `/works` row and its `staff-roles` rows:
 * lead and EPD from the work row, then each active role, one entry per person and role.
 */
function trackWorkStaff(work, staffRoles = []) {
  const pairs = [[work.work_lead, WORK_LEAD], [work.responsible_epd, RESPONSIBLE_EPD],
    ...(Array.isArray(staffRoles) ? staffRoles : []).filter(row => row && row.is_active !== false)
      .map(row => [row.staff, (row.role && row.role.name) || null])];
  const seen = new Set();
  const staff = [];
  for (const [person, role] of pairs) {
    if (!isPresent(person)) continue;
    const entry = { name: person.full_name || null, role, username: usernameFor(person), email: emailKey(person) || null };
    const key = `${entry.username || entry.email || entry.name}|${role}`;
    if (seen.has(key)) continue;
    seen.add(key);
    staff.push(entry);
  }
  return { team: (work.eao_team && work.eao_team.name) || null, staff };
}

module.exports = { RESPONSIBLE_EPD, TRACK_STAFF_ID, TRACK_STAFF_KIND, WORK_LEAD, isDevOrTest, emailKey, usernameFor, trackWorkStaff };
