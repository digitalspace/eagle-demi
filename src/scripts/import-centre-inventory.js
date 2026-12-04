'use strict';

// Loads EPIC.centre's application URLs, certificates and sent SSL notices into `serviceInventory`.
// Input: one psql `\copy (select * from <table>) to '<table>.csv' csv header` file per table in --dir.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const cosmos = require('../db/cosmos-nosql');
const inventory = require('../repositories/service-inventory');
const { raced } = require('../helpers/etag-write');
const { parseCsv } = require('./parity-eagle');
const { logger } = require('../utils/logger');

const { CONTAINER, KIND, SLOT_TAKEN, parseOrigin } = inventory;
const NOTICE_KIND = 'notice';

const TABLES = {
  application_urls: ['id', 'app_name', 'environment', 'url', 'is_active', 'created_date', 'created_by'],
  ssl_certificates: ['id', 'origin', 'expires_at', 'issuer', 'subject', 'serial_number', 'fingerprint_sha256', 'check_error',
    'last_checked', 'failing_since', 'ticket_reference', 'renewal_status', 'renewal_comments', 'created_date'],
  ssl_notifications: ['id', 'certificate_id', 'notice', 'occurrence', 'recipient', 'message_id', 'sent_at']
};

const HELP = [
  'Usage: node src/scripts/import-centre-inventory.js --dir <dir> [--apply]',
  `Reads ${Object.keys(TABLES).map(table => `<dir>/${table}.csv`).join(', ')}.`,
  'Dry run unless --apply. Rows already in serviceInventory are skipped, so a rerun writes nothing new.'
];

// EPIC.centre's occurrence: the UTC expiry date, or the failure start to the second (ssl_notification_service.py).
const OCCURRENCE = {
  expired: /^\d{4}-\d{2}-\d{2}$/,
  expires_within: /^\d{4}-\d{2}-\d{2}$/,
  check_failing: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/
};
const NAIVE_UTC = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?$/;
const BOOLEAN = { t: true, true: true, f: false, false: false, '': false };

const refuse = (message) => { throw new Error(message); };
const skip = reason => Object.assign(new Error(reason), { skipReason: reason });
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const blank = value => (value === undefined || value === '' ? null : value);

/** psql writes `timestamp without time zone` as `YYYY-MM-DD hh:mm:ss[.ffffff]`; the values are UTC. */
function utc(value) {
  if (!blank(value)) return null;
  const match = NAIVE_UTC.exec(value);
  const at = match && new Date(`${match[1]}T${match[2]}${(match[3] || '').slice(0, 4)}Z`);
  if (!at || Number.isNaN(at.getTime())) throw skip('bad-timestamp');
  return at.toISOString();
}

function sourceId(row) {
  if (!/^\d+$/.test(row.id || '')) throw skip('bad-id');
  return row.id;
}

/** The notice timer stores and looks up the recipient by this hash, never the address. */
const recipientHash = recipient => sha256(String(recipient).trim().toLowerCase());

/** One row per (certificate, notice, occurrence, recipient), so a create's 409 means already sent. */
function noticeId(certificateId, notice, occurrence, recipient) {
  return `notice:${sha256([certificateId, notice, occurrence, recipientHash(recipient)].join('\n'))}`;
}

function readTable(dir, table) {
  const [header = [], ...records] = parseCsv(fs.readFileSync(path.join(dir, `${table}.csv`), 'utf8'));
  const missing = TABLES[table].filter(column => !header.includes(column));
  if (missing.length) refuse(`${table}.csv has no ${missing.join(', ')} column`);
  return records.map(cells => (cells.length === header.length
    ? Object.fromEntries(header.map((column, i) => [column, cells[i]]))
    : null));
}

/** Calls `build` per row; a row it refuses is recorded as skipped with its reason. */
function eachRow(rows, tally, build) {
  const built = [];
  for (const row of rows) {
    try {
      if (!row) throw skip('column-count');
      built.push(build(row));
    } catch (err) {
      if (!err.skipReason) throw err;
      tally.skip(err.skipReason);
    }
  }
  return built;
}

function urlFields(row) {
  const id = `url:${sourceId(row)}`;
  const url = String(row.url || '').trim();
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw skip('bad-url');
  if (!blank(row.app_name) || !blank(row.environment)) throw skip('no-app-or-environment');
  const active = String(row.is_active ?? '').toLowerCase();
  if (!Object.hasOwn(BOOLEAN, active)) throw skip('bad-is-active');
  return {
    id,
    appName: row.app_name.trim(),
    environment: row.environment.trim().toUpperCase(),
    url,
    // EPIC.centre lists only `is_active IS TRUE`, so a null reads as inactive.
    isActive: BOOLEAN[active],
    createdAt: utc(row.created_date),
    createdBy: blank(row.created_by)
  };
}

/** `duplicate` for an id met earlier in this input, `exists` for a stored one, else null. */
function repeatCheck(storedRows) {
  const stored = new Set(storedRows.map(row => row.id));
  const seen = new Set();
  return (id) => {
    if (seen.has(id)) return 'duplicate';
    seen.add(id);
    return stored.has(id) ? 'exists' : null;
  };
}

const firstCreated =(a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) ||
  Number(a.id.slice(4)) - Number(b.id.slice(4));

/**
 * Inactive rows are kept as inactive rows. Of two active rows for one app and environment the first created is kept,
 * as the inventory allows one; app names take the first spelling, as the create route does.
 */
function planUrls(rows, stored, tally) {
  const active = stored.url.filter(row => row.isActive);
  const spelling = new Map(active.map(row => [row.appName.toLowerCase(), row.appName]));
  const slots = new Set(active.map(row => `${row.appName.toLowerCase()}\n${row.environment.toUpperCase()}`));
  const repeated = repeatCheck(stored.url);
  const writes = [];
  for (const fields of eachRow(rows, tally, urlFields).sort(firstCreated)) {
    const repeat = repeated(fields.id);
    if (repeat) {
      tally.skip(repeat);
      continue;
    }
    const appName = spelling.get(fields.appName.toLowerCase()) || fields.appName;
    spelling.set(appName.toLowerCase(), appName);
    const slot = `${appName.toLowerCase()}\n${fields.environment}`;
    if (fields.isActive && slots.has(slot)) {
      tally.skip('duplicate-active');
      continue;
    }
    if (fields.isActive) slots.add(slot);
    writes.push({ ...fields, appName });
  }
  return writes;
}

/** The source id and the DEMI certificate row, keyed by origin as the inventory keys it. */
function certificateRow(row) {
  const source = sourceId(row);
  const origin = parseOrigin(row.origin);
  if (!origin) throw skip('bad-origin');
  return {
    source,
    doc: {
      ...origin,
      kind: KIND.CERT,
      expiresAt: utc(row.expires_at),
      issuer: blank(row.issuer),
      subject: blank(row.subject),
      serialNumber: blank(row.serial_number),
      fingerprintSha256: blank(row.fingerprint_sha256),
      checkError: blank(row.check_error),
      lastChecked: utc(row.last_checked),
      failingSince: utc(row.failing_since),
      ticketReference: blank(row.ticket_reference),
      renewalStatus: blank(row.renewal_status) || 'NONE',
      renewalComments: blank(row.renewal_comments),
      createdAt: utc(row.created_date)
    }
  };
}

/** A certificate is written only when an imported or stored URL is on its origin; DEMI keys it by origin, not source id. */
function planCertificates(rows, urls, stored, tally) {
  const used = new Set([...urls, ...stored.url].map(row => parseOrigin(row.url)?.id).filter(Boolean));
  const repeated = repeatCheck(stored.cert);
  const bySource = new Map();
  const writes = [];
  for (const { source, doc } of eachRow(rows, tally, certificateRow)) {
    bySource.set(source, doc.id);
    const reason = repeated(doc.id) || (used.has(doc.id) ? null : 'no-url');
    if (reason) tally.skip(reason);
    else writes.push(doc);
  }
  return { writes, bySource };
}

function noticeRow(row, certificates) {
  sourceId(row);
  const certificateId = certificates.get(String(row.certificate_id));
  if (!certificateId) throw skip('no-certificate');
  const notice = String(row.notice || '');
  const occurrence = String(row.occurrence || '');
  const pattern = OCCURRENCE[notice.replace(/^(expires_within)_\d+$/, '$1')];
  if (!pattern) throw skip('unknown-notice');
  if (!pattern.test(occurrence)) throw skip('bad-occurrence');
  if (!blank(row.recipient)) throw skip('no-recipient');
  return {
    id: noticeId(certificateId, notice, occurrence, row.recipient),
    kind: NOTICE_KIND,
    certificateId,
    notice,
    occurrence,
    recipientHash: recipientHash(row.recipient),
    messageId: blank(row.message_id),
    sentAt: utc(row.sent_at)
  };
}

/** A notice on a `no-url` certificate is still written: it stops a resend once a URL on that origin is added. */
function planNotices(rows, certificates, stored, tally) {
  const repeated = repeatCheck(stored.notice);
  const writes = [];
  for (const doc of eachRow(rows, tally, row => noticeRow(row, certificates))) {
    const repeat = repeated(doc.id);
    if (repeat) tally.skip(repeat);
    else writes.push(doc);
  }
  return writes;
}

function newTally(table, source) {
  const reasons = new Map();
  return {
    table,
    source,
    written: 0,
    reasons,
    skip: reason => reasons.set(reason, (reasons.get(reason) || 0) + 1),
    lines() {
      const skipped = [...reasons.values()].reduce((a, b) => a + b, 0);
      return [`${table} source=${source} written=${this.written} skipped=${skipped}`,
        ...[...reasons].map(([reason, count]) => `${table} skipped reason=${reason} count=${count}`)];
    }
  };
}

/** Writes each row in order; a row another writer stored or claimed in between counts as skipped. */
async function writeAll(rows, tally, write) {
  for (const row of rows) {
    try {
      await write(row);
      tally.written += 1;
    } catch (err) {
      if (err.code === SLOT_TAKEN) tally.skip('duplicate-active');
      else if (raced(err)) tally.skip('exists');
      else throw err;
    }
  }
}

/** The repository calls the import makes; tests swap in a fake Cosmos underneath. */
const liveStore = {
  // ponytail: whole partition per kind; page it once the inventory passes a few thousand rows.
  async rows(kind) {
    const { items } = await cosmos.query(CONTAINER, { query: 'SELECT * FROM c', parameters: [] }, { partitionKey: kind });
    return items;
  },
  async create(doc) {
    if (!await cosmos.create(CONTAINER, doc)) refuse(`${CONTAINER} container not configured`);
  },
  createUrl: fields => inventory.createUrl(fields)
};

/** Resolves the exit code. @param {object} [deps] test seam {write, store} */
async function run(argv, { write = line => process.stdout.write(`${line}\n`), store = liveStore } = {}) {
  let o;
  try {
    o = parseArgs({ args: argv, options: { dir: { type: 'string' }, apply: { type: 'boolean' }, help: { type: 'boolean' } } }).values;
  } catch {
    refuse('options are --dir <dir>, --apply, --help');
  }
  if (o.help) {
    HELP.forEach(write);
    return 0;
  }
  if (!o.dir) refuse('missing --dir');
  const rows = Object.fromEntries(Object.keys(TABLES).map(table => [table, readTable(o.dir, table)]));
  const tallies = Object.fromEntries(Object.keys(TABLES).map(table => [table, newTally(table, rows[table].length)]));
  const stored = {
    url: await store.rows(KIND.URL), cert: await store.rows(KIND.CERT), notice: await store.rows(NOTICE_KIND)
  };
  const urls = planUrls(rows.application_urls, stored, tallies.application_urls);
  const certs = planCertificates(rows.ssl_certificates, urls, stored, tallies.ssl_certificates);
  const notices = planNotices(rows.ssl_notifications, certs.bySource, stored, tallies.ssl_notifications);
  write(`mode=${o.apply ? 'apply' : 'dry-run'}`);
  if (o.apply) {
    // Certificates first, so each URL's findOrCreateCertificate finds the imported row instead of adding a blank one.
    await writeAll(certs.writes, tallies.ssl_certificates, doc => store.create(doc));
    await writeAll(urls, tallies.application_urls, fields => store.createUrl(fields));
    await writeAll(notices, tallies.ssl_notifications, doc => store.create(doc));
  } else {
    tallies.ssl_certificates.written = certs.writes.length;
    tallies.application_urls.written = urls.length;
    tallies.ssl_notifications.written = notices.length;
  }
  Object.values(tallies).forEach(tally => tally.lines().forEach(write));
  return 0;
}

module.exports = { run, noticeId, recipientHash, NOTICE_KIND, TABLES };

if (require.main === module) {
  run(process.argv.slice(2)).then(code => { process.exitCode = code; }, (err) => {
    logger.error('[import-centre-inventory] failed', { error: err.message, stack: err.stack });
    process.exitCode = 1;
  });
}
