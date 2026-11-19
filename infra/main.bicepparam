// Sample parameters — dev values are placeholders. In CI these are overridden
// on the command line (see .github/workflows/deploy.yml).
using 'main.bicep'

param env = 'dev'
param location = 'westeurope'
param containerImage = 'sssdocgendev.azurecr.io/sss-docgen-api:latest'
param acrName = 'sssdocgendev'
param keyVaultName = 'sss-docgen-dev-kv'
param entraTenantId = '00000000-0000-0000-0000-000000000000'
param entraClientId = '00000000-0000-0000-0000-000000000000'
param dataverseUrl = 'https://org00000000.crm4.dynamics.com'
