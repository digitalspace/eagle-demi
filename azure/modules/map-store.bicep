// Map blob account: deliveries, kept sources, build outputs, staff tile archives and imports. Only
// `incoming` is scanned by Defender on upload; demi-intake-<env> moves unclean files to `quarantine`.

@description('Location for the map resources')
param location string = resourceGroup().location

@description('Environment name (e.g. dev, test, prod)')
param environmentName string

@description('Default resource tags')
param tags object

@description('Storage account name, 3-24 lowercase alphanumeric. main.bicep owns it because the API app settings need it in runs that skip this module.')
param storageAccountName string

@description('Principal id of demi-identity-<env>, the identity the API runs as')
param apiPrincipalId string

@description('Malware scanning cap in GB per month. Scanning stops for the rest of the month when it is reached.')
@minValue(1)
param capGBPerMonth int

@description('Browser origins of the map front end, full origins with scheme, e.g. https://<eagle-centre host>')
param allowedOrigins array = []

@description('Resource id of the subnet for the private endpoint. Empty disables it.')
param peSubnetId string = ''

@description('Resource id of the Log Analytics workspace the API logs to')
param logsWorkspaceId string

@description('Resource id of demi-alerts-<env>')
param actionGroupId string

@description('Id of the custom role eagle-demi-intake-tag-read-<env>, which holds only blobs/tags/read. scripts/bootstrap-infra.sh creates it.')
@minLength(36)
@maxLength(36)
param tagReaderRoleId string

// Exported so main.bicep can hand the build job its containers on runs that skip this module.
@export()
var mapContainers = {
  incoming: 'incoming'
  quarantine: 'quarantine'
  sources: 'sources'
  builds: 'builds'
  tiles: 'tiles'
  imports: 'imports'
}
// Defender's own casing; the API condition matches the key case-sensitively.
var scanResultTag = 'Malware Scanning scan result'
var privateEndpointName = 'eagle-map-pe-${environmentName}'
var retentionDays = 14
var buildsExpiryDays = 30

var blobDataContributorRoleId = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
var blobDelegatorRoleId = 'db58b8e5-c6ad-4a2a-8342-4190687cbf4a'

resource mapStorage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageAccountName
  location: location
  tags: tags
  sku: {
    name: 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    accessTier: 'Hot'
    supportsHttpsTrafficOnly: true
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    // Staff browsers read tiles and PUT uploads by user-delegation SAS on the public endpoint; the API
    // app reaches the private endpoint.
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      bypass: 'AzureServices'
      defaultAction: 'Allow'
    }
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: mapStorage
  name: 'default'
  properties: {
    deleteRetentionPolicy: {
      enabled: true
      days: retentionDays
      allowPermanentDelete: false
    }
    containerDeleteRetentionPolicy: {
      enabled: true
      days: retentionDays
    }
    cors: {
      corsRules: empty(allowedOrigins) ? [] : [
        // Range reads of the PMTiles archives.
        {
          allowedOrigins: allowedOrigins
          allowedMethods: [ 'GET', 'HEAD', 'OPTIONS' ]
          allowedHeaders: [ 'range', 'if-match' ]
          exposedHeaders: [ 'range', 'accept-ranges', 'etag', 'content-length', 'content-range' ]
          maxAgeInSeconds: 3600
        }
        // Uploads into `incoming`, headers as on the intake account.
        {
          allowedOrigins: allowedOrigins
          allowedMethods: [ 'PUT', 'OPTIONS' ]
          allowedHeaders: [ 'content-type', 'x-ms-blob-type', 'x-ms-version', 'x-ms-client-request-id', 'x-ms-blob-content-type' ]
          exposedHeaders: [ 'x-ms-request-id', 'etag' ]
          maxAgeInSeconds: 3600
        }
      ]
    }
  }
}

resource containers 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = [for c in items(mapContainers): {
  parent: blobService
  name: c.value
  properties: {
    publicAccess: 'None'
  }
}]

// `sources` has no rule: every accepted delivery is kept. Build outputs can be rebuilt.
resource lifecycle 'Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01' = {
  parent: mapStorage
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          name: 'builds-expiry'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: {
              blobTypes: [ 'blockBlob' ]
              prefixMatch: [ '${mapContainers.builds}/' ]
            }
            actions: {
              baseBlob: {
                delete: {
                  daysAfterModificationGreaterThan: buildsExpiryDays
                }
              }
            }
          }
        }
      ]
    }
  }
}

// Only `incoming` is scanned, so only uploads count against the cap.
resource defenderForStorage 'Microsoft.Security/defenderForStorageSettings@2025-06-01' = {
  name: 'current'
  scope: mapStorage
  properties: {
    isEnabled: true
    overrideSubscriptionLevelSettings: true
    malwareScanning: {
      onUpload: {
        isEnabled: true
        capGBPerMonth: capGBPerMonth
        filters: {
          excludeBlobsWithPrefix: [
            mapContainers.quarantine
            mapContainers.sources
            mapContainers.builds
            mapContainers.tiles
            mapContainers.imports
          ]
          // 2 GB. Larger files are not scanned, so the settle step fails them.
          excludeBlobsLargerThan: 2147483648
        }
      }
      blobScanResultsOptions: 'BlobIndexTags'
    }
    sensitiveDataDiscovery: {
      isEnabled: false
    }
  }
}

// ── Data-plane RBAC ─────────────────────────────────────────────────────────────────────────────

var blobsAction = 'Microsoft.Storage/storageAccounts/blobServices/containers/blobs'
var containerNameAttr = '@Resource[Microsoft.Storage/storageAccounts/blobServices/containers:name]'

// Blob reads (not lists) in `incoming` only once Defender tagged the blob clean; no write or delete in
// `quarantine`; no delete in `sources`, where every accepted delivery is kept.
var apiCondition = join([
  '('
  ' ('
  '  !(ActionMatches{\'${blobsAction}/read\'} AND NOT SubOperationMatches{\'Blob.List\'})'
  ' )'
  ' OR'
  ' ('
  '  ${containerNameAttr} StringNotEquals \'${mapContainers.incoming}\''
  ' )'
  ' OR'
  ' ('
  '  @Resource[${blobsAction}/tags:${scanResultTag}<$key_case_sensitive$>] StringEquals \'No threats found\''
  ' )'
  ')'
  'AND'
  '('
  ' ('
  '  !(ActionMatches{\'${blobsAction}/write\'})'
  '  AND'
  '  !(ActionMatches{\'${blobsAction}/add/action\'})'
  '  AND'
  '  !(ActionMatches{\'${blobsAction}/delete\'})'
  ' )'
  ' OR'
  ' ('
  '  ${containerNameAttr} StringNotEquals \'${mapContainers.quarantine}\''
  ' )'
  ')'
  'AND'
  '('
  ' ('
  '  !(ActionMatches{\'${blobsAction}/delete\'})'
  ' )'
  ' OR'
  ' ('
  '  ${containerNameAttr} StringNotEquals \'${mapContainers.sources}\''
  ' )'
  ')'
], '\n')

// Moving an unclean file is its only change here: copy into quarantine, delete from incoming.
var intakeCondition = join([
  '('
  ' ('
  '  !(ActionMatches{\'${blobsAction}/write\'})'
  '  AND'
  '  !(ActionMatches{\'${blobsAction}/add/action\'})'
  ' )'
  ' OR'
  ' ('
  '  ${containerNameAttr} StringEquals \'${mapContainers.quarantine}\''
  ' )'
  ')'
  'AND'
  '('
  ' ('
  '  !(ActionMatches{\'${blobsAction}/delete\'})'
  ' )'
  ' OR'
  ' ('
  '  ${containerNameAttr} StringEquals \'${mapContainers.incoming}\''
  ' )'
  ')'
], '\n')

resource apiBlobContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: mapStorage
  name: guid(mapStorage.id, apiPrincipalId, blobDataContributorRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobDataContributorRoleId)
    principalId: apiPrincipalId
    principalType: 'ServicePrincipal'
    condition: apiCondition
    conditionVersion: '2.0'
  }
}

// Signs tile read links, upload links into `incoming` and the release copy's source.
resource apiBlobDelegator 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: mapStorage
  name: guid(mapStorage.id, apiPrincipalId, blobDelegatorRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobDelegatorRoleId)
    principalId: apiPrincipalId
    principalType: 'ServicePrincipal'
  }
}

// document-intake.bicep creates it; the same identity moves unclean files on both scanned accounts.
resource intakeIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
  name: 'demi-intake-${environmentName}'
}

resource intakeBlobContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: mapStorage
  name: guid(mapStorage.id, intakeIdentity.id, blobDataContributorRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobDataContributorRoleId)
    principalId: intakeIdentity.properties.principalId
    principalType: 'ServicePrincipal'
    condition: intakeCondition
    conditionVersion: '2.0'
  }
}

// By name, so the grant cannot follow a reordered container list.
resource incomingContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' existing = {
  parent: blobService
  name: mapContainers.incoming
}

resource intakeTagReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: incomingContainer
  name: guid(incomingContainer.id, intakeIdentity.id, tagReaderRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', tagReaderRoleId)
    principalId: intakeIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [ containers ]
}

resource intakeBlobDelegator 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: mapStorage
  name: guid(mapStorage.id, intakeIdentity.id, blobDelegatorRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobDelegatorRoleId)
    principalId: intakeIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// ── Private networking ──────────────────────────────────────────────────────────────────────────
// No DNS zone group: landing-zone policy attaches it.

resource privateEndpoint 'Microsoft.Network/privateEndpoints@2023-09-01' = if (!empty(peSubnetId)) {
  name: privateEndpointName
  location: location
  tags: tags
  properties: {
    subnet: {
      id: peSubnetId
    }
    privateLinkServiceConnections: [
      {
        name: '${privateEndpointName}-conn'
        properties: {
          privateLinkServiceId: mapStorage.id
          groupIds: ['blob']
        }
      }
    ]
  }
}

// ── Scan cap alert ──────────────────────────────────────────────────────────────────────────────

// mapSettle logs the month-to-date scanned total; the cap comes from here, so the app needs no copy.
var capAlertPercent = 80
var capBytes = capGBPerMonth * 1073741824

resource capAlert 'Microsoft.Insights/scheduledQueryRules@2022-06-15' = {
  name: 'eagle-map-scan-cap-${capAlertPercent}-${environmentName}'
  location: location
  tags: tags
  kind: 'LogAlert'
  properties: {
    displayName: 'DEMI map malware scanning at ${capAlertPercent}% of the monthly cap'
    description: 'Defender for Storage has scanned ${capAlertPercent}% of the ${capGBPerMonth} GB monthly cap on ${storageAccountName}. At 100% scanning stops until the month ends and map uploads fail at settle. Raise mapScanCapGBPerMonth and rerun infra to recover.'
    severity: 2
    enabled: true
    scopes: [ logsWorkspaceId ]
    evaluationFrequency: 'PT1H'
    windowSize: 'P1D'
    criteria: {
      allOf: [
        {
          query: 'AppTraces | where Message contains "[map-settle] month-to-date scannedBytes=" | top 1 by TimeGenerated desc | extend scannedBytes = tolong(extract("scannedBytes=([0-9]+)", 1, Message)) | where scannedBytes * 100 >= ${capBytes} * ${capAlertPercent}'
          timeAggregation: 'Count'
          operator: 'GreaterThan'
          threshold: 0
          failingPeriods: {
            numberOfEvaluationPeriods: 1
            minFailingPeriodsToAlert: 1
          }
        }
      ]
    }
    autoMitigate: true
    actions: {
      actionGroups: [ actionGroupId ]
    }
  }
}

output storageAccountName string = mapStorage.name
