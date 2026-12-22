# SSS DocGen — Plugin Registration (sss_GenerateDocument, sss_GetDocGenUsage)

How to register `SssDocGen.Plugins.dll` and bind its two plug-in types to their custom APIs:
`GenerateDocumentPlugin` → `sss_GenerateDocument` and `GetDocGenUsagePlugin` → `sss_GetDocGenUsage`.
The plugin is a thin HTTP proxy: it acquires an Entra client-credentials token and forwards
the request to the DocGen API's `POST /render` endpoint. All business logic lives in the API.

## Prerequisites

- Built, strong-name-signed assembly: `src/SssDocGen.Plugins/bin/Release/net462/SssDocGen.Plugins.dll`
  (`dotnet build -c Release src/SssDocGen.Plugins`)
- Power Platform CLI (`pac`) authenticated against the target environment
  (`pac auth create --environment <env-url>`), or the classic Plugin Registration Tool (PRT)
- The `sss_GenerateDocument` and `sss_GetDocGenUsage` custom APIs already exist in the environment (created by the solution)
- The environment variables in §3 exist and the required ones have values (the plug-in reads eight; four are required in every mode, see the table)

## 1. Register the plugin assembly (sandbox isolation)

With `pac`:

```bash
pac plugin push \
  --pluginId <assembly-guid> \
  --pluginFile src/SssDocGen.Plugins/bin/Release/net462/SssDocGen.Plugins.dll \
  --type Assembly
```

`--pluginId` is **required** (pac 2.5.1 fails with `A required argument --pluginId is missing`),
and `--type` defaults to `Nuget`, so it must be set to `Assembly` explicitly. There is no `--id`
alias. Find the assembly guid in your own environment
with `pac plugin list` or from the `pluginassemblies` table.

Because `--pluginId` names an existing assembly, this is the **update** path - it is what to use
when redeploying a new build. Use PRT for a first-time registration in a fresh environment.

Or with PRT: **Register > Register New Assembly**, select `SssDocGen.Plugins.dll`,
isolation mode **Sandbox**, location **Database**. Both are mandatory for online environments.

Either route creates `plugintype` records for `SssDocGen.Plugins.GenerateDocumentPlugin` and `SssDocGen.Plugins.GetDocGenUsagePlugin`.

## 2. Bind the plugin types to the custom APIs

Custom APIs are not bound with a plugin step. Instead, set the **Plugin Type**
(`plugintypeid`) on the `customapi` record for each message: `sss_GenerateDocument` →
`SssDocGen.Plugins.GenerateDocumentPlugin`, `sss_GetDocGenUsage` →
`SssDocGen.Plugins.GetDocGenUsagePlugin`. Steps below show `sss_GenerateDocument`; repeat for the other:

- **make.powerapps.com**: open the solution > **Custom API** `sss_GenerateDocument` >
  edit > set **Plugin Type** to `SssDocGen.Plugins.GenerateDocumentPlugin` > save.
- **PRT**: locate the custom API under the message browser is not supported; use the
  maker portal or Web API instead:

```bash
# Web API alternative (ids retrieved via GET on customapis / plugintypes)
PATCH {env-url}/api/data/v9.2/customapis(<customapi-id>)
{ "PluginTypeId@odata.bind": "/plugintypes(<plugintype-id>)" }
```

No SdkMessageProcessingStep registration is needed; Dataverse invokes the bound plugin
type on the main operation of the custom API message.

## 3. Environment variables

The plug-in reads eight (constants `Env*` in `DocGenApiClient`). Seven come through
`RetrieveEnvironmentVariableValue` (current value overrides default). `sss_DocGenCallerSigningKey`
and `sss_DocGenAuthMode` are read optionally: absent means off / `ClientSecret`. Only five definitions
ship in the solution (`ApiBaseUrl`, `ClientId`, `ClientSecret`, `Scope`, `TenantId`); the other three
have no definition in the solution; the schema migration SSS runs for your
environment creates them (definitions only, never values). Every one is a **Text** variable.

> **Do not switch `sss_DocGenClientSecret` to a Secret (Key Vault) variable.**
> `RetrieveEnvironmentVariableValue` does **not** resolve those, and
> `RetrieveEnvironmentVariableSecretValue` is not callable from a plug-in — Microsoft limits it
> to Power Automate, Copilot Studio and custom connectors. A Secret-typed variable comes back
> empty and every render fails. The env-var **type is immutable** once created; if yours is
> Secret, delete and recreate it as Text under the same schema name.
>
> The way off the Text copy is `sss_DocGenAuthMode` = `KeyVault` plus `sss_DocGenKeyVaultUri`,
> both still **Text**. The plug-in then reads `entra-client-secret` from Key Vault with its
> managed identity and does not read `sss_DocGenClientSecret` at all. That cutover is manual and
> is not done by registering the assembly.
>
> The assembly in solution **1.0.0.12** does read `sss_DocGenAuthMode`. Switch the mode only in
> an environment whose registered plug-in is that build or newer, and only after the managed
> identity in [`segredo-key-vault.md`](segredo-key-vault.md) is bound. The order — turn the mode
> on, render once, clear `sss_DocGenClientSecret`, record the date — is
> [`keyvault-cutover.md`](keyvault-cutover.md). It does not flip production by itself.
> [`security-and-compliance.md`](security-and-compliance.md) §4.4 is the risk until the date is
> recorded.

| Schema name | Type | Purpose | Example |
|---|---|---|---|
| `sss_DocGenApiBaseUrl` | Text | Base URL of the DocGen API (ACA app), no trailing slash needed | `https://sss-docgen.<region>.azurecontainerapps.io` |
| `sss_DocGenClientSecret` | **Text** (see note above) | Client secret, only while `sss_DocGenAuthMode` is unset or `ClientSecret` | the secret value itself. Not read in `KeyVault` mode |
| `sss_DocGenAuthMode` | Text, optional; definition created by the schema migration | `KeyVault` to read the secret from Key Vault; `ClientSecret` or absent keeps the row above | `KeyVault` after the cutover |
| `sss_DocGenKeyVaultUri` | Text, optional; definition created by the schema migration | Vault that holds `entra-client-secret`. Required when the mode is `KeyVault` | `https://<vault>.vault.azure.net` |
| `sss_DocGenTenantId` | Text | Entra tenant (directory) ID | `2f4a...-....` |
| `sss_DocGenClientId` | Text | Application (client) ID of the app registration | `9b1c...-....` |
| `sss_DocGenScope` | Text | OAuth scope requested for the token | `api://<app-id>/.default` |
| `sss_DocGenCallerSigningKey` | **Text**, optional; definition created by the schema migration | Key the caller assertion is signed with (§4); must equal the container's `callerSigningKey` | a long random string |

> **Where the definitions come from.** The first five (`ApiBaseUrl`, `TenantId`, `ClientId`,
> `Scope`, `ClientSecret`) are what an install writes values for. `sss_DocGenAuthMode`,
> `sss_DocGenKeyVaultUri` and `sss_DocGenCallerSigningKey` have XML under
> `solution/src/environmentvariabledefinitions/`, and those files are in the zip, but they are
> **not** solution root components, so importing the zip does not create them and does not set
> `KeyVault`. `migrate-schema` step 8 creates the three as **Text definitions and never values**.
> Until that has run, the plug-in treats each as absent, which keeps `ClientSecret` mode.
>
> **`sss_DocGenCallerSigningKey` must be Text, not Secret** — same reason as the client secret
> above: `RetrieveEnvironmentVariableValue` does not resolve a Secret-typed variable, so the
> plug-in would read it as empty and silently send no assertion, which `Caller:Mode=Enforce`
> then refuses with 401. The type is immutable once created
> ([`security-and-compliance.md`](security-and-compliance.md) §4.1, §4.4).

> **App registration note:** the same Entra app registration serves three roles —
> (1) the token **audience** configured on the DocGen API (ACA) for JWT validation,
> (2) the identity in the client-credentials flow (`sss_DocGenClientId` + secret), and
> (3) the **Dataverse application user** the API uses to call Dataverse. Keep them in sync.

## 4. Custom API contract (for reference)

Source of truth: `solution/src/customapis/*/` and the plug-ins' `InputParameters` / `OutputParameters`.

### `sss_GenerateDocument` (bound plugin: `SssDocGen.Plugins.GenerateDocumentPlugin`)

| Direction | Parameter | Type | Notes |
|---|---|---|---|
| In | `Code` | String | Template/document code; required, non-empty |
| In | `EntityId` | String | Target record id (GUID as string); required, non-empty |
| In | `Attach` | Boolean | Optional, default **false**. Forwarded as `attach`; when true the API stores the PDF as an annotation on the record |
| In | `Output` | String | Optional, default `pdf`. Forwarded as `output` — `pdf`, `html`, `data`, `xlsx` or `docx`. Omitted from the request body when null, so existing callers are unaffected |
| In | `Parameters` | String | Optional JSON **object** of extra dataset tokens; each key substitutes into dataset FetchXML as `@key@`. Spliced into the request body; anything that is not a JSON object is rejected |
| In | `IdempotencyKey` | String | Optional. Forwarded as `idempotencyKey`; makes a retry stop storing a second copy of the document. **Added to the custom API's request parameters by the schema migration** — the plugin reads it defensively, so an environment that has not been updated keeps working and simply never sends one |
| In | `PdfPassword` | String | Optional. Forwarded as `pdfPassword`, untrimmed; traced only as `(set)`. Added by the schema migration; read defensively |
| In | `PdfPermissions` | String | Optional. Forwarded as `pdfPermissions`. Added by the schema migration; read defensively |
| In | `MergeWith` | String | Optional. Forwarded as `mergeWith`. Added by the schema migration; read defensively |
| Out | `FileBase64` | String | Generated file content (PDF, XLSX or DOCX), base64. Null for `html`/`data` |
| Out | `FileName` | String | Suggested file name |
| Out | `AnnotationId` | String | Annotation id if the API stored the file; null unless `Attach` was true |
| Out | `Content` | String | Rendered HTML (`Output=html`) or the enriched data tree as JSON (`Output=data`); null for `pdf`/`xlsx`/`docx` |
| Out | `Location` | String | Where the document was stored when delivery returns a link instead of writing a note (blob target); null otherwise |
| Out | `Warnings` | String | Non-fatal problems, newline-joined; null when there were none. The API returns these as a JSON array, which the plugin joins because a custom API response property is a String |

### `sss_GetDocGenUsage` (bound plugin: `SssDocGen.Plugins.GetDocGenUsagePlugin`)

Read-only; no inputs. Execute privilege `prvReadsss_docgenlicense`. Reports licence entitlement and usage and never blocks generation.

| Direction | Parameter | Type | Notes |
|---|---|---|---|
| Out | `Status` | String | `ok`, `expired`, `unlicensed` or `not_configured` |
| Out | `Customer` | String | Customer named in the signed licence key; empty without a valid key |
| Out | `OrganizationId` | String | This Dataverse organization id |
| Out | `Mode` | String | `direct` or `oem` |
| Out | `Isv` | String | Partner code for an OEM licence; unset on a direct licence |
| Out | `Sku` | String | `DocGen` or `DocGen+DMS`; a billing label, not a switch |
| Out | `TemplatesActive` | Integer | Active templates; unset when unknown, never 0 |
| Out | `TermEnd` | String | Last day of the licensed term, `YYYY-MM-DD`, inclusive |
| Out | `Warnings` | String | Entitlement warnings, newline-joined; null when none |

The full semantics of `Attach`, `Output` and `Warnings` — including which combinations return
400 — are in [`usage-and-customization.md`](usage-and-customization.md) §2. This table is the
plugin's view of the same contract.

### Caller assertion — optional to the *plugin*, required by the container's default

When the Dataverse environment variable **`sss_DocGenCallerSigningKey`** holds a value, the plugin
additionally signs an assertion naming the user who invoked it and sends it with every render. It is
read defensively and is not one of the variables `Connect()` requires (its definition is created by the schema migration), so a plugin in an environment that
has not defined it still loads, still runs, and sends a byte-identical request body.

**That is a statement about the plugin, not about whether anything works.** The container's
`Caller:Mode` now defaults to **`Enforce`**, and under `Enforce` a request carrying no assertion is
refused with **401**. So an environment that skips this variable does not "behave exactly as before"
end to end — it renders nothing. Create it, and set the container's `callerSigningKey` to the same
value. See §5.4 of [`tenant-setup.md`](tenant-setup.md).

It signs `context.InitiatingUserId`, not `context.UserId`: `UserId` is whoever the step registration
or an inbound `MSCRMCallerID` made it, so it is configurable by whoever registers the step and is the
wrong basis for a security decision. Both are traced so a divergence is diagnosable.

The key must match `Caller:SigningKey` on the container (Bicep: `callerSigningKey`) **exactly** — a
mismatch verifies no better than an absence — and the container's `Caller:Mode` decides whether the
assertion is merely recorded (`Audit`) or enforced (`Enforce`, the default). See §4.1 of
[`security-and-compliance.md`](security-and-compliance.md) — including what enforcement does not
cover.

These are not custom API parameters, so unlike `IdempotencyKey` below they need no metadata change in
any environment.

`IdempotencyKey` is the one parameter in this table that needs an environment change before it does
anything: the schema migration adds it (optional String) to `sss_GenerateDocument`, and it must
have run in each environment. Since `SSSDocGen` 1.0.0.11 the package declares it too, so a clean install of
1.0.0.11 or later has it without the migration; 1.0.0.10 and earlier do not. Until it is added, the plugin's
`InputParameters` simply never contains it, `idempotencyKey` is omitted from the request body, and
every render behaves exactly as it did before — which is why the plugin reads it with the same
defensive lookup as every other optional input rather than requiring it.

A 429 from the API is turned into its own message rather than the generic HTTP wrapper, because it
is the one failure here that is neither a defect nor a misconfiguration: the service was at capacity
and the same request will succeed shortly. The message says so, and repeats the `Retry-After` delay
when the response carried one.

Errors from the API (problem+json `title`/`detail`), timeouts and network failures surface
as `InvalidPluginExecutionException` messages to the caller. `Warnings` is the exception: it is
non-fatal by definition — the document was still produced — so it never throws. Plugin trace logs
record URL, HTTP status and duration — never the secret or the access token.

## 5. Smoke test

```bash
POST {env-url}/api/data/v9.2/sss_GenerateDocument
{ "Code": "<template-code>", "EntityId": "<record-guid>" }
```

Expect `FileBase64`, `FileName` and (with the defaults above) a null `AnnotationId`, `Content`
and `Warnings` in the response. A populated `Warnings` means the document was produced but may be
wrong — do not treat the 200 as proof of correctness. To exercise note creation, repeat with
`"Attach": true` and expect an `AnnotationId`; that is the only path needing the
`prvAppendNote` / `prvAppendTo<target>` privilege pair. On failure, check the Plugin Trace Log
(enable via Settings > Administration > System Settings > Customization).
