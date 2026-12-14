using './main.bicep'

// Production: rg-demi-prod in c4b0a8-prod (be5924ac-1083-4a1b-be92-7b444882cfd9). Deployed by a
// manual run of .github/workflows/infra.yaml on a v* tag, after a run with what-if-only=true.
// The group already holds demi-search-prod and its private endpoint; everything else is new.

param environmentName = 'prod'
param location = 'canadacentral'

// False deploys the application layer only and reads the foundation by name. infra.yaml sets it
// true for its `foundation` input, or when a foundation file changed since the last foundation run.
param deployFoundation = bool(readEnvironmentVariable('DEPLOY_FOUNDATION', 'false'))
param devboxExists = bool(readEnvironmentVariable('DEVBOX_EXISTS', 'false'))

// ── Document intake ───────────────────────────────────────────────────────────────────────────
param deployDocumentIntake = true
param intakeCapGBPerMonth = 25
param intakeTagReaderRoleId = '7f117eed-69c5-49d7-9396-c5d7e345daa7'
// Empty: the intake endpoint shares c4b0a8-prod-cond-ext-pe-subnet (privateEndpointSubnetId).
param intakePrivateEndpointSubnetId = ''
// eagle-admin uploads from this host PUT straight to the intake account.
param intakeUploadOrigins = [
  'projects.eao.gov.bc.ca'
]
param intakeDevOrigins = []

// ── Document storage ──────────────────────────────────────────────────────────────────────────
// The documents account takes over from the NRS object store. The backend stays minio until the
// store sync shows two clean full passes; the flip to azure is its own change.
param deployDocumentStorage = true
param documentCapGBPerMonth = 10000
param storageBackend = 'minio'
param storeSyncSchedule = '0 */5 * * * *'
param storeSyncFullSchedule = '0 30 2 * * *'

// ── Extraction job ────────────────────────────────────────────────────────────────────────────
// Off until the test rollout passes: no queue, no job, no extraction budget.
param extractionQueue = ''
param extractSubnetId = ''
param extractionJobImage = ''

// ── Object store ──────────────────────────────────────────────────────────────────────────────
// The NRS store, shared with eagle-api and outliving any Azure environment. Prod's objects sit at
// the root of bucket `ozwdez` with no prefix. Test reads bucket `zdspnb` with no prefix, the
// bucket eagle-api test writes to. The dev bucket's asnpnn/ozwdez/ copy of prod is not read by test.
// The credential behind it is the platform team's `nr-object-store-credential` in 6cdc9e-prod
// (user_account / password). Nothing reads that secret at deploy time any more: both fields are
// copied once into `demi-kv-prod` as minio-access-key and minio-secret-key, and the app resolves
// them from there like every other environment.
param minioHost = 'nrs.objectstore.gov.bc.ca'
param minioBucketName = 'ozwdez'
param minioKeyPrefix = ''

// The vault holds admin-api-key, track-client-secret, role-sync-client-secret, docling-api-key,
// minio-access-key, minio-secret-key, analytics-shared-header and analytics-audit-header. No value
// for any of them passes through this file: they are set once by hand from the devbox with
// `az keyvault secret set` and the app resolves them by reference.
//
// A name here says `demi-kv-prod` holds that secret; naming one it does not hold points the app
// setting at nothing. `edge-secret` is the Front Door shared secret, set by hand in the vault.
// `notify-api-key` is not named: prod DEMI does not call eagle-notify, so the vault has none.
// `access-gate-password` is not named either: prod runs ungated.
param optionalSecretNames = [
  'edge-secret'
  // The PDF title worker's own key; see the PDF title worker section below.
  'pdf-title-worker-api-key'
  // The edge ban policy JSON; see the Edge ban timer section below.
  'edge-ban-policy'
]

// No sync app in prod. The prod spoke has no route table and policy forbids creating one, so the
// app could not reach the OpenShift API on 6443. Prod OpenShift secrets are set by hand in the
// cluster; demi-kv-prod serves only Azure-native consumers, which read it by Key Vault reference.
param deploySecretSync = false

// ── Data ──────────────────────────────────────────────────────────────────────────────────────
// The seed loader's upstream. PROD eagle-api, reached at its public hostname.
param eagleApiBase = 'https://projects.eao.gov.bc.ca/api/public'

// Prod lists only the two hosted map layers. 'wildfire' and 'nrpti' stay off, so deployEnrichment
// stays false and no wildfires, mines or regulatoryRecords container exists. `boundaries` is declared
// regardless — it is reference data every environment serves, and an empty container is what
// `GET /boundaries` and `GET /db/stats` need to answer at all.
param enrichmentSources = 'eao-project-features,pip-consultation-areas'
param deployEnrichment = false

// ── Map ───────────────────────────────────────────────────────────────────────────────────────
// The map front end is eagle-centre. The jobs run the same digest test runs. With no
// mapPrivateEndpointSubnetId the map endpoint goes on the shared privateEndpoint subnet.
param deployMap = true
param mapScanCapGBPerMonth = 10
// The eagle-centre prod rollout fills this once its prod host exists.
param mapFrontendOrigins = []
param mapBuildJobImage = 'ghcr.io/digitalspace/eagle-demi/map-build-job@sha256:8e30d917057d727f10b777725cbc2b8f2215c7a930982e3b3e964598aacc8759'

// ── Search ────────────────────────────────────────────────────────────────────────────────────
// demi-search-prod is already standing, deployed from azure/ai-search.prod.bicepparam, and it also
// serves eagle-search-api-prod's eagle-* indexes. This template is not its owner: false grants the
// DEMI identity Search Index Data Contributor on it and touches nothing else.
param deploySearch = false
param existingSearchEndpoint = 'https://demi-search-prod.search.windows.net'

// demi-search-prod runs its indexers as eagle-search-identity-prod (azure/ai-search.prod.bicepparam),
// not the DEMI identity, so the shared private link alone leaves them at 403 on demi-cosmos-prod.
// This grants that principal Cosmos Data Reader. `az identity show -g rg-eagle-search-prod
// -n eagle-search-identity-prod --query principalId`.
param existingSearchIndexerPrincipalId = '20211fb1-1d7c-43ab-ae57-fbcd6a5034e7'

// The same identity by resource id, which is what a data source's `identity` block names. The
// value is azure/ai-search.prod.bicepparam's `identityId` — one identity, two spellings.
param existingSearchIndexerIdentityId = '/subscriptions/be5924ac-1083-4a1b-be92-7b444882cfd9/resourceGroups/rg-eagle-search-prod/providers/Microsoft.ManagedIdentity/userAssignedIdentities/eagle-search-identity-prod'

// Turns the two id-only indexes on (PR #381, PUT by hand per azure/search/README.md). Empty
// falls back to Cosmos CONTAINS.
param searchIndexActivities = 'activities'
param searchIndexProjectNotifications = 'project-notifications'


// ── Off in prod ───────────────────────────────────────────────────────────────────────────────
// The summariser is demo-only. deployFoundry=false is the resource, summaryEnabled=false is the
// app; deployFoundryPrivateEndpoint is then moot but stated so a future flip of deployFoundry does
// not silently create a PE as well.
param deployFoundry = false
param summaryEnabled = false
param deployFoundryPrivateEndpoint = false

// DEMI has no frontend in prod — eagle-public is the consumer — so there is no `$web` origin to
// create and nothing would ever publish into it.
param deployStaticSite = false

param linkBaseUrl = 'https://projects.eao.gov.bc.ca'

// azp values: frontend client id + eagle-admin-console; measured against realm eao-epic.
// The admin console entry covers the frontend id too, because this file sets no keycloakClientId and
// takes main.bicep's default, which is the same id. eagle-agent-prod is the service-account client
// the agent uses to call the API. Prod's other callers are eagle-api's push (API key) and
// eagle-public (anonymous).
param allowedClients = 'eagle-admin-console,eagle-agent-prod'

// eagle-centre is off in prod: no appLogins container, and centreEnabled stays at its false default.
param deployCentreData = false
param centreClients = ''
param centreAudiences = ''
param centreLocalUsers = ''

// The prod realm's eagle-admin-console client has the demi-api audience mapper (added 2026-10-16,
// same as test), so every staff token carries demi-api in aud.
param ssoAudience = 'demi-api'

// Egress addresses of proxies we run in front of APIM. None runs on prod, so the list is empty
// and the APIM-asserted address is the caller.
param trustedProxyIps = ''

// eagle-edge stamps the vault's `edge-secret` (optionalSecretNames); the rotator below rotates both.

// Off until test has run `log`, then `enforce`, with no unknown caller left.
param edgeGate = ''

// Edge ban timer (api/index.js `edgeBan`), write mode. Each hourly run reads the eagle-logs-prod
// access log, keeps ban rows in Cosmos, and writes the unexpired addresses into the
// rulesdemidocs/banauto rule on eagle-edge-prod, which redirects them to /blocked.html.
// edgeLogWorkspaceId = the eagle-logs-prod workspace customerId; edgeBanRuleId = that banauto rule.
param edgeBanMode = 'write'
param edgeLogWorkspaceId = 'c63b7683-1773-4610-97b7-6326b860e9f0'
param edgeBanRuleId = '/subscriptions/be5924ac-1083-4a1b-be92-7b444882cfd9/resourceGroups/rg-eagle-public-prod/providers/Microsoft.Cdn/profiles/eagle-edge-prod/ruleSets/rulesdemidocs/rules/banauto'

// Secret rotator (modules/secret-rotator.bicep). Rule ids = the stampedgesecret rule in each
// eagle-edge-prod rule set, the one that stamps X-Edge-Secret.
param rotatorTargets = 'edge-secret:frontdoor:demi-edge,apim-gateway-secret:apim:demi-gateway,analytics-shared-header:apim:analytics,analytics-audit-header:apim:none'
param rotatorRenew = true
param rotatorEdgeRuleIds = '/subscriptions/be5924ac-1083-4a1b-be92-7b444882cfd9/resourceGroups/rg-eagle-public-prod/providers/Microsoft.Cdn/profiles/eagle-edge-prod/ruleSets/rulesdemi/rules/stampedgesecret,/subscriptions/be5924ac-1083-4a1b-be92-7b444882cfd9/resourceGroups/rg-eagle-public-prod/providers/Microsoft.Cdn/profiles/eagle-edge-prod/ruleSets/rulesapi/rules/stampedgesecret,/subscriptions/be5924ac-1083-4a1b-be92-7b444882cfd9/resourceGroups/rg-eagle-public-prod/providers/Microsoft.Cdn/profiles/eagle-edge-prod/ruleSets/rulesdemidocs/rules/stampedgesecret'
param rotatorProbeDemiUrl = 'https://projects.eao.gov.bc.ca/demi/api/health/trust'
param rotatorProbeAnalyticsUrl = 'https://projects.eao.gov.bc.ca/analytics/events'

// Empty on purpose: prod has no browser frontend that calls the API cross-origin. eagle-public is
// same-origin through Front Door.
param frontendHostNames = []

// ── Compute ───────────────────────────────────────────────────────────────────────────────────
param deployApim = true

// ── eagle-analytics ───────────────────────────────────────────────────────────────────────────
// Filled in from the eagle-analytics deployment's outputs in `rg-eagle-public-prod`; none is
// composed — a Function App host name can carry a regional suffix, and the DCR endpoint and
// immutable ID are Azure-generated:
//   analyticsBackendUrl          <- apiHostName, prefixed https://
//   analyticsDcrEndpoint         <- eventsDcrEndpoint
//   analyticsDcrImmutableId      <- eventsDcrImmutableId
//   analyticsWorkspaceCustomerId <- analyticsWorkspaceCustomerId
param analyticsBackendUrl = 'https://analytics-api-fc-prod.azurewebsites.net'
param analyticsDcrEndpoint = 'https://analytics-dcr-prod-625z-canadacentral.logs.z1.ingest.monitor.azure.com'
param analyticsDcrImmutableId = 'dcr-1805b5a943b34c8d83f13bb4225b8319'
param analyticsWorkspaceCustomerId = '2a0751d4-6666-40f1-b9a6-846030078467'
// The two header values are not parameters: APIM reads them from `demi-kv-prod` as
// analytics-shared-header and analytics-audit-header, and eagle-analytics reads the same two
// secrets as APIM_SHARED_HEADER_VALUE and AUDIT_SHARED_HEADER_VALUE.

// Live budget period, read from demi-budget-prod 2026-09-01 (az rest: 2026-08-01T00:00:00Z) —
// an existing budget rejects startDate changes.
param budgetStartDate = '2026-08-01'

// ── Network ───────────────────────────────────────────────────────────────────────────────────
// Landing-zone subnets in c4b0a8-prod-networking; private DNS is attached by policy from a central
// subscription this one cannot read, so no zone is named here.
param privateEndpointSubnetId = '/subscriptions/be5924ac-1083-4a1b-be92-7b444882cfd9/resourceGroups/c4b0a8-prod-networking/providers/Microsoft.Network/virtualNetworks/c4b0a8-prod-vwan-spoke/subnets/c4b0a8-prod-cond-ext-pe-subnet'

// The Flex app's own subnet, delegated to `Microsoft.App/environments` with an NSG attached (both
// demanded by policy). The private-endpoint subnet above cannot host it.
param apiFlexSubnetId = '/subscriptions/be5924ac-1083-4a1b-be92-7b444882cfd9/resourceGroups/c4b0a8-prod-networking/providers/Microsoft.Network/virtualNetworks/c4b0a8-prod-vwan-spoke/subnets/snet-demi-func-fc1-prod'

// ── Monitoring ────────────────────────────────────────────────────────────────────────────────
// THE PUBLIC PATH eagle-public calls: Front Door route demi, then APIM, then the app. Aiming this
// at demi-api-fc-prod.azurewebsites.net instead would stay green through an outage in Front Door
// or APIM.
//
// `dataset=Document` is what forces the request through AI Search: `hasCriteria` is false for a
// bare project list, and the Project branch then answers from Cosmos, so an AI Search outage would
// not move this test. See src/controllers/search.js — every document read goes to the index.
param availabilityUrl = 'https://projects.eao.gov.bc.ca/demi-search/search?dataset=Document&keywords=assessment&pageSize=1'

// ── Reconcile ─────────────────────────────────────────────────────────────────────────────────
// The nightly Eagle drift report, a Functions timer in the API app, plus the alert on its one
// output line. It is the only thing that notices a hard-deleted Eagle document — that delete
// carries no tombstone, so the push cannot report it and nothing else looks.
//
// PROD IS THE ONLY ENVIRONMENT THAT RUNS THIS. Test's corpus came from prod Eagle and its
// `eagleApiBase` is eagle-test, so a nightly diff there compares two unrelated corpora.
//
// NCRONTAB: the leading 0 is SECONDS. 10:00 UTC is 03:00 PDT, 02:00 PST.
param reconcileSchedule = '0 0 10 * * *'
param deployReconcileDriftAlert = true

// ── Bulk download ─────────────────────────────────────────────────────────────────────────────
// OFF UNTIL TEST HAS RUN IT. The queue and the Cosmos container deploy either way; an empty queue
// name registers no worker, so prod carries the infrastructure and none of the behaviour. Caps
// take the defaults in main.bicep.
param bulkDownloadsQueue = ''
param bulkCleanupSchedule = ''
param deployBulkDownloadPoisonAlert = false

// ── Chunk parent-field re-stamping ────────────────────────────────────────────────────────────
// ON, unlike the switch above, because there is nothing to fall back to: re-stamping is new here,
// and with no queue name the document write skips it and leaves chunks answering the filters of a
// type the document no longer has. Infrastructure deploys before the code that reads it, so the
// queue exists by the time the first message is sent.
param chunkRestampQueue = 'chunk-restamp'

// ── Cosmos RU alert ───────────────────────────────────────────────────────────────────────────
// Same as test: prod's busiest hour in the 30 days to 2026-09-21 was 1.73M RU (median 678,
// p99 760k), and the test loop ran 4-8M. 3M clears the real peak by ~70% and still sits under the
// bottom of the loop's range. ~1.1 CAD an hour, ~27 a day, at 0.3812 CAD per million.
param cosmosRuPerHourAlert = 3000000

// ── Search definition apply ───────────────────────────────────────────────────────────────────
// OFF: turn on ('search-definitions') after test has rehearsed the route. Until then an index change
// here runs from demi-devbox-prod. The route is sysadmin-only and still needs the temporary Search
// Service Contributor grant, so the queue existing does not by itself let anything write a definition.
param searchDefinitionsQueue = ''

// ── Sync-out to eagle-api ─────────────────────────────────────────────────────────────────────
// OFF: set syncOutQueue = 'sync-out' and name `eagle-sync-out-client-secret` in optionalSecretNames
// after test has run the cutover and demi-kv-prod holds the secret.
param syncOutQueue = ''
param syncOutEagleEnabled = false
param syncOutEagleNativeEnabled = false
param syncOutEagleDocumentEnabled = true
// Per-kind switches stay off until test has run each kind's cutover.
param syncOutEagleOrganizationEnabled = false
param syncOutEagleProjectEnabled = false
param syncOutEagleUpdateEnabled = false
param syncOutEagleNotificationEnabled = false
param syncOutEagleCommentEnabled = false
param eagleProtectedApiBase = 'https://projects.eao.gov.bc.ca/api'
param engageApiBase = 'https://epic-engage-web-prod.apps.gold.devops.gov.bc.ca/api'

// ── Cost ──────────────────────────────────────────────────────────────────────────────────────
// Monthly anomaly guard, CAD. Run rate about 17.5 CAD a day (about 530 a month, measured 2026-11-23). The 80% alert sits above the run rate.
param budgetAmount = 700

param contactEmails = [
  'Daniel.T.Truong@gov.bc.ca'
]

// ── Track team sync ───────────────────────────────────────────────────────────────────────────
// Same job as test; both client secrets are vault-only.
param trackApiBase = 'https://epictrack-api-c8b80a-prod.apps.gold.devops.gov.bc.ca'
param trackClientId = 'demi-track-reader'
param trackWorksSync = true
// Both off until test has proven the `works` container.
param worksWrite = false
param worksRead = false
param worksReadSources = 'track'
param assessmentPass = true
param roleSyncClientId = 'demi-role-sync'

// ── eagle-notify ──────────────────────────────────────────────────────────────────────────────
// Empty: no announce timer and no notification claim. Wired later, it announces only Updates
// published in the last 7 days (NOTIFY_WINDOW_MS), not every published Update.
param notifyApiBase = ''

// ── Public site access curtain ─────────────────────────────────────────────────────────────────
// Prod runs ungated, so `access-gate-password` is not named in optionalSecretNames above and
// POST /api/gate answers 404. Gating prod means setting the vault secret by hand and naming it
// there, plus the boolean ACCESS_GATE in the `public` config document eagle-api owns.

// Nightly 11:00 UTC, an hour after reconcile. Armed 2026-09-05 after Track prod shipped
// /api/v1/projects/team-members.
param syncTeamsSchedule = '0 0 11 * * *'

// Every 5 min. Polls Track /api/v1/projects so project edits reach the public site the same hour,
// not the next day. Armed 2026-10-16.
param syncProjectsSchedule = '0 */5 * * * *'

// ── PDF title worker ──────────────────────────────────────────────────────────────────────────
// Live since 2026-10-08. Set pdfTitleLive to false for a dry run that lists the work and writes
// nothing. The key is the vault's `pdf-title-worker-api-key`, named in optionalSecretNames
// above; the principal is that key's registry row id (a key id, not the key). Schedule, rows and
// minutes keep main.bicep's defaults, as on test.
param deployPdfTitleWorker = true
param pdfTitleWorkerPrincipals = 'c4e6496061d859df'
param pdfTitleLive = true
// The document-backup account (azure/document-backup.prod.bicepparam). The API refuses every lease
// whose original is not archived there; the container keeps main.bicep's default `originals`.
param backupAccountName = 'eaglebakproduvtikwlcqtpg'
param backupSweepSchedule = '0 */5 * * * *'
param backupSweepFullSchedule = '0 30 3 * * *'

// ── Devbox ────────────────────────────────────────────────────────────────────────────────────
// Same shape as test: dev-access VM on `snet-servers`, a plain landing-zone subnet with its own
// NSG. Public key only, never committed; the workflow sets it from the DEVBOX_SSH_PUBLIC_KEY
// variable on prod-infra, no fallback on purpose.
// Keypair lives in demi-kv-prod (`devbox-ssh-public-key` / `devbox-ssh-private-key`).
param deployDevbox = true
param devboxSubnetId = '/subscriptions/be5924ac-1083-4a1b-be92-7b444882cfd9/resourceGroups/c4b0a8-prod-networking/providers/Microsoft.Network/virtualNetworks/c4b0a8-prod-vwan-spoke/subnets/snet-servers'
param devboxSshPublicKey = readEnvironmentVariable('DEVBOX_SSH_PUBLIC_KEY')

// Entra SSH login for the devbox, off by default; see modules/devbox.bicep
param devboxEnableEntraSsh = false
param devboxEntraSshPrincipalId = ''
