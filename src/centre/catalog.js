'use strict';

// Names match centre-api's seeded rows, so imported login history keeps its app keys. Keycloak
// group, adminPath and clientId are EPIC.centre's defaults (centre-api enums/epic_app.py).

const app = (name, title, description, launchUrls, {
  active = true, group = null, adminPath = null, clientId = null, requestable = false, isPublic = false,
  userManagementUrls = {}
} = {}) => Object.freeze({
  name, title, description, active, launchUrls: Object.freeze(launchUrls),
  group, adminPath, clientId, requestable, isPublic, userManagementUrls: Object.freeze(userManagementUrls)
});

const restricted = (group, adminPath, clientId, requestable = true) => ({ group, adminPath, clientId, requestable });

const EAGLE_CENTRE_URLS = { test: 'https://eagle-centre-test-cubshzbydzescra2.a02.azurefd.net' };

const APPS = Object.freeze([
  app('condition_repository', 'Condition Repository', 'Conditions set in environmental assessment certificates.',
    { test: 'https://eao-test.apps.gold.devops.gov.bc.ca/condition/projects' },
    restricted('CONDITION-REPO', 'CONDITION-REPO/INSTANCE_ADMIN', 'epic-condition')),
  // EPIC.centre leaves it out of the request catalog.
  app('epic_compliance', 'EPIC.compliance', 'Compliance and enforcement records.',
    { test: 'https://eao-test.apps.gold.devops.gov.bc.ca/compliance' },
    restricted('COMPLIANCE', 'COMPLIANCE/SUPERUSER', 'epic-compliance', false)),
  app('document_search', 'Document Search', 'Search EAO project documents.',
    { test: 'https://test.projects.eao.gov.bc.ca/search' }, { isPublic: true }),
  app('epic_track', 'EPIC.track', 'Project work plans, phases and time limits.',
    { test: 'https://eao-test.apps.gold.devops.gov.bc.ca/track' },
    restricted('TRACK', 'TRACK/INSTANCE_ADMIN', 'epictrack-web')),
  app('epic_public', 'EPIC.public', 'Public project information.',
    { test: 'https://test.projects.eao.gov.bc.ca/admin/' },
    restricted('PUBLIC', 'PUBLIC/INSTANCE_ADMIN', 'epic-public')),
  app('epic_submit', 'EPIC.submit', 'Proponent submissions to EAO.',
    { test: 'https://test.submit.eao.gov.bc.ca/staff' },
    restricted('SUBMIT', 'SUBMIT/MPT_MANAGER', 'epic-submit')),
  app('epic_engage', 'EPIC.engage', 'Public engagement and comment periods.',
    { test: 'https://epic-engage-web-test.apps.gold.devops.gov.bc.ca' },
    restricted('ENGAGE', 'ENGAGE/EAO_IT_ADMIN', 'epic-engage')),
  // Shown in eagle-centre; no EPIC.centre row and no Keycloak client. The base map needs no group.
  app('epic_map', 'EPIC.map', 'Project footprints and consultation areas on a map.', EAGLE_CENTRE_URLS,
    restricted('MAP', 'MAP/ADMIN', null)),
  app('intranet', 'Intranet', 'The EAO intranet.',
    { test: 'https://test.intranet.gov.bc.ca/eao' }, { isPublic: true }),
  // Its admin group is the DST admin: admin of every app for most actions. EPIC.centre takes no
  // requests for itself.
  app('epic_centre', 'EPIC.centre', 'The EPIC.centre staff launchpad.',
    { test: 'https://eao-test.apps.gold.devops.gov.bc.ca' },
    restricted('CENTRE', 'CENTRE/SUPER_USER', 'epic-centre', false)),
  // Inactive: this is the app that shows the list, so it has no tile; it still records logins.
  app('eagle_centre', 'eagle-centre', 'EAO staff app.',
    EAGLE_CENTRE_URLS, { active: false })
]);

const APP_NAMES = Object.freeze(APPS.map(a => a.name));
// Apps with a Keycloak group and an admin group, by name; the public apps have neither.
const MANAGED_APPS = new Map(APPS.filter(a => a.group && a.adminPath).map(a => [a.name, a]));

module.exports = { APPS, APP_NAMES, MANAGED_APPS };
