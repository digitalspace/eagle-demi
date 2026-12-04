'use strict';

process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert');

const config = require('../../src/config');
const { logger } = require('../../src/utils/logger');
const { sendMail } = require('../../src/centre/mail');
const { render, TEMPLATE_IDS } = require('../../src/centre/mail-templates');
const { useEnv } = require('../helpers/sync-out-eagle');

const NOTIFY = 'https://notify.example';
const TOKEN = 'bearer-from-the-read-client';
const DENIED = { userName: 'Pat Lee', applicationName: 'EPIC.track' };

/** Mail on, read client and notify configured; returns the log lines and the calls to eagle-notify. */
function mailOn(t, { notifyStatus = 202 } = {}) {
  useEnv(t, { DEMI_CENTRE_MAIL: 'true', DEMI_CENTRE_KC_READ_CLIENT_ID: 'demi-centre-read', DEMI_CENTRE_KC_READ_CLIENT_SECRET: 's' });
  const realBase = config.notifyApiBase;
  config.notifyApiBase = NOTIFY;
  t.after(() => { config.notifyApiBase = realBase; });
  const info = [];
  const warn = [];
  t.mock.method(logger, 'info', (message) => { info.push(message); });
  t.mock.method(logger, 'warn', (message) => { warn.push(message); });
  const sent = [];
  const fetch = async (url, init) => {
    if (url.endsWith('/protocol/openid-connect/token')) return Response.json({ access_token: TOKEN, expires_in: 300 });
    sent.push({ url, headers: init.headers, body: init.body });
    return new Response(null, { status: notifyStatus });
  };
  return { info, warn, sent, fetch };
}

test('a send posts one recipient to /api/messages as html under its template id', async (t) => {
  const { info, sent, fetch } = mailOn(t);

  const result = await sendMail('centre-access-denied', 'pat@example.ca', DENIED, { fetch });

  assert.strictEqual(result, 'sent');
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].url, `${NOTIFY}/api/messages`);
  const payload = JSON.parse(sent[0].body);
  assert.deepStrictEqual(payload.to, ['pat@example.ca']);
  assert.strictEqual(payload.bodyType, 'html');
  assert.strictEqual(payload.template_id, 'centre-access-denied');
  assert.deepStrictEqual(payload.args, {});
  assert.strictEqual(payload.subject, 'Your EPIC Access Request for EPIC.track Has Been Denied');
  assert.deepStrictEqual(info, ['[demi-api] centre mail sent template=centre-access-denied status=202']);
});

test('the read client token goes in the Authorization header and nowhere in the body', async (t) => {
  const { sent, fetch } = mailOn(t);

  await sendMail('centre-access-denied', 'pat@example.ca', DENIED, { fetch });

  assert.strictEqual(sent[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.ok(!sent[0].body.includes(TOKEN), 'the body must not carry the token');
});

test('with DEMI_CENTRE_MAIL unset nothing is sent and the off line is logged', async (t) => {
  const { info, sent, fetch } = mailOn(t);
  delete process.env.DEMI_CENTRE_MAIL;

  const result = await sendMail('centre-access-denied', 'pat@example.ca', DENIED, { fetch });

  assert.strictEqual(result, 'off');
  assert.strictEqual(sent.length, 0);
  assert.deepStrictEqual(info, ['[demi-api] centre mail off template=centre-access-denied status=0']);
});

test('a list of recipients is refused without a call: one address per message', async (t) => {
  const { sent, fetch } = mailOn(t);

  const result = await sendMail('centre-access-denied', ['a@example.ca', 'b@example.ca'], DENIED, { fetch });

  assert.strictEqual(result, 'failed');
  assert.strictEqual(sent.length, 0);
});

test('an answer other than 202 resolves failed and warns with its status', async (t) => {
  const { info, warn, fetch } = mailOn(t, { notifyStatus: 403 });

  const result = await sendMail('centre-access-denied', 'pat@example.ca', DENIED, { fetch });

  assert.strictEqual(result, 'failed');
  assert.deepStrictEqual(warn, ['[demi-api] centre mail failed template=centre-access-denied status=403']);
  assert.deepStrictEqual(info, []);
});

test('a token that cannot be minted resolves failed without posting', async (t) => {
  const { sent } = mailOn(t);
  const fetch = async (url) => {
    if (url.endsWith('/protocol/openid-connect/token')) return new Response('', { status: 401 });
    sent.push(url);
    return new Response(null, { status: 202 });
  };

  const result = await sendMail('centre-access-denied', 'pat@example.ca', DENIED, { fetch });

  assert.strictEqual(result, 'failed');
  assert.strictEqual(sent.length, 0);
});

/** A value per field: markup to escape, a bell a subject must drop, and the field name to find it by. */
const raw = field => `<b>"${field}" & 'x'</b>`;
const hostile = field => `${raw(field)}\u0007`;
const escapedIn = field => `&lt;b&gt;&quot;${field}&quot; &amp; &#39;x&#39;&lt;/b&gt;\u0007`;
const valuesFor = fields => Object.fromEntries(fields.map(f => [f, hostile(f)]));

const SSL_FIELDS = ['host', 'headline', 'expiresOn', 'checkError', 'app', 'renewal', 'ticketReference', 'pageUrl'];
const CASES = {
  'centre-access-request-submitted': {
    fields: ['userName', 'applicationName', 'requestedAt'],
    subject: `Your EPIC Access Request for ${raw('applicationName')} Has Been Submitted`
  },
  'centre-access-request-received': {
    fields: ['userName', 'userEmail', 'applicationName', 'requestedAt', 'reviewUrl'],
    subject: `EPIC Access Request: ${raw('userName')} for ${raw('applicationName')}`
  },
  'centre-access-granted': {
    fields: ['userName', 'applicationName', 'accessLevel', 'launchpadUrl'],
    subject: `Your EPIC Access Request for ${raw('applicationName')} Has Been Granted`
  },
  'centre-access-denied': {
    fields: ['userName', 'applicationName'],
    subject: `Your EPIC Access Request for ${raw('applicationName')} Has Been Denied`
  },
  'centre-ssl-renewal': {
    fields: SSL_FIELDS,
    data: (() => {
      const v = valuesFor(SSL_FIELDS);
      return { items: [{ ...v, urgent: true, apps: [v.app] }], pageUrl: v.pageUrl, noticeDays: [60, 30] };
    })(),
    subject: `SSL certificate for ${raw('host')} ${raw('headline')}`
  }
};

for (const id of TEMPLATE_IDS) {
  test(`${id} shows every value escaped, under a one-line subject`, () => {
    const { fields, data, subject: expected } = CASES[id];

    const { subject, body } = render(id, data || valuesFor(fields));

    assert.ok(!body.includes('<b>'), 'raw markup from a value reached the body');
    assert.deepStrictEqual(fields.filter(f => !body.includes(escapedIn(f))), [], 'fields missing from the body');
    assert.strictEqual(subject, expected);
  });
}

test('the SSL digest for several certificates counts them', () => {
  const item = { host: 'a.example', headline: 'has expired', urgent: true, renewal: 'None' };

  const { subject, body } = render('centre-ssl-renewal', { items: [item, { ...item, host: 'b.example' }], pageUrl: 'https://c.example', noticeDays: [1] });

  assert.strictEqual(subject, '2 SSL certificates need renewal attention');
  assert.ok(body.includes('Renew these before they expire'));
});
