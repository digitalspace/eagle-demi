// Microsoft Foundry account — the summariser behind `GET /api/search/summary`.
//
// Step 5 of the search pipeline and the only step that touches a model. Retrieval stays classic
// lexical BM25 in `demi-search-*`: this account never selects documents, never re-ranks and never
// rewrites a query. Delete it and search still works; only the summary panel disappears. Full
// decision, rejected alternatives and limitations: wiki ADR-006.
//
// COST IS PER TOKEN, NOT PER HOUR. Unlike AI Search Basic — a fixed ~$75-81/mo whether queried or
// idle — this account bills only what is asked of it. Measured on the live dev deployment
// 2026-08-05: 2,835 prompt / 124 completion tokens, ~11 s end to end. Priced against the canadaeast
// `gpt 4.1 mini Inp/Outp regnl` retail meters (0.70 / 2.70 CAD per 1M) that is **~0.0023 CAD a
// query**, so ~2.32 CAD/mo at a thousand queries. CAD because this subscription bills in CAD, like
// every other cost figure here. The tokens and latency are measured; the dollar figure is derived
// from list rates and is an estimate. An earlier revision of this comment said $0.00050, which
// priced gpt-4o-mini in USD rather than the gpt-4.1-mini actually deployed below. The bill scales
// with query volume, which is why the endpoint is privileged-only in v1 and why `summarize.js` logs
// prompt/completion tokens on every call: without that meter the budget question is unanswerable.
//
// This module used to carry a banner saying the BC Gov AI Services Hub gates provisioning here and
// that a request had to be filed first. That was wrong, and it was inferred rather than checked.
// https://bcgov.github.io/ai-hub-tracking/ documents OIDC trust setup and GitHub workflows — it is a
// platform offering with no project inventory and no approval queue. Three Azure OpenAI accounts
// already exist across the EPIC subscriptions, created directly by named individuals:
// `ai-epic-poc-east` (test, 2025-06-19), `c4b0a8-dev-cond-ext-oai` (dev, 2026-03-04) and
// `ai-condition-extractor-prod` (prod, 2026-06-01). `demi-search-dev` was created the same way.
// Nothing gates this deployment.

@description('Location for the Foundry account. See the canadaeast note below — this is deliberately NOT the resource group location.')
param location string = 'canadaeast'

@description('Environment name (e.g. dev, test, prod)')
param environmentName string

@description('Default resource tags')
param tags object

@description('Principal ID of the user-assigned managed identity the API authenticates as')
param identityPrincipalId string

@description('Subnet ID for the inbound private endpoint. Required in this landing zone — public network access is denied by policy.')
param peSubnetId string = ''

@description('Region of the PE subnet. A private endpoint lives with its SUBNET, not with the resource it targets — this is canadacentral while the account is canadaeast.')
param peLocation string = resourceGroup().location

// No default: main.bicep owns the name, because the API's FOUNDRY_DEPLOYMENT setting has to be
// right in a run that deploys no account to read it back from.
@description('Model to deploy. A small chat model: the job is compressing eight retrieved chunks into three sentences, not open-ended reasoning. See the Standard-SKU note above the deployment resource before changing it.')
param modelName string

@description('Model version. Pinned rather than floating, so a summary that regresses is attributable to a deliberate change.')
param modelVersion string = '2025-04-14'

@description('Tokens-per-minute, in thousands. The hard ceiling on spend and the reason a runaway loop cannot produce a surprise bill.')
param capacity int = 10

// WHY canadaeast, when every other resource in this group is canadacentral.
//
// canadacentral has NO Standard (regional) pay-per-token deployments — only `global-standard`,
// which routes inference to any Microsoft region worldwide. For BC Gov data that is a residency
// decision, not a performance one. canadaeast is the only Standard option in the Canada geography,
// so it is the only way to keep inference in-country.
//
// Private endpoints work cross-region, so the PE below still lands on the canadacentral PE subnet
// and the API reaches this account over the existing VNet. Nothing else has to move.
var foundryName = 'demi-foundry-${environmentName}'

resource foundry 'Microsoft.CognitiveServices/accounts@2025-06-01' = {
  name: foundryName
  location: location
  tags: tags
  kind: 'AIServices'
  sku: {
    name: 'S0'
  }
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    // Required for token-based auth to work at all: the data-plane URL is derived from it.
    customSubDomainName: foundryName

    // MANDATORY. The landing-zone policy `Deny-PublicPaaSEndpoints` rejects the deployment outright
    // with `RequestDisallowedByPolicy` if this is Enabled — the resource is never created, so the
    // failure arrives before anything exists to inspect.
    publicNetworkAccess: 'Disabled'

    // Keyless, exactly like Cosmos and AI Search. There is no key to rotate, to leak into app
    // settings, or to commit to a public repo by accident. Auth is the user-assigned identity via
    // the role assignment below.
    disableLocalAuth: true

    networkAcls: {
      defaultAction: 'Deny'
    }
  }
}

// The model deployment. `Standard` — see the canadaeast note above; `GlobalStandard` would defeat
// the reason this account is in canadaeast at all.
//
// WHY `gpt-4.1-mini` AND NOT A NEWER MINI. `az cognitiveservices model list -l canadaeast` on
// 2026-08-05: gpt-4.1-mini (2025-04-14) is the ONLY small chat model offering `Standard` there.
// gpt-5-mini, gpt-5.4-mini, gpt-4o-mini and o4-mini are all GlobalStandard-only, so deploying any
// of them here fails outright against the SKU below — and switching this module to GlobalStandard
// to make one fit would move inference out of the country, which is the whole reason for canadaeast.
//
// The gpt-5 family is also a CODE change, not a parameter: it rejects any `temperature` other than
// 1 and takes `max_completion_tokens` rather than `max_tokens`. `src/ai/summarize.js:190-191` sends
// `temperature: 0` and `max_tokens` deliberately — the summariser is compression, not composition,
// and two identical searches returning two different summaries reads as a bug.
resource deployment 'Microsoft.CognitiveServices/accounts/deployments@2025-06-01' = {
  parent: foundry
  name: modelName
  sku: {
    name: 'Standard'
    capacity: capacity
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: modelName
      version: modelVersion
    }
    // Service defaults, stated so what-if shows no difference.
    raiPolicyName: 'Microsoft.DefaultV2'
    versionUpgradeOption: 'OnceNewDefaultVersionAvailable'
  }
}

// Cognitive Services OpenAI User — the role that actually permits inference. It can call chat
// completions on a deployment and nothing else: it cannot create, modify or delete deployments, so
// a compromised API instance cannot provision itself a larger model.
//
// This was `Cognitive Services User` (a97b65f3-…) and that is NOT the OpenAI data-plane role. It
// governs the account and its keys, so with `disableLocalAuth: true` it grants effectively nothing
// here. The failure is silent and misleading: the request reaches the account over the private
// endpoint and comes back `401 Access denied due to invalid subscription key or wrong API
// endpoint`, which reads as a networking or endpoint problem rather than a missing role. Measured
// 2026-08-05 — swapping to this role turned the same request into a summary with no other change.
var cognitiveServicesOpenAiUser = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd'
)

resource identityRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: foundry
  name: guid(foundry.id, identityPrincipalId, cognitiveServicesOpenAiUser)
  properties: {
    roleDefinitionId: cognitiveServicesOpenAiUser
    principalId: identityPrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Inbound private endpoint — the only route to the data plane now that public access is denied.
//
// No DNS zone group here, for the same reason as `ai-search.bicep`: this landing zone attaches one
// by POLICY (`deployedByPolicy`) from a central DNS subscription this one cannot read. Declaring
// our own would create a second, competing record set.
//
// The A-record appears roughly TEN MINUTES after the deployment returns. A DNS check before then
// resolves the public address and looks exactly like a missing zone — it is not. Wait, then retest.
//
// THIS RESOURCE FAILS ON EVERY RUN OF THIS TEMPLATE, and the error names the wrong resource:
// `AccountProvisioningStateInvalid … Account demi-foundry-dev in state Accepted`. Every deployment
// re-PUTs the account, that PUT is async and returns before the account settles, and a private
// endpoint cannot attach to a target mid-update. ARM ordering does not fix it — the account
// operation is already reported Succeeded when the PE is attempted. Observed on the first-ever
// deploy and on two clean re-runs, 2026-08-05.
//
// So the PE is created out of band and this block is here to describe it, not to deploy it:
//
//   az network private-endpoint create -g <rg> -n pe-demi-foundry-dev -l canadacentral \
//     --subnet <peSubnetId> --private-connection-resource-id <account id> \
//     --group-id account --connection-name plsc-demi-foundry-dev
//
// Read a failure here as "the PE already exists", check it, and move on. The account, the model
// deployment and the role assignment all succeed on the same run.
// NOTE the location: `peLocation`, not `location`. A private endpoint is a NIC in the subnet, so it
// must be created in the subnet's region — canadacentral — even though the account it fronts lives
// in canadaeast. Using `location` here fails deployment outright.
resource foundryPrivateEndpoint 'Microsoft.Network/privateEndpoints@2023-11-01' = if (!empty(peSubnetId)) {
  name: 'pe-${foundryName}'
  location: peLocation
  tags: tags
  properties: {
    subnet: {
      id: peSubnetId
    }
    privateLinkServiceConnections: [
      {
        name: 'plsc-${foundryName}'
        properties: {
          privateLinkServiceId: foundry.id
          groupIds: [
            'account'
          ]
        }
      }
    ]
  }
}

output foundryName string = foundry.name
output foundryEndpoint string = foundry.properties.endpoint
output foundryId string = foundry.id
output deploymentName string = deployment.name
