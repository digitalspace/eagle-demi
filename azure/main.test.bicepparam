using './main.bicep'

// Test-subscription (staging) environment: c4b0a8-test-rg in c4b0a8-test
// (7897ceb1-9a86-4639-87d7-7f9ff67142b3). Deployed by .github/workflows/infra.yaml: what-if on a
// PR, apply on a push to main once the test-infra variable INFRA_APPLY is true.
// No credential is exported first: every one of them lives in `demi-kv-test` and the app resolves
// it by reference — never committed; this repo is public.

param environmentName = 'test'
param location = 'canadacentral'

// False deploys the application layer only and reads the foundation by name. infra.yaml sets it
// true for its `foundation` input, or when a foundation file changed since the last foundation run.
param deployFoundation = bool(readEnvironmentVariable('DEPLOY_FOUNDATION', 'false'))
param devboxExists = bool(readEnvironmentVariable('DEVBOX_EXISTS', 'false'))

// ── Document intake ───────────────────────────────────────────────────────────────────────────
// The shared private endpoint subnet is full, so the intake endpoint goes on `privateEndpoint`
// (10.46.52.144/28). Created by a foundation run.
param deployDocumentIntake = true
param intakeCapGBPerMonth = 5
param intakeTagReaderRoleId = 'bbcaaf8d-e6fc-4b02-8498-16eacd032918'
param intakePrivateEndpointSubnetId = '/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3/resourceGroups/c4b0a8-test-networking/providers/Microsoft.Network/virtualNetworks/c4b0a8-test-vwan-spoke/subnets/privateEndpoint'
// The documents endpoint has its own subnet too, `snet-demi-pe-test` (10.46.52.0/28), made by hand
// because the shared one is full.
param documentPrivateEndpointSubnetId = '/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3/resourceGroups/c4b0a8-test-networking/providers/Microsoft.Network/virtualNetworks/c4b0a8-test-vwan-spoke/subnets/snet-demi-pe-test'
// eagle-admin uploads from this host PUT straight to the intake account. frontendHostNames joins it.
param intakeUploadOrigins = [
  'test.projects.eao.gov.bc.ca'
]
// Local eagle-admin development (`ng serve`) uploads from here.
param intakeDevOrigins = [
  'http://localhost:4200'
]

// ── Document storage ──────────────────────────────────────────────────────────────────────────
// The documents account takes over from the NRS object store. The backend stays minio until the
// store sync shows two clean full passes; the flip to azure is its own change.
param deployDocumentStorage = true
param documentCapGBPerMonth = 10000
param storageBackend = 'minio'
param storeSyncSchedule = '0 */5 * * * *'
param storeSyncFullSchedule = '0 30 2 * * *'
param deployStoreSyncAlert = true

// ── Extraction job ────────────────────────────────────────────────────────────────────────────
// snet-demi-extract-test (10.46.52.192/27) needs an NSG, delegation to Microsoft.App/environments
// and the openshift-public-endpoint route table. The job deploys once the image digest is set and
// demi-kv-test holds extraction-job-api-key; scripts/infra-preflight.sh turns DEPLOY_EXTRACTION_JOB
// false without it.
param deployExtractionJob = bool(readEnvironmentVariable('DEPLOY_EXTRACTION_JOB', 'true'))
param extractionQueue = 'extract'
param extractSubnetId = '/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3/resourceGroups/c4b0a8-test-networking/providers/Microsoft.Network/virtualNetworks/c4b0a8-test-vwan-spoke/subnets/snet-demi-extract-test'
param extractionJobImage = 'ghcr.io/digitalspace/eagle-demi/extraction-job@sha256:8426f6fb1b749eba368e72985145fc110cdfa89f159de10bf4c232005ab4d800'
// 25 USD in the CAD billing currency. A new budget cannot start in a past month: a first deploy
// after December 2026 sets this to its own month.
param extractionBudgetAmount = 35
param extractionBudgetStartDate = '2026-12-01'

// Direct-to-NRS object store: the test bucket zdspnb, keys at the root, no prefix. eagle-api on
// OpenShift TEST has written here through its nr-object-store-credential secret since the Helm
// move on 2026-02-11, so both apps see the same objects. asnpnn/ozwdez/ is a prod copy in the dev
// bucket, made by the 2026-09-02 backfill, and nothing on test reads it now. A dry run on
// 2026-09-24 found 413 of 61,683 test documents missing from zdspnb: rows copied from prod whose
// objects exist only in that copy. Only the coordinates are here — the credentials are
// `minio-access-key` and `minio-secret-key` in `demi-kv-test` (the test account, nr-epic-tst),
// and no parameter carries either value.
param minioHost = 'nrs.objectstore.gov.bc.ca'
param minioBucketName = 'zdspnb'
param minioKeyPrefix = ''

// The vault holds admin-api-key, track-client-secret, role-sync-client-secret, docling-api-key,
// minio-access-key, minio-secret-key, analytics-shared-header and analytics-audit-header, plus the
// ones named here. No value for any of them passes through this file: they are set once by hand from
// the devbox with `az keyvault secret set` and the app resolves them by reference. Naming one here
// says it has been set: scripts/infra-preflight.sh checks the live vault against this list first.
param optionalSecretNames = [
  'notify-api-key'
  'edge-secret'
  // The password POST /api/gate accepts. Optional because prod runs ungated; named here because
  // test does, and an unnamed one leaves the route answering 404 for everyone.
  'access-gate-password'
  // The secret sync's ServiceAccount tokens. Two, because demi-kv-test is the nonprod vault and
  // serves 6cdc9e-dev as well as 6cdc9e-test — same `dev-` prefix as every dev entry in
  // src/secret-sync/mapping.json.
  'openshift-token-test'
  'dev-openshift-token'
  // The PDF title worker's own key; see the PDF title worker section below.
  'pdf-title-worker-api-key'
  // The Keycloak client secret the Eagle sync-out consumer uses; see the Sync-out section below.
  'eagle-sync-out-client-secret'
  // The edge ban policy JSON; see the Edge ban timer section below.
  'edge-ban-policy'
  // The extraction job's own key: principal extraction-job, demi-service-write.
  'extraction-job-api-key'
  // The Keycloak client secret the CORE mines sync uses; see coreSyncSchedule below.
  'core-client-secret'
  // The two eagle-centre Keycloak clients, demi-centre-read and demi-centre-manage; see the
  // eagle-centre section below. Both are regenerated at Keycloak by hand, never by secret-rotator,
  // so both carry the tag `rotation: manual` in the vault - see docs/centre-keycloak-clients.md.
  'centre-kc-read-secret'
  'centre-kc-manage-secret'
]

// The namespaces demi-secret-sync-test owns. Both nonprod namespaces, and prod is deliberately not
// one of them: the app can only reach what its token opens, and it holds no prod token.
param syncNamespaces = '6cdc9e-dev,6cdc9e-test'

// The map explorer renders the wildfire aggregate. 'nrpti' (NRPTI mines and records) is left out
// until the business approves pulling NRPTI data. 'eao-project-features' and 'pip-consultation-areas'
// are the hosted map layers; prod publishes none of these until the map's prod rollout.
// 'core' is the CORE mines and permits, readable by staff only.
param enrichmentSources = 'wildfire,eao-project-features,pip-consultation-areas,core'

// TEST, not dev. src/seed/sources.js defaults to the eagle-DEV instance when this is unset, so
// leaving it out of the template does not merely lose a setting — it repoints staging's seed at
// dev data with nothing logged.
param eagleApiBase = 'https://eagle-test.apps.silver.devops.gov.bc.ca/api/public'

// OFF IN TEST, both halves. `eagleApiBase` above is eagle-TEST while this environment's corpus was
// seeded from PROD Eagle, so a nightly diff would report the difference between two unrelated
// corpora and alert every night on it. Run it by hand here with EAGLE_API_BASE overridden — see
// README "Reconcile". Prod runs both, where the two sides are the same Eagle.
param reconcileSchedule = ''
param deployReconcileDriftAlert = false

// ── Bulk download ─────────────────────────────────────────────────────────────────────────────
// Test runs it first. The caps (documents, bytes, pending jobs, per day, retention) take the
// defaults in main.bicep — set one here only to override it, so one place holds each number. Naming
// the queue also turns the nightly zip sweep on: api-function-flex.bicep supplies its schedule, so
// bulkCleanupSchedule is set here only to move the hour.
param bulkDownloadsQueue = 'bulk-downloads'
param deployBulkDownloadPoisonAlert = true
// Stays at 1 until the upload path is parallel: the archive waits on one upload connection, so extra
// read buffers only fill and wait (/demi/documents/bulk-download/ "Instance settings").
param bulkFetchConcurrency = 1

// ── Chunk parent-field re-stamping ────────────────────────────────────────────────────────────
// On here. This is the environment eagle-api pushes into, and it is where the inline walk timed
// the 10-second push out on large documents and earned a duplicate push.
param chunkRestampQueue = 'chunk-restamp'

// ── Cosmos RU alert ───────────────────────────────────────────────────────────────────────────
// 3M RU in an hour, ~1.1 CAD at 0.3812 CAD per million (see main.bicep), ~27 a day. Measured
// 2026-08-20 to 2026-09-13: median 256 RU/h, p99 1.4M, and the 2026-09-10 loop ran 4-8M. 3M clears
// the p99 about twice over and sits under the bottom of the loop's range. A heavy legitimate ingest
// hour can cross it too; that email is cheap and the loop it catches is not.
param cosmosRuPerHourAlert = 3000000

// ── Search definition apply ───────────────────────────────────────────────────────────────────
// The queue POST /admin/search-definitions/apply hands the run to. Without it the route answers
// 503 and every index change goes back through the devbox.
param searchDefinitionsQueue = 'search-definitions'

// ── Sync-out to eagle-api ─────────────────────────────────────────────────────────────────────
// Queue on, sync-out to Eagle test on (ENGAGE test to DEMI cutover 2026-10-08). EAGLE_KC_CLIENT_SECRET resolves from
// `eagle-sync-out-client-secret` in demi-kv-test, named in optionalSecretNames above.
param syncOutQueue = 'sync-out'
param syncOutEagleEnabled = true
// Test sends DEMI-native rows to eagle-api; prod stays off.
param syncOutEagleNativeEnabled = true
// Test sends documents to eagle-api; prod stays off.
param syncOutEagleDocumentEnabled = true
// Test sends organizations to eagle-api (409 on a duplicate _id); prod stays off.
param syncOutEagleOrganizationEnabled = true
// Test sends projects to eagle-api (409 on a duplicate _id); prod stays off.
param syncOutEagleProjectEnabled = true
// Test sends updates to eagle-api (409 on a duplicate _id); prod stays off.
param syncOutEagleUpdateEnabled = true
// Test sends notifications to eagle-api (409 on a duplicate _id); prod stays off.
param syncOutEagleNotificationEnabled = true
// Test sends comments to eagle-api (409 on a duplicate _id); prod stays off.
param syncOutEagleCommentEnabled = true
param eagleProtectedApiBase = 'https://eagle-test.apps.silver.devops.gov.bc.ca/api'
param engageApiBase = 'https://epic-engage-web-test.apps.gold.devops.gov.bc.ca/api'
// Eagle List item "Time Limit Imposition", the milestone on every ENGAGE comment period in Eagle test and prod.
param eagleEngageMilestone = '5e152bc0ee4d476b56fa2175'

// ── TWO VALUES A HUMAN FILLS IN, both commented out because a wrong value is worse than none ──
//
// The browser origins allowed to call the API.
//
// `siteConfig.appSettings` is a whole-collection PUT, so whatever stands here is what CORS_ORIGIN
// becomes on the running demi-api-fc-test. An origin missing from this list is an origin whose every
// request fails — and it fails in the browser, not in the deploy. On 2026-08-15 the Front Door
// frontend was published while this named only the old App Service: the app loaded fine and then
// failed /api/config and both /api/search calls with "No 'Access-Control-Allow-Origin' header".
// Nothing in the deploy reported a problem, because nothing in the deploy was wrong.
//
// An ARRAY because a cutover has two frontends at once. It held both from step 5 until step 8; the
// old App Service entry came out when that app was decommissioned. The AFD hostname carries a
// deploy-time hash AND zone code, so it is read from the eagle-search deployment output, never
// composed.
param frontendHostNames = [
  'demi-frontend-test-eaa9cyfydsb0ejet.a02.azurefd.net'
]
//
// Object id (not app id) of the demi-cicd-test user-assigned identity. Without it the identity gets
// no role on the new storage account: `az storage blob upload-batch` 403s, and the static-website
// enable fails before that. Website Contributor covered the App Service publish and covers nothing
// here. Read from `az identity show -g c4b0a8-test-rg -n demi-cicd-test --query principalId`;
// clientId is f24611b4-9592-4547-93d8-0b15dfd4f2c2, which is NOT this value.
param frontendUploaderPrincipalId = '39682a03-8b4c-4b05-84c6-b8e06c0a21a4'

// pe-demi-foundry-test already exists, connection plsc-demi-foundry-test, state Approved. Leaving
// this true re-PUTs it, which loses a race against the account PUT and fails the whole deployment
// — including deploy-api-function-flex, which never runs because it consumes foundry's outputs.
param deployFoundryPrivateEndpoint = false

// Landing-zone subnet in c4b0a8-test-networking, carrying the inbound private endpoints.
param privateEndpointSubnetId = '/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3/resourceGroups/c4b0a8-test-networking/providers/Microsoft.Network/virtualNetworks/c4b0a8-test-vwan-spoke/subnets/c4b0a8-test-cond-ext-pe-subnet'

// The Flex app's own subnet, delegated to `Microsoft.App/environments` with an NSG attached (both
// demanded by policy). The private-endpoint subnet above cannot host it.
param apiFlexSubnetId = '/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3/resourceGroups/c4b0a8-test-networking/providers/Microsoft.Network/virtualNetworks/c4b0a8-test-vwan-spoke/subnets/snet-demi-func-fc1-test'

// One address: a second mailbox of the same person only doubles every alert. Replace with a team
// destination when there is one.
param contactEmails = [
  'Daniel.T.Truong@gov.bc.ca'
]

// React test site on its custom domain; passes the default LINK_ALLOWED_HOSTS (gov.bc.ca).
param linkBaseUrl = 'https://test.projects.eao.gov.bc.ca'

// azp values: frontend client id + eagle-admin-console; measured against realm eao-epic.
// The frontend signs in as eagle-admin-console — this file sets no keycloakClientId, so the API
// takes main.bicep's 'eagle-admin-console' default, and frontend/public/env.js names the same id.
// eagle-agent-test is the service-account client the test agent uses to call the API.
param allowedClients = 'eagle-admin-console,eagle-agent-test'

// eagle-centre settings.
param deployCentreData = true
param centreEnabled = true
param centreClients = 'eagle-admin-console,eagle-agent-test'
param centreAudiences = 'epic-centre'
// Keycloak user ids (token sub) of test users eagle-agent-test-staff, eagle-agent-test-plain and eagle-agent-test-nomap.
param centreLocalUsers = 'f8fb05eb-293b-408d-a2eb-b73851cdfcc8,b60d1a25-6386-4a5c-bb3c-263a81ff95aa,9520a5c0-cbd8-4184-a6ac-eff80540f67f'
// Front Door host from eagle-edge's edgeEndpointHostNames output.
var centreTestSite = 'https://eagle-centre-test-cubshzbydzescra2.a02.azurefd.net'
param centreWebUrl = centreTestSite
// Each client id stays empty until its client exists and its secret is in demi-kv-test.
param centreKcReadClientId = 'demi-centre-read'
param centreKcManageClientId = 'demi-centre-manage'
param centreDstEmail = ''
// Empty until the Submit test API host is known.
param centreSubmitApiUrl = ''
param centreSslCheckSchedule = '0 0 13 * * *'
param centreSslRecipients = ''

// ── Map ───────────────────────────────────────────────────────────────────────────────────────
// The map front end is eagle-centre. The build and import jobs deploy once the image digest is set; a
// job's first apply stops at its identity's grants until scripts/bootstrap-infra.sh is rerun.
param deployMap = true
param mapScanCapGBPerMonth = 5
// The privateEndpoint subnet the intake endpoint uses is full too.
param mapPrivateEndpointSubnetId = '/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3/resourceGroups/c4b0a8-test-networking/providers/Microsoft.Network/virtualNetworks/c4b0a8-test-vwan-spoke/subnets/snet-demi-pe-test'
// localhost is the eagle-centre dev server.
param mapFrontendOrigins = [
  centreTestSite
  'http://localhost:4200'
]
param mapBuildJobImage = 'ghcr.io/digitalspace/eagle-demi/map-build-job@sha256:800ec9e1fcbfd48fbd78de797473c0b3e98fc8b94434cb49655aa857b9cc059c'

// The test realm's eagle-admin-console client has an audience mapper for demi-api (measured
// 2026-10-16: aud is ["demi-api","epictrack-web","account"]). Prod has the same mapper.
param ssoAudience = 'demi-api'

// Egress addresses of proxies we run in front of APIM. None runs on test, so the list is empty
// and the APIM-asserted address is the caller.
param trustedProxyIps = ''

// eagle-edge stamps the vault's `edge-secret` (optionalSecretNames); the rotator below rotates both.

// `log` while the list of callers that skip Front Door is measured (AppTraces, evt 'request' property edgeGate).
param edgeGate = 'log'

// Edge ban timer (api/index.js `edgeBan`), in write mode on test. edgeLogWorkspaceId = the
// eagle-logs-test workspace, edgeBanRuleId = the rulesdemidocs/banauto rule. The policy is set by hand
// from the devbox with `az keyvault secret set --vault-name demi-kv-test --name edge-ban-policy --file <policy.json>`;
// it is named in optionalSecretNames above.
param edgeBanMode = 'write'
param edgeLogWorkspaceId = '0012cdde-c428-4b7f-9bcb-8e55ec9c35c7'
param edgeBanRuleId = '/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3/resourcegroups/c4b0a8-test-rg/providers/Microsoft.Cdn/profiles/eagle-edge-test/rulesets/rulesdemidocs/rules/banauto'

// Secret rotator (modules/secret-rotator.bicep). Rule ids = the stampedgesecret rule in each
// eagle-edge-test rule set, the one that stamps X-Edge-Secret.
param rotatorTargets = 'edge-secret:frontdoor:demi-edge,apim-gateway-secret:apim:demi-gateway,analytics-shared-header:apim:analytics,analytics-audit-header:apim:none'
param rotatorRenew = true
param rotatorEdgeRuleIds = '/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3/resourceGroups/c4b0a8-test-rg/providers/Microsoft.Cdn/profiles/eagle-edge-test/ruleSets/rulesdemi/rules/stampedgesecret,/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3/resourceGroups/c4b0a8-test-rg/providers/Microsoft.Cdn/profiles/eagle-edge-test/ruleSets/rulesapi/rules/stampedgesecret,/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3/resourceGroups/c4b0a8-test-rg/providers/Microsoft.Cdn/profiles/eagle-edge-test/ruleSets/rulesdemidocs/rules/stampedgesecret'
param rotatorProbeDemiUrl = 'https://test.projects.eao.gov.bc.ca/demi/api/health/trust'
param rotatorProbeAnalyticsUrl = 'https://test.projects.eao.gov.bc.ca/analytics/events'

// ── Track team sync ───────────────────────────────────────────────────────────────────────────
// The nightly job that mints `project:<id>` realm roles from Track's team-members endpoint.
// Both client secrets are vault-only (`track-client-secret`, `role-sync-client-secret`).
param trackApiBase = 'https://epictrack-api-c8b80a-test.apps.gold.devops.gov.bc.ca'
param trackClientId = 'demi-track-reader'
// On in test to prove the works[] mirror before prod turns it on.
param trackWorksSync = true
// Writes fill `works`; reads derive phase and milestone fields from it.
param worksWrite = true
param worksRead = true
param worksReadSources = 'track'
// On in test to prove the assessment dating before prod turns it on.
param assessmentPass = true
param roleSyncClientId = 'demi-role-sync'

// ── eagle-notify ──────────────────────────────────────────────────────────────────────────────
// Where a published Update is announced. The key is the vault's `notify-api-key`, named in
// optionalSecretNames above.
param notifyApiBase = 'https://notify-api-fc-test.azurewebsites.net'
// linkBaseUrl on test is the React site, which serves /updates/:id.
param notifyUpdateReaderLinks = true

// ── Public site access curtain ─────────────────────────────────────────────────────────────────
// The password POST /api/gate accepts is the vault's `access-gate-password`, named in
// optionalSecretNames above. Whether the SITE shows the gate is the boolean ACCESS_GATE in the
// `public` config document, which eagle-api owns — set both or neither.

// Nightly 10:00 UTC. Armed 2026-09-02 after the first live run against epictrack-api-c8b80a-test.
param syncTeamsSchedule = '0 0 10 * * *'

// Every 5 min. Polls Track /api/v1/projects so project edits reach the public site the same hour,
// not the next day. Armed 2026-10-16.
param syncProjectsSchedule = '0 */5 * * * *'

// Off until the business approves NRPTI data; to turn on, set '0 30 10 * * *' (daily 10:30 UTC)
// and add 'nrpti' to enrichmentSources. Test only: prod has no NRPTI containers.
param nrptiSyncSchedule = ''

// Daily 10:45 UTC. Writes only while enrichmentSources lists 'core'. Test only: prod has no mines container.
param coreSyncSchedule = '0 45 10 * * *'

// ── PDF title worker ──────────────────────────────────────────────────────────────────────────
// Test only. pdfTitleLive true: the worker writes titles into test originals; set false to list work and write nothing.
// The key is the vault's `pdf-title-worker-api-key`, named in optionalSecretNames above; the
// principal is that key's registry row id (a key id, not the key). Schedule, rows and minutes keep
// main.bicep's defaults.
param deployPdfTitleWorker = true
param pdfTitleWorkerPrincipals = '9cc56554c70afc46'
param pdfTitleLive = true
// The document-backup account (azure/document-backup.test.bicepparam). The API refuses every lease
// whose original is not archived there; the container keeps main.bicep's default `originals`.
param backupAccountName = 'eaglebaktestvymaysch2agd'
param backupSweepSchedule = '0 */5 * * * *'
param backupSweepFullSchedule = '0 30 3 * * *'

// APIM Consumption in front of demi-api-fc-test. Test only — prod stays off until this proves out.
// The gateway secret is created out of band before this deploy, through the ARM control plane —
// the data plane is Forbidden on this private-endpoint-only vault, and policy demands
// contentType/expiry on a data-plane write:
//   az rest --method PUT --url "https://management.azure.com/subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.KeyVault/vaults/<vault>/secrets/apim-gateway-secret?api-version=2023-07-01" --body '{"properties":{"value":"<random>"}}'
param deployApim = true

// ── eagle-analytics ───────────────────────────────────────────────────────────────────────────
// Filled in from the eagle-analytics deployment's outputs; none is composed — a Function App host
// name can carry a regional suffix, and the DCR endpoint and immutable ID are Azure-generated:
//   analyticsBackendUrl          <- apiHostName, prefixed https://
//   analyticsDcrEndpoint         <- eventsDcrEndpoint
//   analyticsDcrImmutableId      <- eventsDcrImmutableId
//   analyticsWorkspaceCustomerId <- analyticsWorkspaceCustomerId
// The first publishes /analytics on demi-apim-test; the DCR pair moves audit rows to EagleAudit_CL;
// the workspace GUID makes GET /admin/audit read those rows beside the old DemiAudit_CL ones.
param analyticsBackendUrl = 'https://analytics-api-fc-test.azurewebsites.net'
param analyticsDcrEndpoint = 'https://analytics-dcr-test-akm7-canadacentral.logs.z1.ingest.monitor.azure.com'
param analyticsDcrImmutableId = 'dcr-f14d018cfbcf4b59945cbfeb0ce09a2e'
param analyticsWorkspaceCustomerId = '3d9b7393-bec2-4f06-bb5f-87887b72c4ef'
// eagle-centre calls the query and dashboard routes with a Keycloak bearer. localhost is the
// eagle-centre dev server.
param analyticsBrowserOrigins = [
  centreTestSite
  'http://localhost:4200'
]
// Submit; Compliance, Conditions and Track on the shared host; Track's own host; Engage (two hosts).
param centreIngestOrigins = [
  'https://test.submit.eao.gov.bc.ca'
  'https://eao-test.apps.gold.devops.gov.bc.ca'
  'https://epictrack-web-c8b80a-test.apps.gold.devops.gov.bc.ca'
  'https://epic-engage-web-test.apps.gold.devops.gov.bc.ca'
  'https://test.engage.eao.gov.bc.ca'
]
// The two header values are not parameters: APIM reads them from `demi-kv-test` as
// analytics-shared-header and analytics-audit-header. eagle-analytics reads the same two secrets as
// APIM_SHARED_HEADER_VALUE and AUDIT_SHARED_HEADER_VALUE, so a rotation is one new secret version
// and a recycle on each side rather than a redeploy of two repositories.

// The dev-access VM, on `snet-servers` — a plain landing-zone subnet with its own NSG, not one of
// the delegated ones above. The key is a PUBLIC key and never committed; nothing SSHes in, so a
// throwaway is fine. No fallback, same rule as the six above: an empty value here would reach
// Microsoft.Compute, which refuses a Linux VM with `disablePasswordAuthentication` and no key —
// failing the whole infra apply midway instead of failing the build. The workflow sets it from
// the DEVBOX_SSH_PUBLIC_KEY variable on the infra environment.
param deployDevbox = true
param devboxSubnetId = '/subscriptions/7897ceb1-9a86-4639-87d7-7f9ff67142b3/resourceGroups/c4b0a8-test-networking/providers/Microsoft.Network/virtualNetworks/c4b0a8-test-vwan-spoke/subnets/snet-servers'
param devboxSshPublicKey = readEnvironmentVariable('DEVBOX_SSH_PUBLIC_KEY')

// Entra SSH login for the devbox, off by default; see modules/devbox.bicep
param devboxEnableEntraSsh = false
param devboxEntraSshPrincipalId = ''

// Pinned to the live budget period — an existing budget rejects startDate updates.
param budgetStartDate = '2026-08-01'

// Monthly anomaly guard, CAD. Run rate about 20 CAD a day (about 600 a month, measured 2026-11-23). The 80% alert sits above the run rate.
param budgetAmount = 800

// Same probe as prod, test-shaped: monitors the real user path and its executions keep one
// Flex instance warm — cheaper than alwaysReady and doubles as monitoring.
param availabilityUrl = 'https://test.projects.eao.gov.bc.ca/demi-search/search?dataset=Document&keywords=assessment&pageSize=1'

// Turns the two id-only indexes on (PR #381, PUT by hand per azure/search/README.md). Empty
// falls back to Cosmos CONTAINS.
param searchIndexActivities = 'activities'
param searchIndexProjectNotifications = 'project-notifications'

