'use strict';

const { systemAccess } = require('../helpers/access-sql');

/**
 * Which notification a child files under, by the push's rule (`helpers/parent-admit.js`): Eagle names one created
 * in DEMI by the Eagle id sync-out gave it, but its children file under the DEMI id.
 * @returns {Promise<{ids: Set<string>, sent: Map<string, string>, parentFor: function}>} `sent` maps Eagle id to DEMI id
 */
async function notificationParents(eagleIds, repos, cosmosReady) {
  const rows = cosmosReady ? await repos.notifications.listEvery(systemAccess()) : [];
  const stored = new Set(rows.map(row => String(row.id)));
  // A row stored under the Eagle id itself wins, as on a push.
  const sent = new Map(rows
    .filter(row => row.sourceSystem === 'demi' && row.eagleId && !stored.has(String(row.eagleId)))
    .map(row => [String(row.eagleId), String(row.id)]));
  const ids = new Set([...eagleIds.filter(id => !sent.has(id)), ...sent.values()]);
  return {
    ids,
    sent,
    parentFor: (eagleId, project) => {
      if (!sent.has(eagleId)) return ids.has(eagleId) ? { id: eagleId } : null;
      // A push looks for a DEMI-created notification only when no project holds the Eagle id.
      return project ? null : { id: sent.get(eagleId) };
    }
  };
}

module.exports = { notificationParents };
