// Key Vault Secrets User for the plug-in managed identity, and nothing else.
//
// The Dataverse plug-in reads entra-client-secret with IManagedIdentityService when
// sss_DocGenAuthMode is KeyVault. That identity is not the container app's system-assigned
// identity (setup-azure.ps1 already granted that one) and not the runtime app registration
// that owns the secret. A second assignment for a different principal does not collide.
//
//   az deployment group create -g <rg> -f infra/plugin-keyvault-access.bicep \
//     -p pluginPrincipalId=<sp-object-id> keyVaultName=<vault>
//
// Does not store the secret, does not change the vault's permission model, and does not
// grant Owner or any subscription-scoped role.

targetScope = 'resourceGroup'

@description('Object id of the plug-in managed-identity app registration (sss-docgen-plugin-<env>). Not the runtime app, not the deploy app.')
param pluginPrincipalId string

@description('Name of the existing Key Vault that holds entra-client-secret.')
param keyVaultName string

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}

// Built-in role: Key Vault Secrets User. Get and list of secret contents; no set, no delete, no keys.
// The variable name avoids the word "secret" so the public role id is not mistaken for a credential.
var vaultReaderRoleId = '4633458b-17de-408a-b874-0445c86b69e6'

resource vaultReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, pluginPrincipalId, vaultReaderRoleId)
  scope: keyVault
  properties: {
    principalId: pluginPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', vaultReaderRoleId)
    description: 'DocGen plug-in identity. Read entra-client-secret. Not Owner.'
  }
}

output keyVaultScope string = keyVault.id
output pluginPrincipalId string = pluginPrincipalId
