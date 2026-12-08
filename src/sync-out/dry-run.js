'use strict';

// Dry run of sync-out: calls a consumer's real `send` in a process where only named reads can leave. eagle-api's
// GETs go out; its writes are recorded and answered here from the live record, as its controllers would answer.

const { AsyncLocalStorage } = require('node:async_hooks');
const http = require('node:http');
const https = require('node:https');
const settings = require('../config').syncOut;
const { refId } = require('../seed/transform');
const { logger } = require('../utils/logger');
const { COMMENT, COMMENT_PERIOD, DOCUMENT, NOTIFICATION, ORGANIZATION, PROJECT, UPDATE } = require('./kinds');
const { consumersOf } = require('./index');
const eagle = require('./eagle');

const TAG = '[sync-out dry run]';
const NATIVE_SWITCH = 'SYNC_OUT_EAGLE_NATIVE_ENABLED';
/** Azure's VM identity service, where the devbox gets the token for its Cosmos reads. */
const VM_IDENTITY_HOST = '169.254.169.254';
const COSMOS_QUERY_HEADERS = ['x-ms-documentdb-isquery', 'x-ms-cosmos-is-query-plan-request'];

/** eagle-api's `MAX_FEATURE_DOCS`. */
const MAX_FEATURED = 5;
const readFor = published => [...(published ? ['public'] : []), 'staff', 'sysadmin'];

/**
 * eagle-api's routes by first path segment. `createAt` is the POST path after it; `publicBy` is the level a POST or
 * PUT sets, absent where only publish and unpublish move it (`levelRoutes`); `createdPublic` the level of a new record.
 */
const ROUTES = Object.freeze({
  comment: { kind: COMMENT, schema: 'Comment', publicBy: body => body.eaoStatus === 'Published' },
  commentperiod: { kind: COMMENT_PERIOD, schema: 'CommentPeriod', publicBy: body => Boolean(body.isPublished), deletes: true },
  document: { kind: DOCUMENT, schema: 'Document', createAt: 'stored', levelRoutes: true },
  organization: { kind: ORGANIZATION, schema: 'Organization', createdPublic: true, levelRoutes: true },
  project: { kind: PROJECT, schema: 'Project', levelRoutes: true },
  projectNotification: {
    kind: NOTIFICATION, schema: 'ProjectNotification', publicBy: (_body, query) => query.get('publish') === 'true'
  },
  recentActivity: { kind: UPDATE, schema: 'RecentActivity', publicBy: body => body.status === 'published' }
});
const routeOf = name => (Object.hasOwn(ROUTES, name) ? ROUTES[name] : null);

/** `{ state, live }` of the row whose send is running here; `live` reads past the row's own recorded changes. */
const context = new AsyncLocalStorage();
/** Set while an allowed request is handed to the caller's `fetch`, which may itself call the replaced global one. */
const forwarding = new AsyncLocalStorage();

const keyOf = (schema, id) => `${schema} ${id}`;
const itemPath = (schema, id) => `/search?dataset=Item&_schemaName=${schema}&_id=${encodeURIComponent(id)}`;

function refuse(what) {
  const ctx = context.getStore();
  if (ctx) ctx.state.refused.push(what);
  throw new Error(`${TAG} refused ${what}`);
}

/** The list a live GET answers, read past the row's recorded changes; throws, leaving the row unchecked, without one. */
async function liveList(state, path) {
  const res = await context.run({ state, live: true }, () => eagle.call(settings.eagle, 'GET', path, null, {}));
  if (res.ok && Array.isArray(res.body)) return res.body;
  if (res.ok) state.badReads.set(`GET ${path}`, 'no record list');
  throw new Error(`${TAG} GET ${path}: HTTP ${res.status}, no record list`);
}

/** The record as this row's calls left it, else Eagle's own; null when the sync-out client finds none. */
async function lookup(state, schema, id) {
  const key = keyOf(schema, id);
  if (!state.records.has(key)) {
    const record = (await liveList(state, itemPath(schema, id))).find(item => String(item?._id) === String(id)) || null;
    // Another call of the same row may have read, and changed, the record meanwhile.
    if (!state.records.has(key)) {
      state.records.set(key, record);
      if (schema === state.schema && !state.live) state.live = { eagleId: String(id), record: structuredClone(record) };
    }
  }
  return state.records.get(key);
}

const refusal = (status, message, extra) => ({ status, body: { message, ...extra } });

/** eagle-api's `STORED_SOURCE_PARENTS`: the parent schemas each sent documentSource fits. */
const SOURCE_PARENTS = Object.freeze({
  PROJECT: ['Project'], 'PROJECT-NOTIFICATION': ['ProjectNotification'],
  COMMENT: ['Project', 'ProjectNotification'], UPDATE: ['Project', 'ProjectNotification']
});

/** eagle-api's 400 text for a document's sent `source` under `parent`, else null. */
function sourceRefusal(source, parent) {
  if (source === '') return parent === 'Project' ? null : 'documentSource is required under a project notification';
  return SOURCE_PARENTS[source].includes(parent) ? null : `documentSource ${source} does not fit a ${parent} parent`;
}

/** What eagle-api reads of a new record's parent: `refused` with its 400, else the `fields` it stores from it. */
async function parentOf(state, { kind }, body) {
  if (kind === COMMENT && !await lookup(state, 'CommentPeriod', body.period)) {
    return { refused: refusal(400, `comment period ${body.period} does not exist`) };
  }
  if (kind !== DOCUMENT) return {};
  // An eagle-api without notification parents ignores a sent source.
  const source = state.notificationDocuments ? body.documentSource ?? '' : '';
  if (source !== '' && !Object.hasOwn(SOURCE_PARENTS, source)) {
    return { refused: refusal(400, `documentSource must be one of ${Object.keys(SOURCE_PARENTS).join(', ')}`) };
  }
  const parent = await lookup(state, 'Project', body.project) ? 'Project' : 'ProjectNotification';
  if (parent !== 'Project' && !await lookup(state, parent, body.project)) return { refused: refusal(400, `project ${body.project} does not exist`) };
  if (!state.notificationDocuments && parent !== 'Project') return { refused: refusal(400, 'this eagle-api accepts only a project parent') };
  const refused = sourceRefusal(source, parent);
  return refused ? { refused: refusal(400, refused) } : { fields: { documentSource: source, isFeatured: false } };
}

async function createRecord(state, route, query, body) {
  const { refused, fields } = await parentOf(state, route, body);
  if (refused) return refused;
  const id = String(body._id || eagle.mintEagleId());
  if (await lookup(state, route.schema, id)) return refusal(409, `${route.schema} ${id} already exists`);
  const published = route.publicBy ? route.publicBy(body, query) : Boolean(route.createdPublic);
  const record = { ...body, ...fields, _id: id, read: readFor(published) };
  state.records.set(keyOf(route.schema, id), record);
  state.written = { eagleId: id, created: true };
  return { status: 200, body: record };
}

/** eagle-api's answer when it will not feature `doc`, null when it will. */
async function featureRefusal(state, doc) {
  const projectId = refId(doc.project);
  if (!projectId || !await lookup(state, 'Project', projectId)) {
    return refusal(404, 'eagle-api features only a document under a project');
  }
  const siblings = await liveList(state, `/document?project=${encodeURIComponent(projectId)}&fields=isFeatured`);
  if (siblings.filter(sibling => sibling.isFeatured === true).length < MAX_FEATURED) return null;
  return refusal(403, 'Feature document limit reached', { limit: MAX_FEATURED });
}

/** What each action under `/<route>/<id>/` changes on the record; a bare PUT moves only the level its body sets. */
const ACTIONS = Object.freeze({
  publish: { on: route => route.levelRoutes, change: () => ({ read: readFor(true) }) },
  unpublish: { on: route => route.levelRoutes, change: () => ({ read: readFor(false) }) },
  feature: { on: route => route.kind === DOCUMENT, change: () => ({ isFeatured: true }), refusedBy: featureRefusal },
  unfeature: { on: route => route.kind === DOCUMENT, change: () => ({ isFeatured: false }) }
});
const BARE_PUT = {
  change: (route, query, body) => (route.publicBy ? { read: readFor(route.publicBy(body, query)) } : {})
};
const REMOVE = { change: () => null };

async function changeRecord(state, route, id, { change, refusedBy }, query, body) {
  const record = await lookup(state, route.schema, id);
  if (!record) return refusal(404, `Eagle has no ${route.schema} ${id}`);
  const refused = refusedBy && await refusedBy(state, record);
  if (refused) return refused;
  const changes = change(route, query, body);
  const changed = changes && { ...state.records.get(keyOf(route.schema, id)), ...changes };
  state.records.set(keyOf(route.schema, id), changed);
  state.written = { created: false, ...state.written, eagleId: id };
  return { status: 200, body: changed };
}

/** The change a PUT or DELETE makes, for the ones eagle-api has and this file models; undefined for any other. */
function changeOf(route, method, action, body) {
  if (method === 'DELETE') return route.deletes && action === undefined ? REMOVE : undefined;
  if (method !== 'PUT') return undefined;
  if (action === undefined) return body ? BARE_PUT : undefined;
  return Object.hasOwn(ACTIONS, action) && ACTIONS[action].on(route) ? ACTIONS[action] : undefined;
}

const urlOf = path => new URL(path, 'http://eagle.invalid');
const segmentsOf = url => url.pathname.slice(1).split('/').map(decodeURIComponent);

/** Record one write and answer it here; nothing leaves the process on any path through this function. */
async function answerWrite(state, method, path, text) {
  const entry = { method, path, body: text || null, status: null };
  state.calls.push(entry);
  if (text) entry.body = JSON.parse(text);
  const { body } = entry;
  const url = urlOf(path);
  const [name, id, action, ...rest] = segmentsOf(url);
  const route = rest.length ? null : routeOf(name);
  const creates = route && method === 'POST' && id === route.createAt && action === undefined && body;
  const change = route && id && changeOf(route, method, action, body);
  if (!creates && !change) return refuse(`${method} ${path}: the dry run does not know eagle-api's answer`);
  const answered = creates
    ? await createRecord(state, route, url.searchParams, body)
    : await changeRecord(state, route, id, change, url.searchParams, body);
  entry.status = answered.status;
  if (answered.status >= 400) entry.message = answered.body.message;
  return Response.json(answered.body, { status: answered.status });
}

/**
 * A GET this row's own writes may have changed, answered here; null when Eagle's live answer still holds. A list read
 * after a write is refused: an ENGAGE period that moved project is the one sender that asks for it.
 */
function readOwnWrites(state, path) {
  const url = urlOf(path);
  const query = url.searchParams;
  const [name, id, ...rest] = segmentsOf(url);
  const isItem = name === 'search' && query.get('dataset') === 'Item';
  const schema = isItem ? query.get('_schemaName') : routeOf(name)?.schema;
  const recordId = isItem ? query.get('_id') : id;
  if (schema && recordId && !rest.length) {
    const key = keyOf(schema, recordId);
    return state.records.has(key) ? Response.json([state.records.get(key)].filter(Boolean)) : null;
  }
  return state.written ? refuse(`GET ${path}: the dry run cannot apply this row's writes to it`) : null;
}

/** The replaced `fetch`: a GET under the Eagle base and the Keycloak token request go out, nothing else does. */
function guardedFetch({ apiBase, issuer, get, original }) {
  const base = new URL(apiBase);
  const root = base.pathname.replace(/\/+$/, '');
  const tokenUrl = new URL(`${issuer}/protocol/openid-connect/token`).href;

  /** Send what was checked, built from the checked request, and note on the row a read that failed. */
  const forward = async (label, request, init) => {
    const badReads = context.getStore()?.state.badReads;
    const options = { method: request.method, redirect: 'error', signal: request.signal, ...init };
    if (forwarding.getStore()) return original(request.url, options);
    try {
      const res = await forwarding.run(true, () => get(request.url, options));
      // Cleared by a later answer, so a 401 that a new token cures is no failure.
      if (res.ok) badReads?.delete(label);
      else badReads?.set(label, `HTTP ${res.status}`);
      return res;
    } catch (err) {
      badReads?.set(label, err.name === 'TimeoutError' ? 'timed out' : 'no answer');
      throw err;
    }
  };

  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (request.method === 'POST' && url.href === tokenUrl) {
      return forward('Keycloak token', request, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: await request.text()
      });
    }
    if (url.origin !== base.origin || !url.pathname.startsWith(`${root}/`)) return refuse(`${request.method} ${url.origin}${url.pathname}`);
    const path = `${url.pathname.slice(root.length)}${url.search}`;
    const ctx = context.getStore();
    if (request.method !== 'GET') {
      if (!ctx || ctx.live) return refuse(`${request.method} ${path} outside a row`);
      return answerWrite(ctx.state, request.method, path, await request.text());
    }
    const local = ctx && !ctx.live ? readOwnWrites(ctx.state, path) : null;
    return local || forward(`GET ${path}`, request, { headers: { Authorization: request.headers.get('authorization') || '' } });
  };
}

/** Track every request of a row, so one its sender left running ends before the real `fetch` is back. */
const tracked = guarded => (...args) => {
  const sent = guarded(...args);
  const pending = context.getStore()?.state.pending;
  if (pending) {
    pending.add(sent);
    sent.catch(() => {}).finally(() => pending.delete(sent));
  }
  return sent;
};

/** Cosmos' account host, or one of its regional hosts (`<account>-<region>.documents.azure.com`). */
function isCosmosHost(host) {
  if (!process.env.COSMOS_ENDPOINT) return false;
  const { hostname } = new URL(process.env.COSMOS_ENDPOINT);
  const [account, ...zone] = hostname.split('.');
  const [label, ...rest] = String(host).split('.');
  return host === hostname || (label.startsWith(`${account}-`) && rest.join('.') === zone.join('.'));
}

/** The Azure and storage SDKs do not use `fetch`: of their requests only a Cosmos read and an identity token go out. */
function isAllowedSdkRead(req, host) {
  if (host === VM_IDENTITY_HOST) return req.method === 'GET';
  if (!isCosmosHost(host)) return false;
  return req.method === 'GET' ||
    (req.method === 'POST' && COSMOS_QUERY_HEADERS.some(name => String(req.getHeader(name)).toLowerCase() === 'true'));
}

function replace(undo, target, name, value) {
  const before = Object.getOwnPropertyDescriptor(target, name);
  undo.push(() => (before ? Object.defineProperty(target, name, before) : delete target[name]));
  Object.defineProperty(target, name, { value, writable: true, enumerable: true, configurable: true });
}

function install(undo, { apiBase, issuer }, get) {
  const original = globalThis.fetch;
  replace(undo, globalThis, 'fetch', tracked(guardedFetch({ apiBase, issuer, get: get || original, original })));

  // The agent, not `http.request`: the minio client copies `request` when it loads, so replacing it there misses NRS.
  const { addRequest } = http.Agent.prototype;
  function guardedAdd(req, options, ...rest) {
    if (!isAllowedSdkRead(req, options?.host)) refuse(`${req.method} ${options?.host}`);
    return addRequest.call(this, req, options, ...rest);
  }
  replace(undo, http.Agent.prototype, 'addRequest', guardedAdd);
  if (https.Agent.prototype.addRequest !== guardedAdd) throw new Error(`${TAG} cannot guard https on this Node version`);

  replace(undo, process.env, NATIVE_SWITCH, 'true');
  for (const level of [...Object.keys(logger.levels), 'log']) {
    const write = logger[level];
    replace(undo, logger, level, (...args) => {
      const ctx = context.getStore();
      if (!ctx) return write.apply(logger, args);
      if (level === 'warn' || level === 'error') ctx.state.warning = String(args[0]).replace(/^\[sync-out eagle\] /, '');
      return logger;
    });
  }
}

/** Wait out requests a sender started and did not await, each of which may start another. */
async function settle(pending) {
  do {
    await Promise.allSettled(pending);
    await new Promise(resolve => setImmediate(resolve));
  } while (pending.size);
}

const isPrivate = (kind, row) => kind === COMMENT || row.documentSource === 'COMMENT';

/** A sender refuses a row with a plain Error; anything else is a failed Cosmos read or a fault, not its answer. */
const isSenderRefusal = err => err.constructor === Error && (err.code === undefined || err.code === 'NO_EAGLE_DOCUMENT');

const PARENT_WAIT = /^parent ((?:notification|project) \S+) of document \S+ not yet in Eagle$/;

/** `{ status, reason, waiting }` of a send that threw. */
function failed(state, err, kind, row) {
  const hidden = isPrivate(kind, row);
  if (!isSenderRefusal(err)) {
    const what = [err.name, err.code].filter(part => part !== undefined).join(' ');
    return { status: 'unchecked', reason: hidden ? what : `${what}: ${err.message}`, waiting: [] };
  }
  const [, parent] = PARENT_WAIT.exec(err.message) || [];
  if (parent) return { status: 'failed', reason: `waits for ${parent}`, waiting: [`${parent} is not in Eagle yet`] };
  const last = state.calls.at(-1);
  const answered = last?.message && err.message.startsWith(`eagle-api ${last.method} ${last.path}: HTTP ${last.status}`);
  const reason = answered ? last.message : err.message;
  // A comment attachment's key can hold the commenter's name.
  return { status: 'failed', reason: hidden && row.s3Key ? reason.replaceAll(row.s3Key, '[file]') : reason, waiting: [] };
}

async function outcomeOf(state, kind, row, consumer) {
  let stored = structuredClone(row);
  /** The engine's guarded write of this row, over a copy in memory. */
  const update = async (mutate) => {
    const item = mutate(structuredClone(stored));
    if (item) stored = structuredClone(item);
    return { status: item ? 'saved' : 'unchanged', row: structuredClone(stored) };
  };
  const copyToNrs = async (key) => { state.nrsKeys.push(key); };
  if (!consumer.wants(row)) return { status: 'skipped', reason: 'sync-out does not queue this row', waiting: [] };
  const result = await consumer.send(structuredClone(row), { update, copyToNrs });
  const status = result?.status || 'sent';
  return { status, reason: status === 'skipped' ? state.warning : null, waiting: result?.waiting || [] };
}

async function sendRow(kind, row, consumer, notificationDocuments) {
  const route = Object.values(ROUTES).find(r => r.kind === kind);
  const state = {
    schema: route?.schema, notificationDocuments, records: new Map(), calls: [], refused: [], badReads: new Map(),
    pending: new Set(), nrsKeys: [], live: null, written: null, warning: null
  };
  const outcome = await context.run({ state, live: false }, async () => {
    try {
      if (kind === COMMENT_PERIOD && !settings.eagle.milestone) {
        return { status: 'unchecked', reason: 'EAGLE_ENGAGE_MILESTONE is not set', waiting: [] };
      }
      return await outcomeOf(state, kind, row, consumer);
    } catch (err) {
      return failed(state, err, kind, row);
    } finally {
      await settle(state.pending);
    }
  });
  // Checked after the sender, which may have caught the error and gone on.
  const unchecked = [
    ...state.refused.map(what => `refused ${what}`), ...[...state.badReads].map(([request, why]) => `${request}: ${why}`)
  ];
  if (!unchecked.length && state.calls.some(call => call.status === null)) unchecked.push('a write got no answer');
  return structuredClone({
    kind, id: String(row.id), eagleId: state.written?.eagleId || (row.eagleId ? String(row.eagleId) : null),
    ...outcome, ...(unchecked.length ? { status: 'unchecked', reason: unchecked.join('; ') } : {}),
    created: Boolean(state.written?.created), calls: state.calls, nrsKeys: state.nrsKeys,
    live: state.live, after: state.records.get(keyOf(state.schema, state.written?.eagleId)) ?? null
  });
}

let running = false;

/**
 * Run `work({ send })` with every write blocked, and put `fetch`, the native switch and the logs back whatever it does.
 * `send(kind, row)` resolves to what the worker would do: `sent`, `held`, `skipped`, `conflict`, `failed`, or `unchecked`.
 */
async function withDryRun({ fetch: get, notificationDocuments = false }, work) {
  if (running) throw new Error(`${TAG} another dry run is under way`);
  const s = eagle.requireSettings({ milestone: false });
  running = true;
  const undo = [];
  const sends = new Set();
  let open = true;
  const send = async (kind, row, consumer = consumersOf(kind)[0]) => {
    // Past the end the real `fetch` is back, and a sender would write.
    if (!open) throw new Error(`${TAG} the dry run is over, nothing sent`);
    const sent = sendRow(kind, row, consumer, notificationDocuments);
    sends.add(sent);
    return sent.finally(() => sends.delete(sent));
  };
  try {
    install(undo, s, get);
    return await work({ send });
  } finally {
    open = false;
    await Promise.allSettled(sends);
    undo.reverse().forEach(restore => restore());
    running = false;
  }
}

module.exports = { withDryRun };
