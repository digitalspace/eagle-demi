'use strict';

/**
 * GET /centre/access-log: the centre access audit rows, newest first, limited to the apps the caller
 * administers. The KQL is built from text: every value in it is a constant, a checked pattern or base64.
 */

const config = require('../config');
const monitor = require('../azure/monitor');
const { MANAGED_APPS } = require('../centre/catalog');
const { adminApps, isDstAdmin } = require('../centre/access-model');
const keycloakAdmin = require('../centre/keycloak-admin');
const { logRefusal } = require('../middleware/centre-auth');
const { sendError, serverError } = require('../helpers/response');
const { keycloakFailed, isPlainObject } = require('./centre');
const { logger } = require('../utils/logger');

const WINDOWS = { 30: 'P30D', 90: 'P90D', 365: 'P365D' };
const PARAMS = new Set(['days', 'app', 'action', 'q', 'cursor', 'limit']);
const GRANT = 'centre.access.grant';
const REVOKE = 'centre.access.revoke';
const REJECT = 'centre.access-request.reject';
const ENABLE = 'centre.user.enable';
const DISABLE = 'centre.user.disable';
const ACTIONS = {
  approve: `Action == '${GRANT}' and isnotempty(tostring(Detail.accessRequestId))`,
  grant: `Action == '${GRANT}' and isempty(tostring(Detail.accessRequestId))`,
  reject: `Action == '${REJECT}'`,
  revoke: `Action == '${REVOKE}'`,
  account: `Action in ('${ENABLE}', '${DISABLE}')`
};
const SEARCHED = ['actorName', 'actorEmail', 'targetName', 'targetEmail', 'username'];
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,7})?Z$/;
// Lower case only: audit.js writes crypto.randomUUID(), and `!in` compares case-sensitively.
const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_CURSOR_IDS = 1000;
const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

// Outcomes that are not a success. A refused attempt reading as 'succeeded' would be worse than
// not recording it at all, so anything unrecognised stays out of this table rather than in it.
const RESULTS = { failure: 'failed', refused: 'refused' };

const UNAVAILABLE = 'The access log is not available.';
const REFUSED = 'You cannot read the access log of this application.';

const kqlList = values => values.map(value => `'${value}'`).join(', ');

/** `<time>|<id>,<id>` as `{ time, ids }`, or null when any part fails its pattern. */
function parseCursor(text) {
  const parts = text.split('|');
  if (parts.length !== 2) return null;
  const [time, list] = parts;
  if (!CURSOR_TIME.test(time) || Number.isNaN(Date.parse(time))) return null;
  const ids = list.split(',');
  if (ids.length > MAX_CURSOR_IDS || !ids.every(id => EVENT_ID.test(id))) return null;
  return { time, ids };
}

/** The checked inputs, or `{ error }` for a 400. */
function readQuery(query) {
  const keys = Object.keys(query);
  if (keys.some(key => !PARAMS.has(key))) return { error: 'Filters are days, app, action, q, cursor and limit only.' };
  // A repeated key arrives as an array.
  if (keys.some(key => typeof query[key] !== 'string')) return { error: 'Each filter takes one value.' };

  const days = query.days ?? '30';
  if (!Object.hasOwn(WINDOWS, days)) return { error: 'days must be 30, 90 or 365.' };

  const limitText = query.limit ?? '50';
  const limit = Number(limitText);
  if (!/^\d{1,3}$/.test(limitText) || limit < 1 || limit > 200) return { error: 'limit must be 1 to 200.' };

  const { app, action } = query;
  if (app !== undefined && !MANAGED_APPS.has(app)) return { error: 'Unknown application.' };
  if (action !== undefined && !Object.hasOwn(ACTIONS, action)) return { error: 'action must be approve, grant, reject, revoke or account.' };

  const q = query.q === undefined ? undefined : query.q.trim();
  if (q !== undefined && (q.length < 2 || q.length > 80 || CONTROL.test(q))) {
    return { error: 'q must be 2 to 80 characters with no control or format characters.' };
  }

  const cursor = query.cursor === undefined ? undefined : parseCursor(query.cursor);
  if (cursor === null) return { error: 'The cursor is not valid.' };

  return { timespan: WINDOWS[days], limit, app, action, q, cursor };
}

function buildKql(table, { dst, apps, input }) {
  const actions = dst ? [GRANT, REVOKE, REJECT, ENABLE, DISABLE] : [GRANT, REVOKE, REJECT];
  const lines = [];
  // base64 has no quote character, so `q` cannot close the string literal it sits in.
  if (input.q) lines.push(`let needle = base64_decode_tostring('${Buffer.from(input.q, 'utf8').toString('base64')}');`);
  lines.push(table, `| where Action in (${kqlList(actions)})`);
  const scope = input.app ? [input.app] : (dst ? null : apps);
  if (scope) lines.push(`| where tostring(Detail.appName) in (${kqlList(scope)})`);
  if (input.action) lines.push(`| where ${ACTIONS[input.action]}`);
  if (input.q) lines.push(`| where ${SEARCHED.map(field => `tostring(Detail.${field}) contains needle`).join(' or ')}`);
  if (input.cursor) {
    // Strings are compared only for set membership: `<` is defined for datetimes, not for strings.
    const t = `datetime(${input.cursor.time})`;
    lines.push(`| where TimeGenerated < ${t} or (TimeGenerated == ${t} and EventId !in (${kqlList(input.cursor.ids)}))`);
  }
  lines.push(
    '| summarize arg_max(TimeGenerated, *) by EventId',
    `| top ${input.limit + 1} by TimeGenerated desc`,
    '| project TimeGenerated, EventId, Action, Outcome, ActorId, TargetId, Detail'
  );
  return lines.join('\n');
}

/** The row's `Detail` as an object: the query API returns the dynamic column as JSON text. */
function detailOf(row) {
  if (isPlainObject(row.Detail)) return row.Detail;
  let parsed = null;
  if (typeof row.Detail === 'string') {
    try {
      parsed = JSON.parse(row.Detail);
    } catch {
      // Logged below.
    }
  }
  if (isPlainObject(parsed)) return parsed;
  logger.warn(`[demi-api] centre access log row has unreadable Detail eventId=${row.EventId}`);
  return {};
}

const text = value => (typeof value === 'string' && value ? value : null);

function actionOf(row, detail) {
  switch (row.Action) {
    case GRANT: return text(detail.accessRequestId) ? 'approve' : 'grant';
    case REVOKE: return 'revoke';
    case REJECT: return 'reject';
    case ENABLE: return 'enable';
    default: return 'disable';
  }
}

function viewOf(row) {
  const detail = detailOf(row);
  const action = actionOf(row, detail);
  const isReject = action === 'reject';
  return {
    id: row.EventId,
    at: row.TimeGenerated,
    admin: { id: text(row.ActorId), name: text(detail.actorName), email: text(detail.actorEmail) },
    action,
    user: {
      id: isReject ? text(detail.userId) : text(row.TargetId),
      name: text(detail.targetName),
      email: text(detail.targetEmail),
      username: text(detail.username)
    },
    appName: text(detail.appName),
    change: {
      removed: Array.isArray(detail.removed) ? detail.removed.filter(name => typeof name === 'string') : [],
      granted: action === 'approve' || action === 'grant' ? text(detail.groupName) : null
    },
    accessRequestId: isReject ? text(row.TargetId) : text(detail.accessRequestId),
    result: RESULTS[row.Outcome] || 'succeeded',
    reason: text(detail.reason),
    status: Number.isInteger(detail.status) ? detail.status : null
  };
}

/** The cursor after `rows`: the last time shown and every id shown at that time, the request's own included. */
function nextCursorOf(rows, cursor) {
  const time = rows[rows.length - 1].at;
  const ids = new Set(cursor && cursor.time === time ? cursor.ids : []);
  for (const row of rows) if (row.at === time) ids.add(row.id);
  return `${time}|${[...ids].join(',')}`;
}

exports.getAccessLog = async (req, res) => {
  if (!config.auditWorkspaceCustomerId && !config.analyticsWorkspaceCustomerId) return sendError(res, UNAVAILABLE, 503);
  if (!keycloakAdmin.isConfigured('read')) return sendError(res, UNAVAILABLE, 503);
  const input = readQuery(req.query || {});
  if (input.error) return sendError(res, input.error, 400);
  const sub = String(req.user.sub).toLowerCase();

  let groups;
  try {
    groups = await keycloakAdmin.userGroups(sub);
  } catch (err) {
    return keycloakFailed(res, err, '[demi-api] centre access log groups failed');
  }
  const dst = isDstAdmin(groups);
  const apps = dst ? [...MANAGED_APPS.keys()] : adminApps(groups);
  const scope = { apps, accounts: dst };
  if (!apps.length) {
    logRefusal('access-log', { sub }, 'not-admin');
    return sendError(res, REFUSED, 403);
  }
  if (input.app && !apps.includes(input.app)) {
    logRefusal('access-log', { sub }, 'other-app');
    return sendError(res, REFUSED, 403);
  }
  // Only a DST admin sees account rows; anyone else asking for them has none to see.
  if (input.action === 'account' && !dst) return res.json({ scope, rows: [], nextCursor: null });

  const { workspaceId, table } = monitor.auditSource();
  try {
    const found = await monitor.queryLogs(workspaceId, buildKql(table, { dst, apps, input }), input.timespan, { fresh: true });
    const rows = found.slice(0, input.limit).map(viewOf);
    const nextCursor = found.length > input.limit ? nextCursorOf(rows, input.cursor) : null;
    // Rows carry admin names and emails.
    return res.set('Cache-Control', 'private, no-store').json({ scope, rows, nextCursor });
  } catch (err) {
    return serverError(res, err, '[demi-api] centre access log query failed');
  }
};
