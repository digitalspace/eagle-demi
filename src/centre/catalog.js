'use strict';

/**
 * The staff applications eagle-centre lists and records logins for. Names match centre-api's seeded
 * rows, so imported login history keeps its app keys. launchUrls is keyed by ENVIRONMENT.
 */

const app = (name, title, description, launchUrls = {}, active = true) =>
  Object.freeze({ name, title, description, active, launchUrls: Object.freeze(launchUrls) });

const APPS = Object.freeze([
  app('condition_repository', 'Condition Repository', 'Conditions set in environmental assessment certificates.',
    { test: 'https://eao-test.apps.gold.devops.gov.bc.ca/condition/projects' }),
  app('epic_compliance', 'EPIC.compliance', 'Compliance and enforcement records.',
    { test: 'https://eao-test.apps.gold.devops.gov.bc.ca/compliance' }),
  app('document_search', 'Document Search', 'Search EAO project documents.',
    { test: 'https://test.projects.eao.gov.bc.ca/search' }),
  app('epic_track', 'EPIC.track', 'Project work plans, phases and time limits.',
    { test: 'https://epictrack-web-c8b80a-test.apps.gold.devops.gov.bc.ca' }),
  app('epic_public', 'EPIC.public', 'Public project information.',
    { test: 'https://test.projects.eao.gov.bc.ca/admin/' }),
  app('epic_submit', 'EPIC.submit', 'Proponent submissions to EAO.',
    { test: 'https://test.submit.eao.gov.bc.ca/staff' }),
  app('epic_engage', 'EPIC.engage', 'Public engagement and comment periods.',
    { test: 'https://epic-engage-web-test.apps.gold.devops.gov.bc.ca' }),
  app('intranet', 'Intranet', 'The EAO intranet.',
    { test: 'https://test.intranet.gov.bc.ca/eao' }),
  app('epic_centre', 'EPIC.centre', 'The EPIC.centre staff launchpad.',
    { test: 'https://eao-test.apps.gold.devops.gov.bc.ca' }),
  // Inactive: this is the app that shows the list, so it has no tile; it still records logins.
  app('eagle_centre', 'eagle-centre', 'EAO staff app.',
    { test: 'https://eagle-centre-test-cubshzbydzescra2.a02.azurefd.net' }, false)
]);

const APP_NAMES = Object.freeze(APPS.map(a => a.name));

module.exports = { APPS, APP_NAMES };
