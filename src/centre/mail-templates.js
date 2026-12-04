'use strict';

// Wording follows EPIC.centre's mails (access mails from EPIC.common epic-cron, the SSL digest from
// centre-api). Callers pass every value, links included; each is escaped on the way in.

const { withoutControls } = require('../helpers/html-entities');

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

class Markup {
  constructor(text) { this.text = text; }
}

function escaped(value) {
  if (value instanceof Markup) return value.text;
  if (Array.isArray(value)) return value.map(escaped).join('');
  return String(value ?? '').replace(/[&<>"']/g, ch => HTML_ESCAPES[ch]);
}

/** Template literal tag: values are escaped unless they are markup built by this tag. */
function html(strings, ...values) {
  return new Markup(strings.reduce((out, part, i) => out + escaped(values[i - 1]) + part));
}

/** A subject is one line of plain text. */
const subjectLine = text => withoutControls(String(text)).replace(/\s+/g, ' ').trim();

const TEXT = 'margin:0 0 16px 0; font-size:16px; line-height:24px;';
const BOX = 'background:#faf9f8; border-left:4px solid #1a5a96; padding:16px; margin:0 0 16px 0;';
const LINK = 'color:#1a5a96; font-weight:bold;';

function page(title, content) {
  return html`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body style="margin:0; padding:20px; background:#ffffff; font-family:Arial, Helvetica, sans-serif; color:#333333;">
<div style="max-width:600px; margin:auto;">
${content}
<p style="margin:30px 0 0 0; font-size:12px; color:#666666;">This is an automated message. Please do not reply to this email.</p>
</div>
</body>
</html>`.text;
}

function details(rows) {
  return html`<div style="${BOX}">${rows.map(([label, value]) => html`<p style="margin:0 0 8px 0;"><strong>${label}:</strong> ${value}</p>`)}</div>`;
}

const signOff = html`<p style="${TEXT}">Thank you,</p><p style="${TEXT}"><strong>EPIC.centre System</strong></p>`;

function accessRequestSubmitted({ userName, applicationName, requestedAt }) {
  const subject = subjectLine(`Your EPIC Access Request for ${applicationName} Has Been Submitted`);
  return {
    subject,
    body: page(subject, html`<p style="${TEXT}">Hello <strong>${userName}</strong>,</p>
<p style="${TEXT}">Your request for access to ${applicationName} has been submitted successfully.</p>
<p style="${TEXT}"><strong>Request Details:</strong></p>
${details([['Application', applicationName], ['Requested on', requestedAt]])}
<p style="${TEXT}">Super Users for this application have been notified and will review your request. You will receive an email when your request has been processed.</p>
${signOff}`)
  };
}

function accessRequestReceived({ userName, userEmail, applicationName, requestedAt, reviewUrl }) {
  const subject = subjectLine(`EPIC Access Request: ${userName} for ${applicationName}`);
  return {
    subject,
    body: page(subject, html`<p style="${TEXT}">Hello,</p>
<p style="${TEXT}">A user has requested access to an EPIC application that you administer.</p>
<p style="${TEXT}"><strong>Request Details:</strong></p>
${details([['Requestor', userName], ['Email', userEmail], ['Application', applicationName], ['Requested on', requestedAt]])}
<p style="${TEXT}">This user is requesting access to <strong>${applicationName}</strong>.</p>
<p style="${TEXT}">Please click the link below to review this request based on the user’s role and responsibilities.</p>
<div style="${BOX}"><a style="${LINK}" href="${reviewUrl}">Review Request in EPIC.centre</a></div>
<p style="${TEXT}">A confirmation email will be sent to the requester when their access level is updated in EPIC.centre.</p>
<p style="${TEXT}">Thank you,</p>`)
  };
}

function accessGranted({ userName, applicationName, accessLevel, launchpadUrl }) {
  const subject = subjectLine(`Your EPIC Access Request for ${applicationName} Has Been Granted`);
  return {
    subject,
    body: page(subject, html`<p style="${TEXT}">Hello, ${userName}</p>
<p style="${TEXT}">Your access request has been approved.</p>
<p style="${TEXT}"><strong>Access Details:</strong></p>
${details([['Application', applicationName], ['Access Level', accessLevel]])}
<p style="${TEXT}">You can now access this application from the <strong><a style="${LINK}" href="${launchpadUrl}">EPIC.centre launchpad</a></strong>.</p>
<p style="${TEXT}">Please note: if you are currently logged in EPIC.centre, you will need to log out, then log back in to see the changes.</p>
${signOff}`)
  };
}

function accessDenied({ userName, applicationName }) {
  const subject = subjectLine(`Your EPIC Access Request for ${applicationName} Has Been Denied`);
  return {
    subject,
    body: page(subject, html`<p style="${TEXT}">Hello, ${userName}</p>
<p style="${TEXT}">Your access request for ${applicationName} has been denied.</p>
<p style="${TEXT}">If you have any questions or believe you should have been approved, please email <a style="${LINK}" href="mailto:EAO.EPICsystem@gov.bc.ca">EAO.EPICsystem@gov.bc.ca</a>.</p>
${signOff}`)
  };
}

/** "60, 30, 14, 7 and 1" */
function dayList(days) {
  const words = days.map(String);
  return words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}` : words.join('');
}

/**
 * Items most urgent first: `host`, `headline`, `urgent`, `renewal`, and optional `expiresOn`,
 * `checkError`, `apps` (["<app> <environment>"]), `ticketReference`.
 */
function sslRenewal({ items, pageUrl, noticeDays }) {
  const one = items.length === 1;
  const subject = subjectLine(one
    ? `SSL certificate for ${items[0].host} ${items[0].headline}`
    : `${items.length} SSL certificates need renewal attention`);
  const small = 'margin:0 0 4px 0; font-size:14px; line-height:20px;';
  const cards = items.map(item => html`<div style="border:1px solid #e2e8f0; border-left:4px solid ${item.urgent ? '#b91c1c' : '#c2410c'}; border-radius:6px; padding:12px 16px; margin:0 0 16px 0;">
<p style="margin:0 0 4px 0; font-size:16px; line-height:22px; font-weight:bold;">${item.host} ${item.headline}</p>
${item.expiresOn ? html`<p style="${small}">Expiry date: ${item.expiresOn}</p>` : ''}
${item.checkError ? html`<p style="${small}">Last check: ${item.checkError}</p>` : ''}
<p style="${small}">Used by: ${(item.apps || []).join(', ')}</p>
<p style="margin:0; font-size:14px; line-height:20px; color:#475569;">Renewal: ${item.renewal}${item.ticketReference ? html` (ticket ${item.ticketReference})` : ''}</p>
</div>`);
  return {
    subject,
    body: page(subject, html`<h1 style="margin:0 0 8px 0; font-size:20px; line-height:28px;">${one ? 'An SSL certificate needs renewal attention' : `${items.length} SSL certificates need renewal attention`}</h1>
<p style="${TEXT} color:#475569;">EPIC.centre checks every application URL's certificate daily. ${one ? 'Renew it before it expires' : 'Renew these before they expire'}, or the applications listed will show a security warning and stop loading.</p>
${cards}
<p style="${TEXT}">Record the ticket and renewal progress on the certificate in EPIC.centre, so the next reminder shows where it stands.</p>
<p style="${TEXT}"><a style="${LINK}" href="${pageUrl}">Open Application URLs &amp; SSL</a></p>
<p style="margin:12px 0 0 0; font-size:12px; line-height:16px; color:#64748b;">Sent by EPIC.centre. Each reminder goes out once as a certificate comes within ${dayList(noticeDays)} days of expiry.</p>`)
  };
}

const TEMPLATES = Object.freeze({
  'centre-access-request-submitted': accessRequestSubmitted,
  'centre-access-request-received': accessRequestReceived,
  'centre-access-granted': accessGranted,
  'centre-access-denied': accessDenied,
  'centre-ssl-renewal': sslRenewal
});

/** @returns {{subject: string, body: string}} */
function render(templateId, data) {
  const template = Object.hasOwn(TEMPLATES, templateId) ? TEMPLATES[templateId] : null;
  if (!template) throw new Error(`unknown centre mail template '${templateId}'`);
  return template(data);
}

module.exports = { TEMPLATE_IDS: Object.keys(TEMPLATES), render };
