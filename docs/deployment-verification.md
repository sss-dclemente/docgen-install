# SSS DocGen — Deployment Verification Checklist

Run after **every** deploy (Azure, Dataverse, or both) to confirm the install is intact before
anyone touches it. Written so an agent — GitHub Copilot, Claude Code — can execute it end to end:
every check is a concrete command with a pass criterion, not a "confirm it looks right".

Requires `az` logged in to the target subscription and `node` for the Dataverse checks. Dataverse
values are read with the Web API; the tools in `tools/` already carry the auth helper.

## Paste this to an agent

> Run `docs/deployment-verification.md` against environment `<name>`. Execute every check in order,
> report each as PASS / FAIL with the actual value observed, and stop at the first FAIL in the
> "blocking" column. Do not fix anything — report only.

---

## 0. Collect the facts first

Everything below compares values across three stores (Entra, Key Vault/Container App, Dataverse).
Gather them once.

```bash
az containerapp show -n <app-name> -g <rg> --query "{fqdn:properties.configuration.ingress.fqdn,image:properties.template.containers[0].image,minReplicas:properties.template.scale.minReplicas,provisioning:properties.provisioningState}" -o json
```

```bash
az ad app list --app-id <client-id> --query "[].{aud:signInAudience,uris:identifierUris,tokenVersion:api.requestedAccessTokenVersion}" -o json
```

Dataverse — the five environment variable **values** (not definitions). This one GET returns the
value plus the definition's schema name in the formatted-value annotation, so no `$expand` is
needed:

```text
GET <org-url>/api/data/v9.2/environmentvariablevalues?$select=value,_environmentvariabledefinitionid_value,modifiedon
```

Filter the result to the rows whose
`_environmentvariabledefinitionid_value@OData.Community.Display.V1.FormattedValue` starts with
`sss_DocGen`. Any authenticated client works — `tools/dataverse.mjs` carries the client-credentials
helper the repo's own tools use, and a Dataverse MCP server or `pac` will do equally well.

Never print the secret in full — the first three characters are enough to compare against the Entra
credential `hint`.

---

## 1. Entra app registration — blocking

| # | Check | Command / source | Pass |
|---|---|---|---|
| 1.1 | App exists and is single-tenant | `az ad app list --app-id <client-id>` | `signInAudience` = `AzureADMyOrg` |
| 1.2 | Application ID URI set | same | `identifierUris` = `["api://<client-id>"]` |
| 1.3 | Access token version 2 | same | `api.requestedAccessTokenVersion` = `2` |
| 1.4 | Exactly one client secret, unexpired | `az ad app credential list --id <client-id> --query "[].{hint:hint,start:startDateTime,end:endDateTime}" -o json` | `end` > today + 30 days; **and** note the `hint` |
| 1.5 | Container app audience is the **bare GUID** | `az containerapp show -n <app> -g <rg> --query "properties.template.containers[0].env[?name=='Entra__Audience'].value" -o tsv` | bare `<client-id>`, **not** `api://<client-id>` |
| 1.6 | The `DocGen.Invoke` app role exists and is **Application**-only | `az ad app show --id <client-id> --query "appRoles[?value=='DocGen.Invoke'].{enabled:isEnabled,members:allowedMemberTypes}" -o json` | one entry, `isEnabled` = `true`, `allowedMemberTypes` is exactly `["Application"]` |
| 1.7 | It is **assigned** to the calling service principal | `az rest --method GET --uri "https://graph.microsoft.com/v1.0/servicePrincipals/$(az ad sp show --id <client-id> --query id -o tsv)/appRoleAssignments" --query "value[].appRoleId" -o tsv` | contains the role id from 1.6 |
| 1.8 | **Nobody else** holds it | `az rest --method GET --uri "https://graph.microsoft.com/v1.0/servicePrincipals/$(az ad sp show --id <client-id> --query id -o tsv)/appRoleAssignedTo" --query "value[].{principal:principalDisplayName,type:principalType,role:appRoleId}" -o json` | every entry is a `ServicePrincipal` you recognise as a DocGen caller — no users, no groups, no unexplained apps |

> 1.3 + 1.5 are the pair described in `tenant-setup.md` §3.3. v2 tokens carry the bare GUID in `aud`;
> configuring `api://<client-id>` as the audience gives a 401 from the rendering service with no
> other detail.
>
> 1.6 + 1.7 are `tenant-setup.md` §3.6, and they fail differently: a 403 rather than a 401, on every
> call including `/usage`. Both are needed — creating the role without assigning it changes nothing
> about the token, and 1.7 is the one a re-created service principal silently loses.
>
> 1.8 is the other direction, and it does not break anything when it fails — which is why it is worth
> reading. The role is meant to be held by the plugin and by any automation you deliberately
> authorised, and by nothing else. `User` or `Group` entries mean the role was created with
> `allowedMemberTypes` including `"User"` at some point; fix 1.6 and remove them.

## 2. Secret consistency — blocking, and the one that actually breaks

The client secret exists in **three** places and nothing keeps them in sync:

| Copy | Where | How it gets stale |
|---|---|---|
| A | Entra app credential (the source of truth) | `az ad app credential reset` invalidates every prior secret |
| B | Key Vault `entra-client-secret` → container app `Entra__ClientSecret` | not updated when the reset was run by hand |
| C | Dataverse `sss_DocGenClientSecret` env var | same |

| # | Check | Command | Pass |
|---|---|---|---|
| 2.1 | Dataverse copy matches the live credential | compare §0 secret prefix against the `hint` from 1.4 | prefixes equal |
| 2.2 | Key Vault copy is not older than the credential | `az keyvault secret show --vault-name <kv> -n entra-client-secret --query attributes.updated -o tsv` vs `startDateTime` from 1.4 | KV `updated` **≥** credential `start` |
| 2.3 | Definitive: the Dataverse copy can actually get a token | run the plugin path — check 5.1 below | no 401 |

A mismatch on 2.1 fails as `AADSTS7000215` (invalid client secret) surfaced by the plugin. **The fix
is never to reset only one copy**: reset once, write the returned value to both Key Vault and the
Dataverse env var in the same sitting, then re-run this section.

### Rotating the secret

Capture the reset output into a variable — it cannot be retrieved afterwards — and write all three
copies before the shell exits:

```bash
SECRET=$(az ad app credential reset --id <client-id> --display-name docgen --query password -o tsv) && az keyvault secret set --vault-name <kv> -n entra-client-secret --value "$SECRET" -o none && echo "now write it to sss_DocGenClientSecret (hint ${SECRET:0:3})"
```

Then **force a new container app revision** — this is the step that is easy to get wrong:

```bash
az containerapp revision copy -n <app> -g <rg> --from-revision <current-revision> --revision-suffix <suffix>
```

> `az containerapp revision restart` is **not** enough. The container app references the secret by an
> unversioned Key Vault URL, and the resolved value is cached for the revision's lifetime; a restart
> reuses the cache. The symptom is a rendering service that authenticates the *inbound* call fine and
> then fails its *own* Dataverse connection with `AADSTS7000215` — a 500, not a 401, so it reads like
> a different fault. Only a new revision re-resolves the reference.

Rotation touches three systems, so re-run §2, §3 and §5 afterwards, in that order.

## 3. Azure runtime — blocking

| # | Check | Command | Pass |
|---|---|---|---|
| 3.1 | Container app provisioned | §0 output | `provisioningState` = `Succeeded` |
| 3.2 | Latest revision healthy | `az containerapp revision list -n <app> -g <rg> --query "[?properties.active].{name:name,state:properties.runningState,replicas:properties.replicas}" -o json` | exactly one active revision, `runningState` = `Running` (or `Scaled to 0` if idle) |
| 3.3 | Image tag is the one you just pushed | §0 `image` | matches the intended tag — **not** `:latest` drifting to an older digest |
| 3.4 | Managed identity can pull and read the vault | `az role assignment list --assignee <principal-id> --query "[].roleDefinitionName" -o tsv` | includes `AcrPull` and `Key Vault Secrets User` |
| 3.4b | Deploy app is not the runtime app, and is not Owner | `az role assignment list --assignee <deploy-app-id> --all` and the same for the runtime app id | Deploy app: `Contributor` on the resource group and `AcrPush` on the registry, no other role. Runtime app: no Azure role. On the vendor subscription this fails until [`production-identity.md`](production-identity.md) has been run: `sss-docgen-prd` still holds Owner |
| 3.5 | Health endpoint | `curl -s https://<fqdn>/health` | `{"status":"ok"}` (allow 10–20 s cold start) |
| 3.6 | No startup errors in the last deploy | `az containerapp logs show -n <app> -g <rg> --tail 50` | no repeated secret-resolution or image-pull failures |

## 4. Dataverse configuration — blocking

| # | Check | Source | Pass |
|---|---|---|---|
| 4.1 | All five env vars have **values** | §0 | five rows returned; none empty |
| 4.2 | Values are internally consistent | §0 | `sss_DocGenScope` = `api://<sss_DocGenClientId>/.default`; `sss_DocGenClientId` = the app from §1; `sss_DocGenTenantId` = `az account show --query tenantId` |
| 4.3 | Base URL points at the live container | §0 vs 3.1 `fqdn` | `sss_DocGenApiBaseUrl` = `https://<fqdn>`, no trailing slash, no stale revision hostname |
| 4.4 | Solution version is the one you shipped | `pac solution list` (or `solutions?$filter=uniquename eq 'SSSDocGen'&$select=version`) | matches the package you imported |
| 4.5 | Plugin assembly version bumped | `pluginassemblies?$filter=name eq 'SssDocGen.Plugins'&$select=version,modifiedon` | `modifiedon` is this deploy — **a re-imported assembly with an unchanged version silently keeps the old code** |
| 4.6 | Custom API + step registered | `customapis?$filter=uniquename eq 'sss_GenerateDocument'&$select=uniquename,isprivate` | one row, `isprivate` = false |
| 4.7 | Application user exists and is enabled | admin centre, or `systemusers?$filter=applicationid eq <client-id>&$select=fullname,isdisabled` | one row, `isdisabled` = false |
| 4.8 | Role assigned, and it covers **this** data model | `systemusers(<id>)/systemuserroles_association?$select=name` | includes `SSS DocGen API`; for a Practice Pro (`ts_*`) tenant confirm the `ts_*` read privileges were added — see `tenant-setup.md` §5.3 |
| 4.8b | The render user does **not** hold the seeding role | same query | does **not** include `SSS DocGen Seed`. That role carries template CRUD and belongs to the seeding identity only; on the render user it lets the credential that executes a template's FetchXML rewrite it — `security-and-compliance.md` §4.3 |
| 4.9 | Templates seeded and active | `sss_documenttemplates?$select=sss_code,statecode` | expected count; every intended row `statecode` = 0 (the API serves active rows only) |
| 4.10 | Notes enabled on every target table | `EntityDefinitions(LogicalName='<table>')?$select=HasNotes` | `true` for each distinct `sss_targetentity` |
| 4.11 | Licensing came online — **licensed environments only** | invoke `sss_GetDocGenUsage` (no parameters) | `Status` = `ok`. `not_configured` means `Licensing__PublicKey` never reached the running container; `unlicensed` means it did but no licence row carries a key — `tenant-setup.md` §4.1 and §5.4b |

> **4.11 is not a health check.** DocGen produces every document in every one of those states, by
> design — there is no licence condition that can refuse a render. It is on the blocking list for the
> opposite reason: the licensing layer is *silent* when it is not configured, which is exactly right
> for the free dev and test environments and exactly wrong for a production one that was supposed to
> receive a key and did not. This is the only moment in the whole runbook where that difference is
> visible. Skip it on any environment where `Licensing__PublicKey` was deliberately left unset.

## 5. End to end — blocking

| # | Check | Command | Pass |
|---|---|---|---|
| 5.1 | Full path renders a PDF | `npm run health -- --env <name>` | exit 0; base64 starts `JVBER` |
| 5.2 | `Attach=true` stores a note | invoke `sss_GenerateDocument` with `Attach=true` against a real record | an `annotation` is created; `AnnotationId` returned |
| 5.3 | No warnings | response `Warnings` | empty — a populated `Warnings` means the document was produced but may be wrong |
| 5.4 | Preview path works | template preview button in the app | PDF renders |

> 5.2 is a **separate** test on purpose: the health check does not pass `Attach`, so it never
> exercises note creation. A role missing `prvAppendNote` / `prvAppendTo<target>` passes 5.1 and
> fails the first time a user stores a document.

## 6. Non-blocking, worth knowing

| # | Check | Pass |
|---|---|---|
| 6.1 | Secret expiry > 30 days out (1.4) | else schedule the rotation now — and rotate **all three copies** together |
| 6.2 | `minReplicas` matches the intended cold-start trade-off (§0) | `0` = cheap, 10–20 s first call; `1` = always warm, always billed |
| 6.3 | Log Analytics retention matches `logRetentionDays` (default 90) | as deployed |
| 6.4 | Command-bar button present on each intended table | maker portal |

---

## Failure → cause

| Symptom | Cause | Section |
|---|---|---|
| `401 Unauthorized` acquiring the token, `AADSTS7000215` | Dataverse secret copy is stale | 2 |
| `401` from the rendering service, no other detail | audience configured as `api://<client-id>` instead of the bare GUID | 1.5 |
| HTTP 500 `Failed to connect to Dataverse … AADSTS7000215` **after** a rotation | container app still serving the cached Key Vault secret — it was restarted, not re-revisioned | 2, "Rotating the secret" |
| Plugin fails retrieving an environment variable | one of the five missing, or caller lacks read access to env-var values | 4.1 |
| `0x80040205` storing a document | notes not enabled on the target table | 4.10 |
| Template returns 404 but exists | it is deactivated | 4.9 |
| Behaviour unchanged after a plugin deploy | assembly version not bumped | 4.5 |
| First request slow, rest fast | scale-to-zero cold start, by design | 6.2 |
