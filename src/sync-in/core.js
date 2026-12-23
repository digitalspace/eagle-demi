'use strict';

// CORE mines and permits, read through the Mineshare API of Mines Digital Services (MDS), which runs CORE.
// Only the mines in the reviewed link table. `./index.js` runs it.

const { secretFromEnv } = require('../config');
const links = require('../data/core-mine-projects.json');
const { mapMines } = require('../domain/core-map');
const mines = require('../repositories/mines');
const projectLinks = require('../repositories/project-links');
const { fetchJson } = require('../services/fetch-json');
const { clientCredentialsToken } = require('../services/keycloak-client-token');
const { logger } = require('../utils/logger');

const NAME = 'core';
const TAG = '[sync-in]';

// Constants, not settings, so no setting can point prod at the CORE test system.
const ISSUER = 'https://test.loginproxy.gov.bc.ca/auth/realms/standard';
const CLIENT_ID = 'mds-eao-6835';
const MINES_URL = 'https://mds-test.apps.silver.devops.gov.bc.ca/api/mineshare/mines';

const TOKEN_TIMEOUT_MS = 10000;
const PAGE_SIZE = 100;
const USER_AGENT = 'eagle-demi-sync/1.0';

const fail = (why) => { throw new Error(`${TAG} ${NAME}: ${why}`); };

function minesUrl() {
  const params = new URLSearchParams(links.map(({ mineNo }) => ['mine_no', mineNo]));
  params.set('per_page', String(PAGE_SIZE));
  return `${MINES_URL}?${params}`;
}

async function fetchMines() {
  const clientSecret = secretFromEnv('CORE_CLIENT_SECRET').trim();
  if (!clientSecret) fail('CORE_CLIENT_SECRET is not set');

  const request = async () => {
    const { accessToken } = await clientCredentialsToken({
      issuer: ISSUER, clientId: CLIENT_ID, clientSecret, timeoutMs: TOKEN_TIMEOUT_MS
    });
    const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json', 'User-Agent': USER_AGENT };
    return fetchJson(minesUrl(), headers, { retryClientErrors: false, tag: TAG });
  };

  try {
    return await request();
  } catch (err) {
    if (err.status !== 401) throw err;
    logger.warn(`${TAG} ${NAME}: 401 from the Mineshare API, trying once more with a new token`);
    return request();
  }
}

/** The records of a complete answer. Messages carry counts only, never anything CORE sent. */
function checkedRecords(body) {
  const records = body?.records;
  if (!Array.isArray(records)) fail('the answer has no records list');
  if (records.length !== body.total) fail(`the answer holds ${records.length} records, not the total it states`);
  const malformed = records.filter(record => typeof record?.mine_no !== 'string' || !Array.isArray(record.permits));
  if (malformed.length) fail(`${malformed.length} records have no mine_no or no permits list`);
  const requested = new Set(links.map(({ mineNo }) => mineNo));
  const unrequested = records.filter(record => !requested.has(record.mine_no));
  if (unrequested.length) fail(`${unrequested.length} records are for mines that were not asked for`);
  return records;
}

async function collect({ syncedAt }) {
  const records = checkedRecords(await fetchMines());
  const eagleIdToProjectId = await projectLinks.eagleIdMap();
  const { rows, counts, missingMineNos } = mapMines({ records, links, eagleIdToProjectId, syncedAt });
  if (missingMineNos.length) logger.warn(`${TAG} ${NAME}: CORE returned no mine for ${missingMineNos.join(', ')}`);
  return { rows, counts };
}

/** How many rows were stored; `upsert` answers null when no database is configured. */
async function write(rows) {
  let stored = 0;
  for (const row of rows) if (await mines.upsert(row)) stored++;
  return stored;
}

module.exports = { name: NAME, collect, write };
