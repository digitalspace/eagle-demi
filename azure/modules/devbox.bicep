// Dev-access VM replacing the App Service SSH tunnel to private Cosmos and AI Search (Flex has no SSH).
// No public IP, no SSH port: access is run-command, Bastion and blob upload, as the API's own identity.

@description('Location for the VM and its NIC')
param location string = resourceGroup().location

@description('Environment name (e.g. dev, test, prod)')
param environmentName string

@description('Default resource tags')
param tags object

@description('VM name. Bastion and every run-command address it by this.')
param vmName string = 'demi-devbox-${environmentName}'

@description('The VM already exists. True leaves the OS disk type to the disk resource instead of setting it on the VM.')
param vmExists bool = false

// Non-delegated landing-zone subnet, and it already carries an NSG — so this module declares none.
// A second NSG on the same subnet is not additive; it replaces the landing zone's.
@description('Existing landing-zone subnet the NIC lands in. Must have line of sight to the private endpoints.')
param subnetId string

@description('Linux admin user. Owns the repo clone under /opt.')
param adminUsername string = 'demi'

// REQUIRED though nothing SSHes in: the Compute API refuses a Linux VM with neither password nor key.
// A throwaway works; never committed, the param file reads it from the environment.
@description('SSH public key for the admin user. No password authentication is configured.')
param sshPublicKey string

@description('Resource ID of the user-assigned managed identity the scripts run as')
param identityId string

@description('Client ID of that identity. Exported as AZURE_CLIENT_ID so @azure/identity picks it.')
param identityClientId string

// Baked, not read off the Flex app at runtime: that needs `Microsoft.Web/sites/config/list/action`,
// which this identity lacks. main.bicep passes the same expressions as the app, so they cannot drift.
@description('Cosmos DB for NoSQL document endpoint, exported by demi-run.')
param cosmosEndpoint string

@description('Cosmos database holding the DEMI containers')
param cosmosDatabase string = 'demi'

@description('Azure AI Search endpoint. Empty makes every delete no-op against the index rather than fail, so set it.')
param searchEndpoint string = ''

@description('Upstream eagle-api the seed and reconcile scripts read.')
param eagleApiBase string

// Placeholders rather than interpolation: a Bicep multi-line string does not interpolate, and the
// shell below is full of `$` that a single-line string would fight.

// FROZEN TEXT: customData is immutable on an existing VM; any edit below, comments included, fails apply.
// Its --client-id note is stale (a system identity exists too); change only with a VM recreate.
var cloudInitTemplate = '''
#cloud-config
package_update: true
packages:
  - git
  - curl
  - gnupg
write_files:
  - path: /usr/local/bin/demi-run
    permissions: '0755'
    content: |
      #!/bin/bash
      # demi-run '<command>' — logs in, exports the environment, runs the command as one process.
      # It RUNS the command rather than printing an environment to eval: a caller's
      # `eval "$(...)" && cmd` cannot see the login fail, because command substitution drops the
      # exit status, and the scripts then no-op against an unset COSMOS_ENDPOINT and report success.
      set -euo pipefail
      [ $# -gt 0 ] || { echo "usage: demi-run '<command>'" >&2; exit 2; }
      # --client-id, because the VM has ONLY a user-assigned identity: with no id argument the CLI
      # asks IMDS for a system-assigned one that does not exist.
      az login --identity --client-id __CLIENT_ID__ --allow-no-subscriptions --output none
      export AZURE_CLIENT_ID=__CLIENT_ID__
      export COSMOS_ENDPOINT=__COSMOS_ENDPOINT__
      export COSMOS_NOSQL_DATABASE=__COSMOS_DATABASE__
      export SEARCH_ENDPOINT=__SEARCH_ENDPOINT__
      export EAGLE_API_BASE=__EAGLE_API_BASE__
      exec bash -lc "$*"
runcmd:
  - curl -fsSL https://packages.microsoft.com/keys/microsoft.asc | gpg --dearmor -o /usr/share/keyrings/microsoft.gpg
  - echo "deb [arch=amd64 signed-by=/usr/share/keyrings/microsoft.gpg] https://packages.microsoft.com/repos/azure-cli/ noble main" > /etc/apt/sources.list.d/azure-cli.list
  - curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  # Explicit: the azure-cli source list above is unread until an update, and the NodeSource script's
  # own `apt update` is a side effect that install must not depend on.
  - apt-get update
  - apt-get install -y azure-cli nodejs
  - corepack enable
  - git clone --depth 1 https://github.com/digitalspace/eagle-demi /opt/eagle-demi
  - chown -R __ADMIN_USER__:__ADMIN_USER__ /opt/eagle-demi
  - sudo -u __ADMIN_USER__ env COREPACK_ENABLE_DOWNLOAD_PROMPT=0 bash -lc 'cd /opt/eagle-demi && yarn install'
'''

var cloudInit = replace(
  replace(
    replace(
      replace(
        replace(
          replace(cloudInitTemplate, '__CLIENT_ID__', identityClientId),
          '__COSMOS_ENDPOINT__', cosmosEndpoint
        ),
        '__COSMOS_DATABASE__', cosmosDatabase
      ),
      '__SEARCH_ENDPOINT__', searchEndpoint
    ),
    '__EAGLE_API_BASE__', eagleApiBase
  ),
  '__ADMIN_USER__', adminUsername
)

// Declared BELOW the substitution chain on purpose: a param between `adminUsername` and the
// replace() above feeds cloudInit, and customData cannot be changed on a VM that already exists.
@description('Install the Entra ID SSH extension and grant VM login. Off by default: the extension alone opens no path in.')
param enableEntraSsh bool = false

@description('Object id of the Entra user or group that gets Virtual Machine User Login on this VM. Empty grants nobody.')
param entraSshPrincipalId string = ''

// Virtual Machine User Login, not Administrator Login: an Entra session lands as the Entra user
// with no sudo, so scripts still run through demi-run or `sudo -u demi`.
var virtualMachineUserLoginRoleId = 'fb879df8-f326-4884-b1cf-06f3ad86be52'

// Its own NIC. Reusing one left behind by a deleted VM carries that VM's IP config and, worse, its
// NSG association.
resource nic 'Microsoft.Network/networkInterfaces@2023-11-01' = {
  name: '${vmName}-nic'
  location: location
  tags: tags
  properties: {
    ipConfigurations: [
      {
        name: 'ipconfig1'
        properties: {
          privateIPAllocationMethod: 'Dynamic'
          subnet: {
            id: subnetId
          }
        }
      }
    ]
  }
}

resource devbox 'Microsoft.Compute/virtualMachines@2024-07-01' = {
  name: vmName
  location: location
  tags: tags
  // Scripts run as the USER-assigned identity: its grants outlive the VM. SystemAssigned holds no grant, but
  // policy adds it and bcgov-managed-lz-live-uami anyway; the latter cannot be listed, so what-if shows it removed.
  identity: {
    type: 'SystemAssigned, UserAssigned'
    userAssignedIdentities: {
      '${identityId}': {}
    }
  }
  properties: {
    hardwareProfile: {
      // B2s, not B1s: on 1 GiB the policy-installed MDE/AzureMonitor extensions wedge the VM agent (run-command dies).
      // Deallocated most of the time, so the size barely prices in.
      vmSize: 'Standard_B2s'
    }
    storageProfile: {
      // Gen2. `server-gen1` is the Gen1 sku of the same offer, and Bastion/Trusted Launch want Gen2.
      imageReference: {
        publisher: 'Canonical'
        offer: 'ubuntu-24_04-lts'
        sku: 'server'
        version: 'latest'
      }
      // No diskSizeGB: the image default is the 30 GiB the live disks already are, and the Compute
      // API does not return the field, so any value here reads as an addition on every what-if.
      osDisk: {
        createOption: 'FromImage'
        // Azure reports the type as null while a start or stop is in flight, and refuses a PUT
        // carrying Standard_LRS then as a disk type change.
        managedDisk: vmExists ? {} : {
          storageAccountType: 'Standard_LRS'
        }
      }
    }
    osProfile: {
      computerName: vmName
      adminUsername: adminUsername
      linuxConfiguration: {
        disablePasswordAuthentication: true
        ssh: {
          publicKeys: [
            {
              path: '/home/${adminUsername}/.ssh/authorized_keys'
              keyData: sshPublicKey
            }
          ]
        }
      }
      // cloud-init needs egress to packages.microsoft.com, deb.nodesource.com, github.com and the npm
      // registry through the hub firewall; without it the VM boots but nothing installs.
      customData: base64(cloudInit)
    }
    networkProfile: {
      networkInterfaces: [
        {
          id: nic.id
        }
      ]
    }
    diagnosticsProfile: {
      bootDiagnostics: {
        enabled: true
      }
    }
  }
}

// Deallocated most of the time (19:00 Pacific): run `az vm start --ids <devboxId>` first. Interactive use also
// needs a landing-zone Bastion Standard with tunneling and an NSG rule allowing 22 from AzureBastionSubnet.
resource aadSshLogin 'Microsoft.Compute/virtualMachines/extensions@2024-07-01' = if (enableEntraSsh) {
  parent: devbox
  name: 'AADSSHLoginForLinux'
  location: location
  tags: tags
  properties: {
    publisher: 'Microsoft.Azure.ActiveDirectory'
    type: 'AADSSHLoginForLinux'
    typeHandlerVersion: '1.0'
    autoUpgradeMinorVersion: true
  }
}

// Without this the extension installs and every sign-in is still refused: the role is what Entra
// checks at login. Scoped to the VM, so it grants nothing anywhere else.
resource entraSshUserLogin 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (enableEntraSsh && !empty(entraSshPrincipalId)) {
  scope: devbox
  name: guid(devbox.id, entraSshPrincipalId, virtualMachineUserLoginRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions', virtualMachineUserLoginRoleId
    )
    principalId: entraSshPrincipalId
  }
}

// Portal "Auto-shutdown": reaches Stopped (deallocated), so compute billing stops. Learn's how-to page
// never says so; its states-billing table does.
resource autoShutdown 'Microsoft.DevTestLab/schedules@2018-09-15' = {
  name: 'shutdown-computevm-${vmName}'
  location: location
  tags: tags
  properties: {
    status: 'Enabled'
    taskType: 'ComputeVmShutdownTask'
    targetResourceId: devbox.id
    dailyRecurrence: {
      time: '1900'
    }
    timeZoneId: 'Pacific Standard Time'
    // Off: the mail would go to whoever owns the schedule, not to whoever left the box running.
    notificationSettings: {
      status: 'Disabled'
      timeInMinutes: 30
    }
  }
}

output devboxName string = devbox.name
// What `az vm run-command invoke --ids` and the Bastion target take.
output devboxId string = devbox.id
output devboxPrivateIp string = nic.properties.ipConfigurations[0].properties.privateIPAddress
