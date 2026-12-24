'use strict';

// Kept out of src/config.js, which is at its size ceiling. config.js never requires this file.
const { secretFromEnv, principalsFromEnv, intFromEnv, envTrim } = require('../config');
const { currentValue } = require('../utils/rotating-secret');

// Getters so tests can set the variables after load. An empty client id is that client off.
// The read and manage secrets come from the vault at use time, so a replaced value lands without a
// restart; the app setting counts until the first read succeeds. src/utils/rotating-secret.js.
const centre = {
  get kcReadClientId() { return envTrim('DEMI_CENTRE_KC_READ_CLIENT_ID'); },
  get kcReadClientSecret() { return currentValue('DEMI_CENTRE_KC_READ_CLIENT_SECRET').trim(); },
  get kcManageClientId() { return envTrim('DEMI_CENTRE_KC_MANAGE_CLIENT_ID'); },
  get kcManageClientSecret() { return currentValue('DEMI_CENTRE_KC_MANAGE_CLIENT_SECRET').trim(); },
  get kcSubmitClientId() { return envTrim('DEMI_CENTRE_KC_SUBMIT_CLIENT_ID'); },
  get kcSubmitClientSecret() { return secretFromEnv('DEMI_CENTRE_KC_SUBMIT_CLIENT_SECRET').trim(); },
  get mail() { return envTrim('DEMI_CENTRE_MAIL') === 'true'; },
  get dstEmail() { return envTrim('DEMI_CENTRE_DST_EMAIL'); },
  get webUrl() { return envTrim('DEMI_CENTRE_WEB_URL').replace(/\/+$/, ''); },
  get submitApiUrl() { return envTrim('DEMI_CENTRE_SUBMIT_API_URL').replace(/\/+$/, ''); },
  get sslCheckSchedule() { return envTrim('CENTRE_SSL_CHECK_SCHEDULE'); },
  get sslRecipients() { return principalsFromEnv('CENTRE_SSL_RECIPIENTS'); },
  // Throws rather than drop a notice: a NaN day never matches, so that notice would never go out.
  get sslNoticeDays() {
    const days = principalsFromEnv('CENTRE_SSL_NOTICE_DAYS', '60,30,14,7,1');
    const bad = days.find(day => !/^\d+$/.test(day));
    if (bad !== undefined) throw new Error(`CENTRE_SSL_NOTICE_DAYS must list whole non-negative numbers, got '${bad}'.`);
    return days.map(Number);
  },
  get sslFailingNoticeHours() { return intFromEnv('CENTRE_SSL_FAILING_NOTICE_HOURS', 24); },
  get sslPlatformDomains() { return principalsFromEnv('CENTRE_SSL_PLATFORM_DOMAINS', 'devops.gov.bc.ca').map(d => d.toLowerCase()); },
  get sslCheckTimeoutMs() { return intFromEnv('CENTRE_SSL_CHECK_TIMEOUT_MS', 10000); }
};

module.exports = { centre };
