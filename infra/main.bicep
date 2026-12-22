// SSS DocGen — Azure Container Apps infrastructure.
//
// Deploys: Log Analytics workspace, Container Apps managed environment, and the
// DocGen container app (scale-to-zero, system-assigned identity, ACR pull via
// managed identity, Entra client secret referenced from an existing Key Vault).
//
// Deploy:
//   az deployment group create -g <rg> -f infra/main.bicep -p infra/main.bicepparam
//
// NOTE (first deploy): the container app is created with a system-assigned
// identity that needs AcrPull on the registry and Key Vault Secrets User on the
// vault. Neither role is declared in this template (see the AcrPull comment
// further down); infra/setup-azure.ps1 grants both after the first deployment,
// and RBAC propagation lags. The very first deployment can therefore fail while
// the app provisions; grant the roles to the principal id output (or let the
// script do it) and re-run the deployment. Subsequent deployments are clean.

@description('Resource name prefix.')
param prefix string = 'sss-docgen'

@description('Environment name.')
@allowed(['dev', 'tst', 'prd'])
param env string

@description('Azure region.')
param location string = resourceGroup().location

@description('Full container image reference, e.g. <acr>.azurecr.io/sss-docgen-api:abc123.')
param containerImage string

@description('Name of the existing Azure Container Registry (same resource group).')
param acrName string

@description('Name of the existing Key Vault holding secret "entra-client-secret" (same resource group).')
param keyVaultName string

@description('Deploy a storage account and allow the blob delivery target. Dataverse File storage is ~$2/GB/mo against ~$0.01 on Blob, the dominant running cost at volume (docs/cost-efficiency.md). Off by default: an environment that only uses the annotation target needs no storage account.')
param enableBlobDelivery bool = false

@description('Days before a stored document is deleted, applied as a lifecycle rule. 0 keeps them forever.')
param blobRetentionDays int = 2555

@description('Allow the sharepoint delivery target: upload to the record\'s SharePoint document location through Microsoft Graph, as the app registration in entraClientId. Nothing is deployed in Azure for it; the app registration needs the Graph application permission Sites.Selected plus a write grant on each site (docs/tenant-setup.md). Off by default: with it off, a template that asks for sharepoint fails naming this switch.')
param enableSharePointDelivery bool = false

@description('Queue (queueid GUID) emails are sent from when a template\'s sss_emaildelivery is send. The queue needs an approved mailbox with server-side synchronization. Empty means send fails safe: the email is left as a draft and the response says why.')
param emailSenderQueueId string = ''

@description('Entra ID tenant id.')
param entraTenantId string

@description('Entra ID app registration (client) id used by the API.')
param entraClientId string

@description('Dataverse environment URL, e.g. https://org.crm4.dynamics.com.')
param dataverseUrl string

@description('Expected token audience. Defaults to the client id (v2 access tokens use the bare client-id GUID as aud, not api://<client id>). The API refuses to start when the resolved value is empty - an empty audience does not fail loudly, it leaves ValidateAudience with nothing to compare against, so a token minted for any other API in the same tenant would validate here.')
param entraAudience string = ''

@description('Whether an error response tells its caller what actually failed. True keeps the flattened cause chain in the RFC 7807 detail member - the pipeline stage and usually the Dataverse fault naming the missing attribute or privilege - which is the best diagnostic this service produces and also a description of its internals. Set it false on a deployment whose callers are not the people who operate it: detail becomes the correlation id alone, the title still classifies the failure, and the full chain is still logged under that id. True is the default because it is what every existing integration already reads.')
param exposeErrorDetail bool = true

@description('Time zone the business computes dates in, as an IANA id (America/Los_Angeles) or a Windows id (Pacific Standard Time). Empty means UTC, which is what the container runs and therefore what shipped before this parameter existed - but it is the wrong answer for any customer west of UTC: the engine rolls over to the next date at 17:00 Los Angeles time, which files a month-end statement into the following month and moves a 30-day invoice into the Over 30 bucket a day early. Set it.')
param businessTimeZone string = ''

@description('Renders one replica runs at once before shedding with HTTP 429. Deliberately a little above the http scale rule below, which is a KEDA scale-out threshold rather than a cap: a replica keeps receiving requests while a new one starts. Raising this past ~8 packs more Chromium pages onto one vCPU and trades 429s for out-of-memory kills; add replicas instead.')
param maxConcurrentRenders int = 6

@description('Dataverse queries one replica will have in flight at once, across every render it is running. Bounds what the renders collectively do to Dataverse, which is a larger number than the renders themselves: each render runs its template 1-8 datasets concurrently and each dataset pages in up to ten round trips, all as the single application user whose per-user service protection allowance the whole deployment shares. Narrows the multiplier rather than enforcing the limit - the bound is per replica and up to 20 replicas run.')
param maxConcurrentDatasetQueries int = 8

@description('Replica ceiling. The default is the sizing this template argues for: each in-flight render drives a Chromium page on 1 vCPU / 2 GiB, so scale OUT rather than packing in. Parameterised because it is also the hard ceiling on what a burst can cost, and an environment that would rather shed load than pay for twenty replicas needs to say so without editing this file. Lower it and httpConcurrentRequests together, or the two disagree about what one replica is expected to absorb.')
param maxReplicas int = 20

@description('KEDA scale-out threshold: concurrent requests per replica before another replica is started. NOT a cap - admission control is maxConcurrentRenders, and a replica keeps receiving requests while a new one starts. Raising this packs more Chromium onto one vCPU and trades scale-out for 429s (cheaper, slower); lowering it scales out sooner (faster, dearer). Container Apps types this as a string, hence string() at the use site.')
param httpConcurrentRequests int = 3

@description('Deploy the Application Insights component and wire the container to it. On by default: without it the API exports no traces and the correlation id has nowhere to land. Off is for an environment that deliberately runs on container console logs alone - the component itself is free, but everything it ingests is billed to the Log Analytics workspace, so a low-volume deployment that never opens it is paying for nothing. Turning it off also drops the appinsights-connection-string secret and the env var that activates the exporter.')
param enableAppInsights bool = true

@description('Whether the caller who invoked the custom API must be able to read the record before a document about it is produced. Enforce is the DEFAULT for new deploys and refuses with 403. It requires the two halves of the signing key to match: callerSigningKey below and the Dataverse environment variable sss_DocGenCallerSigningKey - without them no assertion verifies and every render is refused with 401, which is reported at startup. For an environment that is ALREADY LIVE, set Audit first: it runs the check and reports who WOULD be refused without refusing them, because a user who generates invoices today may hold no privilege on the invoice table at all. Move to Enforce once that list is empty. Off is the pre-enforcement behaviour - the privilege to invoke the API is the privilege to read every record the templates reach - and is now an explicit opt-OUT, needed for templates keyed on a non-Dataverse identifier. See docs/security-and-compliance.md section 4.1 for what enforcement does NOT cover.')
@allowed(['Off', 'Audit', 'Enforce'])
param callerEnforcementMode string = 'Enforce'

@description('Shared secret the plugin signs the caller assertion with, matching the Dataverse environment variable sss_DocGenCallerSigningKey. Empty means no assertion can verify, which is reported at startup rather than failing open silently. Declared as a parameter rather than set by hand for the reason recorded on licensingPublicKey: an ARM deploy is a full PUT and drops hand-set values, and a security control that fails OPEN on the next deploy is the worst possible shape for one.')
@secure()
param callerSigningKey string = ''

@description('Name of a secret in the Key Vault that holds the caller signing key. PREFERRED over callerSigningKey: the container reads it through its managed identity exactly as it reads entra-client-secret, so the key is not passed on a deploy command line and a deploy that forgets it cannot silently drop the key (which under Enforce is a 401 on every render). When set, callerSigningKey is ignored. Create the secret first: az keyvault secret set --vault-name <vault> -n caller-signing-key --file <file>.')
param callerSigningKeySecretName string = ''

@description('The signing key being rotated AWAY from, accepted alongside callerSigningKey so the container and the plugin do not have to change in the same instant. CallerAssertion honours it; without a parameter here the only way to set it was by hand, which the next deploy silently drops - so the zero-downtime rotation the code supports was unreachable in practice. Empty when not rotating.')
@secure()
param callerPreviousSigningKey string = ''

@description('Days of Log Analytics retention. 30 was the default and is the free allowance; past 31 days is billed. Raised because 30 days is shorter than the window in which a month-end problem is usually noticed, investigated and asked about - the evidence expired before the question arrived. PerGB2018 accepts 30-730.')
param logRetentionDays int = 90

@description('Address the alert action group notifies. EMPTY MEANS NO ALERTING IS DEPLOYED, which is a deliberate, explicit choice rather than an accident: the alerts land in YOUR subscription and notify YOUR address, and Simple Smooth Safe neither receives them nor can see them. infra/install.sh requires ALERT_EMAIL and passes it here; there is no address in the repo to default. Setting this does not create a vendor availability commitment - see docs/legal/sla.md section 2.')
param alertEmail string = ''

@description('Base64 SubjectPublicKeyInfo for licence verification, supplied with your licence key. Declared here because it was previously set by hand on the container app: ARM deployment is a full PUT of the template block, so the next deploy dropped it, licensing fell to NotConfigured, and enforcement switched itself off silently. Empty is a valid state - it means this environment does not verify licences - but it must be an explicit choice, not an accident of redeployment.')
param licensingPublicKey string = ''

// The app registration is configured for v2 access tokens (requestedAccessTokenVersion=2, set by
// setup-azure.ps1) and the API validates the v2.0 issuer, so the token aud is the bare client-id
// GUID - NOT api://<client id> (which is only the aud for v1 tokens).
var audience = empty(entraAudience) ? entraClientId : entraAudience

// ---------------------------------------------------------------------------
// Existing resources
// ---------------------------------------------------------------------------

resource acr 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: acrName
}

var hasCallerSigningKey = !empty(callerSigningKeySecretName) || !empty(callerSigningKey)

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}

// ---------------------------------------------------------------------------
// Log Analytics + Container Apps environment
// ---------------------------------------------------------------------------

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${prefix}-${env}-logs'
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: logRetentionDays
  }
}

// Workspace-based, which is not optional: classic (non-workspace) Application Insights is retired
// and a create without WorkspaceResourceId fails outright. Sharing the workspace above also means
// traces and container console logs are queryable together rather than in two disconnected stores.
resource appInsights 'Microsoft.Insights/components@2020-02-02' = if (enableAppInsights) {
  name: '${prefix}-${env}-ai'
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logAnalytics.id
    IngestionMode: 'LogAnalytics'
  }
}

resource containerAppsEnv 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: '${prefix}-${env}-cae'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logAnalytics.properties.customerId
        sharedKey: logAnalytics.listKeys().primarySharedKey
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Document storage (optional — backs the 'blob' delivery target)
// ---------------------------------------------------------------------------

// Storage account names are globally unique, lower-case, alphanumeric and <= 24 chars, so this is
// derived rather than taken from prefix/env directly.
var storageName = take(toLower(replace('${prefix}${env}docs', '-', '')), 24)

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = if (enableBlobDelivery) {
  name: storageName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    // These are customer documents. No anonymous access, TLS 1.2 minimum, and shared-key access
    // off so the managed identity is the only way in — which is also what user-delegation SAS
    // requires.
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = if (enableBlobDelivery) {
  parent: storage
  name: 'default'
}

resource documentsContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = if (enableBlobDelivery) {
  parent: blobService
  name: 'documents'
  properties: {
    publicAccess: 'None'
  }
}

// Tier down, then delete. This is the half of the cost argument that compounds: without it storage
// still grows forever, just ~100x cheaper per GB than Dataverse.
resource lifecycle 'Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01' = if (enableBlobDelivery && blobRetentionDays > 0) {
  parent: storage
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          name: 'tier-and-expire'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: {
              blobTypes: [ 'blockBlob' ]
            }
            actions: {
              baseBlob: {
                tierToCool: { daysAfterModificationGreaterThan: 30 }
                tierToArchive: { daysAfterModificationGreaterThan: 180 }
                delete: { daysAfterModificationGreaterThan: blobRetentionDays }
              }
            }
          }
        }
      ]
    }
  }
}

// ---------------------------------------------------------------------------
// Container app
// ---------------------------------------------------------------------------

resource containerApp 'Microsoft.App/containerApps@2024-03-01' = {
  name: '${prefix}-${env}-app'
  location: location
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    managedEnvironmentId: containerAppsEnv.id
    configuration: {
      ingress: {
        external: true
        targetPort: 8080
        transport: 'auto'
      }
      registries: [
        {
          server: acr.properties.loginServer
          identity: 'system'
        }
      ]
      // The caller signing key is a SECRET, not an env value, and the distinction is the whole point.
      // A plain entry in template.containers[].env is readable by anyone holding
      // Microsoft.App/containerApps/read - Reader on the resource group - through `az containerapp
      // show` or the portal. Container App secrets are not returned by that read; retrieving one
      // needs the separate listSecrets action, a materially higher grant. @secure() alone does not
      // achieve this: it scrubs the value from deployment history, not from the resource it is
      // written into. Added conditionally because an empty secret value is rejected.
      secrets: concat([
        {
          name: 'entra-client-secret'
          keyVaultUrl: '${keyVault.properties.vaultUri}secrets/entra-client-secret'
          identity: 'system'
        }
      ], !hasCallerSigningKey ? [] : [
        empty(callerSigningKeySecretName) ? {
          name: 'caller-signing-key'
          value: callerSigningKey
        } : {
          name: 'caller-signing-key'
          keyVaultUrl: '${keyVault.properties.vaultUri}secrets/${callerSigningKeySecretName}'
          identity: 'system'
        }
      ], empty(callerPreviousSigningKey) ? [] : [
        {
          name: 'caller-previous-signing-key'
          value: callerPreviousSigningKey
        }
      ], !enableAppInsights ? [] : [
        {
          // The connection string carries the instrumentation key, and a plain env entry is returned
          // by Microsoft.App/containerApps/read - i.e. to any Reader. Held as a secret for the same
          // reason as the caller key above, which also makes the appInsightsName-only output below an
          // actual protection rather than a claim this file contradicts thirty lines later.
          name: 'appinsights-connection-string'
          value: appInsights.properties.ConnectionString
        }
      ])
    }
    template: {
      containers: [
        {
          name: 'sss-docgen-api'
          image: containerImage
          resources: {
            cpu: json('1.0')
            memory: '2Gi' // Chromium headroom
          }
          env: concat([
            { name: 'Dataverse__Url', value: dataverseUrl }
            { name: 'Entra__TenantId', value: entraTenantId }
            { name: 'Entra__ClientId', value: entraClientId }
            { name: 'Entra__ClientSecret', secretRef: 'entra-client-secret' }
            { name: 'Entra__Audience', value: audience }
            // Empty when blob delivery is off: the target still registers, and a template that asks
            // for it fails with a message naming this setting rather than the container refusing to
            // start for everyone.
            {
              name: 'Delivery__Blob__ServiceUri'
              value: enableBlobDelivery ? storage.properties.primaryEndpoints.blob : ''
            }
            // Same pattern as blob: the target always registers, and this switch decides whether it
            // can reach Graph. Declared here so a redeploy cannot silently turn it off.
            { name: 'Delivery__SharePoint__Enabled', value: string(enableSharePointDelivery) }
            { name: 'Delivery__EmailSenderQueueId', value: emailSenderQueueId }
            { name: 'Licensing__PublicKey', value: licensingPublicKey }
            { name: 'Concurrency__MaxConcurrentRenders', value: string(maxConcurrentRenders) }
            { name: 'Concurrency__MaxConcurrentDatasetQueries', value: string(maxConcurrentDatasetQueries) }
            { name: 'Clock__BusinessTimeZone', value: businessTimeZone }
            // Declared here rather than set by hand on the container app. An ARM deployment is a
            // full PUT of this template block, so a hand-added setting is silently dropped by the
            // next deploy - the lesson already paid for by licensingPublicKey above. The API only
            // activates its exporter when this is non-empty.
            { name: 'Caller__Mode', value: callerEnforcementMode }
            // Same reason as Caller__Mode above: declared in the template, not set by hand. A
            // security posture a re-deploy silently resets is worse than not having the switch.
            { name: 'Diagnostics__ExposeErrorDetail', value: string(exposeErrorDetail) }
          ], !enableAppInsights ? [] : [
            { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', secretRef: 'appinsights-connection-string' }
          ], !hasCallerSigningKey ? [] : [
            { name: 'Caller__SigningKey', secretRef: 'caller-signing-key' }
          ], empty(callerPreviousSigningKey) ? [] : [
            { name: 'Caller__PreviousSigningKey', secretRef: 'caller-previous-signing-key' }
          ])
          probes: [
            {
              type: 'Startup'
              httpGet: {
                path: '/healthz'
                port: 8080
              }
              initialDelaySeconds: 3
              periodSeconds: 3
              failureThreshold: 10
            }
            {
              type: 'Liveness'
              httpGet: {
                path: '/healthz'
                port: 8080
              }
              periodSeconds: 30
              failureThreshold: 3
            }
            {
              // Readiness is the browser, not the process: /readyz launches Chromium and answers
              // 503 until it has. Liveness stays on /healthz so a slow browser start is never a
              // restart loop.
              type: 'Readiness'
              httpGet: {
                path: '/readyz'
                port: 8080
              }
              periodSeconds: 10
              timeoutSeconds: 5
              failureThreshold: 3
            }
          ]
        }
      ]
      scale: {
        minReplicas: 0 // scale-to-zero: cold start ~10-20s is an accepted trade-off
        // Each in-flight render drives a Chromium page on a 1 vCPU / 2 GiB container. At the
        // previous 20-per-replica x 2 replicas, forty concurrent renders shared two cores and
        // four gigabytes, which is an out-of-memory kill under a month-end batch rather than a
        // slow response. Scale out instead of packing in: fewer requests per replica, many more
        // replicas. Scale-to-zero means the higher ceiling costs nothing at rest.
        maxReplicas: maxReplicas
        rules: [
          {
            name: 'http'
            http: {
              metadata: {
                concurrentRequests: string(httpConcurrentRequests)
              }
            }
          }
        ]
      }
    }
  }
}

// AcrPull for the app's system-assigned identity is NOT declared here. infra/setup-azure.ps1
// grants it (together with Key Vault Secrets User) after the first deployment creates the
// identity — and a role assignment created outside the template collides with a template-declared
// one forever (RoleAssignmentExists: same principal/role/scope, different assignment name). One
// owner only: the script.

// Storage Blob Data Contributor for the app's identity: write the document, and mint the
// user-delegation SAS the read link needs. Assigned here rather than by hand because with
// allowSharedKeyAccess disabled this role is the ONLY way the API can reach the container.
var blobContributorRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
)

resource blobContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (enableBlobDelivery) {
  name: guid(storage.id, containerApp.id, blobContributorRoleId)
  scope: storage
  properties: {
    principalId: containerApp.identity.principalId
    roleDefinitionId: blobContributorRoleId
    principalType: 'ServicePrincipal'
  }
}

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Alerting - deployed only when an address was given
// ---------------------------------------------------------------------------

// location MUST be 'Global' and groupShortName MUST be <= 12 characters; '${prefix}-${env}' is 14
// ('sss-docgen-prd'), so the short name is derived from env alone. Both are deployment failures
// rather than degradations, which is why they are stated here.
resource alertActionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = if (!empty(alertEmail)) {
  name: '${prefix}-${env}-alerts'
  location: 'Global'
  properties: {
    groupShortName: 'docgen${env}'
    enabled: true
    emailReceivers: [
      {
        name: 'primary'
        emailAddress: alertEmail
        useCommonAlertSchema: true
      }
    ]
  }
}

// Static Total counts over a five-minute window, deliberately - not averages and not dynamic
// thresholds. minReplicas is 0, so no-data is this service's normal resting state; an average-based
// or dynamic rule reads every scale-to-zero as an anomaly and pages until it is switched off, at
// which point there is no alerting again but everyone believes there is.
resource serverErrorAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = if (!empty(alertEmail)) {
  name: '${prefix}-${env}-5xx'
  location: 'global'
  properties: {
    description: 'DocGen returned server errors. Each one is a document a user asked for and did not get.'
    severity: 1
    enabled: true
    scopes: [containerApp.id]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'ServerErrors'
          metricNamespace: 'Microsoft.App/containerApps'
          metricName: 'Requests'
          operator: 'GreaterThan'
          threshold: 0
          timeAggregation: 'Total'
          criterionType: 'StaticThresholdCriterion'
          dimensions: [
            {
              name: 'statusCodeCategory'
              operator: 'Include'
              values: ['5xx']
            }
          ]
        }
      ]
    }
    actions: [{ actionGroupId: alertActionGroup.id }]
  }
}

// Restarts are how an out-of-memory kill presents. The admission control in the API bounds
// concurrent Chromium pages per replica precisely to avoid these, so one firing means that bound is
// wrong for this workload rather than that something transient happened.
resource restartAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = if (!empty(alertEmail)) {
  name: '${prefix}-${env}-restarts'
  location: 'global'
  properties: {
    description: 'A DocGen replica restarted. Usually an out-of-memory kill under concurrent renders.'
    severity: 2
    enabled: true
    scopes: [containerApp.id]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'Restarts'
          metricNamespace: 'Microsoft.App/containerApps'
          metricName: 'RestartCount'
          operator: 'GreaterThan'
          threshold: 0
          timeAggregation: 'Total'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [{ actionGroupId: alertActionGroup.id }]
  }
}

output fqdn string = containerApp.properties.configuration.ingress.fqdn
// The Application Insights NAME, never its connection string: deployment outputs are persisted in
// the resource group's deployment history and readable by anyone holding Reader.
output appInsightsName string = enableAppInsights ? appInsights.name : ''
output principalId string = containerApp.identity.principalId
