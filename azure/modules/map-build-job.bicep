// Map job: one execution per queue message, in build or import mode. Own identity, granted per container
// and per queue, no Key Vault access and no API key; it hands results to the API on a queue.

@description('Location for the job resources')
param location string = resourceGroup().location

@description('Environment name (e.g. dev, test, prod)')
param environmentName string

@description('Default resource tags')
param tags object

@description('Name of the job and of its identity, e.g. eagle-map-build-<env>')
param name string

@description('MAP_JOB_MODE the image runs in')
@allowed([ 'build', 'import' ])
param jobMode string

@description('Resource id of an existing map Container Apps environment. Empty creates eagle-map-env-<env>.')
param environmentId string = ''

@description('Container image of the job, pinned by digest (ghcr.io/...@sha256:...)')
param image string

@description('Storage account holding the queues (the API Flex host account)')
param queueAccountName string

@description('Queue the job scales on and receives from')
param queueName string

@description('Queue the job moves a message to after its third dequeue')
param poisonQueueName string

@description('Queue the job hands its result to the API on')
param sendQueueName string

@description('Map blob account name')
param storageAccountName string

@description('Containers on the map account the job reads')
param readContainers array

@description('Containers on the map account the job reads and writes')
param writeContainers array

@description('Resource id of the Log Analytics workspace the job logs to')
param logsWorkspaceId string

@description('Resource id of demi-alerts-<env>')
param actionGroupId string

@description('Application Insights connection string. Required: the poison alert reads the job\'s traces from it.')
param appInsightsConnectionString string

var environmentResourceName = 'eagle-map-env-${environmentName}'
var createEnvironment = empty(environmentId)
// map-build/job.py to_poison logs this in both modes, so the alert also filters on the job's role name.
var poisonLogText = '[map-build] poison'
// map-build/job.py hides a dequeued message this long; a replica must end first, or the message is
// handed to a second execution mid-run.
var visibilityTimeoutSeconds = 3600
var replicaTimeoutSeconds = visibilityTimeoutSeconds - 300

var queueDataContributorRoleId = '974c5e8b-45b9-4653-ba55-5f855dd0fb88'
var queueDataMessageSenderRoleId = 'c6a89b2d-59bc-44d0-9896-0f6e12d7b80a'
var blobDataReaderRoleId = '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1'
var blobDataContributorRoleId = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'

var receiveQueues = [queueName, poisonQueueName]

resource mapJobIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: name
  location: location
  tags: tags
}

resource queueAccount 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: queueAccountName
}

resource queueService 'Microsoft.Storage/storageAccounts/queueServices@2023-05-01' existing = {
  parent: queueAccount
  name: 'default'
}

resource receiveQueueResources 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' existing = [for q in receiveQueues: {
  parent: queueService
  name: q
}]

resource sendQueue 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' existing = {
  parent: queueService
  name: sendQueueName
}

// Per queue, not the account: the account also holds the API host's own queues.
resource queueDataContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (q, i) in receiveQueues: {
  scope: receiveQueueResources[i]
  name: guid(receiveQueueResources[i].id, mapJobIdentity.id, queueDataContributorRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', queueDataContributorRoleId)
    principalId: mapJobIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}]

resource queueSender 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: sendQueue
  name: guid(sendQueue.id, mapJobIdentity.id, queueDataMessageSenderRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', queueDataMessageSenderRoleId)
    principalId: mapJobIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource mapStorage 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: storageAccountName
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' existing = {
  parent: mapStorage
  name: 'default'
}

resource readContainerResources 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' existing = [for c in readContainers: {
  parent: blobService
  name: c
}]

resource writeContainerResources 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' existing = [for c in writeContainers: {
  parent: blobService
  name: c
}]

resource blobReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (c, i) in readContainers: {
  scope: readContainerResources[i]
  name: guid(readContainerResources[i].id, mapJobIdentity.id, blobDataReaderRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobDataReaderRoleId)
    principalId: mapJobIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}]

resource blobContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (c, i) in writeContainers: {
  scope: writeContainerResources[i]
  name: guid(writeContainerResources[i].id, mapJobIdentity.id, blobDataContributorRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', blobDataContributorRoleId)
    principalId: mapJobIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}]

// No VNet: both storage accounts take Entra-authenticated calls on their public endpoints, and the job
// serves no ingress.
resource mapEnvironment 'Microsoft.App/managedEnvironments@2025-07-01' = if (createEnvironment) {
  name: environmentResourceName
  location: location
  tags: tags
  properties: {
    workloadProfiles: [
      {
        name: 'Consumption'
        workloadProfileType: 'Consumption'
      }
    ]
    appLogsConfiguration: {
      destination: 'azure-monitor'
    }
    publicNetworkAccess: 'Disabled'
    zoneRedundant: false
    // Service defaults, stated so what-if shows no difference.
    peerAuthentication: {
      mtls: {
        enabled: false
      }
    }
    peerTrafficConfiguration: {
      encryption: {
        enabled: false
      }
    }
  }
}

// Console output lands here too, so a job that dies before its App Insights handler starts still leaves a trace.
resource environmentLogs 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (createEnvironment) {
  name: 'to-log-analytics'
  scope: mapEnvironment
  properties: {
    workspaceId: logsWorkspaceId
    logs: [
      {
        categoryGroup: 'allLogs'
        enabled: true
      }
    ]
  }
}

resource mapJob 'Microsoft.App/jobs@2025-07-01' = {
  name: name
  location: location
  tags: tags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${mapJobIdentity.id}': {}
    }
  }
  properties: {
    environmentId: createEnvironment ? mapEnvironment.id : environmentId
    workloadProfileName: 'Consumption'
    configuration: {
      triggerType: 'Event'
      replicaTimeout: replicaTimeoutSeconds
      // A failed run leaves its message on the queue; the queue, not a replica retry, decides the next try.
      replicaRetryLimit: 0
      eventTriggerConfig: {
        parallelism: 1
        replicaCompletionCount: 1
        scale: {
          minExecutions: 0
          maxExecutions: 2
          pollingInterval: 60
          rules: [
            {
              name: 'queue'
              type: 'azure-queue'
              metadata: {
                accountName: queueAccountName
                queueName: queueName
                queueLength: '1'
                // The default counts in-flight messages too, which would start empty executions.
                queueLengthStrategy: 'visibleonly'
              }
              identity: mapJobIdentity.id
            }
          ]
        }
      }
    }
    template: {
      containers: [
        {
          name: jobMode
          image: image
          resources: {
            cpu: 2
            memory: '4Gi'
          }
          env: [
            {
              name: 'MAP_JOB_MODE'
              value: jobMode
            }
            {
              name: 'AZURE_CLIENT_ID'
              value: mapJobIdentity.properties.clientId
            }
            {
              name: 'MAP_QUEUE_ACCOUNT'
              value: queueAccountName
            }
            {
              name: 'MAP_STORAGE_ACCOUNT'
              value: storageAccountName
            }
            {
              name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
              value: appInsightsConnectionString
            }
            // Becomes AppRoleName on the job's traces, which tells the two jobs' poison lines apart.
            {
              name: 'OTEL_SERVICE_NAME'
              value: name
            }
          ]
        }
      ]
    }
  }
  // The queue scaler fails until its grant exists.
  dependsOn: [
    queueDataContributor
  ]
}

// One line per message the job gives up on, so one line is one load or import left without a result.
resource poisonAlert 'Microsoft.Insights/scheduledQueryRules@2022-06-15' = {
  name: '${name}-poison'
  location: location
  tags: tags
  kind: 'LogAlert'
  properties: {
    displayName: '${name} moved a message to poison'
    description: 'A ${name} execution failed three times on one message and moved it to ${poisonQueueName} on ${queueAccountName}. Its load or import gets no result until the message is requeued.'
    severity: 2
    enabled: true
    scopes: [ logsWorkspaceId ]
    evaluationFrequency: 'PT15M'
    // Same as the frequency, so one message is not counted twice.
    windowSize: 'PT15M'
    criteria: {
      allOf: [
        {
          query: 'AppTraces | where AppRoleName == "${name}" and Message contains "${poisonLogText}"'
          timeAggregation: 'Count'
          operator: 'GreaterThanOrEqual'
          threshold: 1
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

output jobName string = mapJob.name
output environmentId string = createEnvironment ? mapEnvironment.id : environmentId
output principalId string = mapJobIdentity.properties.principalId
