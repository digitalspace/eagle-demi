// Foundry account for the summariser behind `GET /api/search/summary`; retrieval stays BM25 in `demi-search-*`, this account never selects or ranks documents.
// Billed per token, not per hour; `summarize.js` logs token counts on every call because that is the only spend meter.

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

// canadaeast, not the group's canadacentral: canadacentral has no regional Standard deployments (only global-standard, which leaves Canada).
// canadaeast is the only in-country Standard option; the private endpoint still uses the canadacentral PE subnet.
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

    // Mandatory: landing-zone policy `Deny-PublicPaaSEndpoints` rejects the deployment (`RequestDisallowedByPolicy`) if this is Enabled.
    publicNetworkAccess: 'Disabled'

    // Keyless: auth is the user-assigned identity via the role assignment below.
    disableLocalAuth: true

    networkAcls: {
      defaultAction: 'Deny'
    }
  }
}

// `Standard`, not `GlobalStandard`, which would move inference out of Canada; gpt-4.1-mini is the only small chat model with Standard in canadaeast.
// The gpt-5 family needs code changes (`temperature` fixed at 1, `max_completion_tokens`); `summarize.js` sends `temperature: 0` on purpose.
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

// Cognitive Services OpenAI User, not `Cognitive Services User`: with `disableLocalAuth: true` the latter grants nothing and
// inference returns a misleading `401 ... invalid subscription key or wrong API endpoint`.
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

// Fails on every template run (`AccountProvisioningStateInvalid`: the account re-PUT is still Accepted), so create the PE out of band; read the failure as "PE already exists".
// No DNS zone group: policy attaches one. The A-record appears ~10 min after deploy; an earlier DNS check resolves the public address.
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
