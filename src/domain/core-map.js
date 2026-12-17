'use strict';

// Maps CORE mines onto DEMI `mines` rows through the reviewed link table. Pure; names never link.

const { STAFF_READ } = require('./_write');

const PERMIT_STATUS = Object.freeze({ O: 'open', C: 'closed' });

const text = (value) => (typeof value === 'string' && value.trim() ? value : null);

// CORE sends decimal strings. Number(null) and Number('') are 0, a real place, so blanks become NaN.
const degrees = (value) => (text(value) ? Number(value) : NaN);

function pointOf({ latitude, longitude }) {
  const coordinates = [degrees(longitude), degrees(latitude)];
  return coordinates.every(Number.isFinite) ? { type: 'Point', coordinates } : null;
}

// CORE sends 9999-12-31 for a permit date it does not know. Null here, so no reader takes it for a real date.
const permitDate = (value) => (value === '9999-12-31' ? null : text(value));

const permitOf = (permit) => ({
  permitNo: text(permit.permit_no),
  status: PERMIT_STATUS[permit.permit_status_code] || null,
  firstIssuedAt: permitDate(permit.first_issued_date),
  authorizationEndDate: permitDate(permit.authorization_end_date),
  permittee: text(permit.permittee_name),
  bcRegistrationNumber: text(permit.bc_registration_number)
});

const mineFields = (record) => ({
  mineNo: record.mine_no,
  name: text(record.mine_name),
  location: pointOf(record),
  permits: record.permits.map(permitOf),
  // `upstream` is the system behind an aggregator such as NRPTI; CORE is itself the origin.
  source: { system: 'core', upstream: null, id: record.mine_no, updatedAt: null }
});

/**
 * One row per linked mine and DEMI project. A mine number CORE sends twice is skipped, as either record
 * may be wrong. `duplicate` counts mine numbers; `unknownEagleId` counts links of the mapped mines.
 */
function mapMines({ records, links, eagleIdToProjectId, syncedAt }) {
  const counts = { requested: links.length, returned: records.length, missing: 0, unknownEagleId: 0, duplicate: 0 };
  const missingMineNos = [];
  const rows = [];

  for (const { mineNo, links: projects } of links) {
    const found = records.filter(record => record.mine_no === mineNo);
    if (!found.length) missingMineNos.push(mineNo);
    if (found.length > 1) counts.duplicate++;
    if (found.length !== 1) continue;

    const fields = mineFields(found[0]);
    const linked = new Set();
    for (const { eagleId } of projects) {
      const projectId = eagleIdToProjectId.get(eagleId);
      if (!projectId) counts.unknownEagleId++;
      if (!projectId || linked.has(projectId)) continue;
      linked.add(projectId);
      rows.push({ id: `core-${mineNo}:${projectId}`, projectId, eagleId, ...fields, read: [...STAFF_READ], syncedAt });
    }
  }

  counts.missing = missingMineNos.length;
  return { rows, counts, missingMineNos };
}

module.exports = { mapMines };
