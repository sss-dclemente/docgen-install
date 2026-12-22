# SSS DocGen — Tenant Setup Runbook

For the administrators who will stand DocGen up **in your own Azure subscription and Power Platform
tenant**. Everything runs in your environment; nothing is hosted by Simple Smooth Safe. See
[`security-and-compliance.md`](security-and-compliance.md) for the security posture behind these
steps.

Written to be followed from the Azure and Power Platform portals, or with the `az` CLI. Scripted
equivalents live in `infra/` if you would rather automate.

---

## 1. Who needs to do what

Three roles are involved, and it is worth confirming who holds each before starting — the most common
delay is discovering mid-setup that nobody present can consent to an app registration.

| Step | Requires |
|---|---|
| Create the Entra app registration and secret | **Application Administrator** (or Global Administrator) in Entra |
| Create Azure resources and role assignments | **Contributor + User Access Administrator** on the target subscription or resource group |
| Import the solution, create the application user, assign the role | **System Administrator** in the target Dataverse environment |

### Prerequisites

- An Azure subscription, and a resource group you are willing to deploy into
- A Power Platform environment with Dataverse
- The DocGen solution package and container image, supplied by Simple Smooth Safe
- Decide your **region** now — it is a deployment parameter, and it determines data residency

---

## 2. What gets created in your tenant

Nothing here is a black box; each item exists for one reason.

| Resource | Why it exists |
|---|---|
| Entra app registration | One identity used for two things: validating inbound calls to the rendering service, and authenticating that service to Dataverse |
| Key Vault | Holds the app registration's client secret so it is not stored in the container definition |
| Container Registry (ACR) | Holds the rendering service image. Container Apps pulls from here at startup |
| Container Apps environment + app | Runs the rendering service. Scales to zero when idle |
| Log Analytics workspace | Container logs and Application Insights telemetry, `logRetentionDays` retention (default 90) |
| Managed identity (system-assigned) | Lets the container app pull its image and read the Key Vault secret **without** a second credential. It has no Dataverse access |
| Dataverse solution | The custom API, the plugin, the configuration tables (templates, datasets, remittance), the command-bar button. No security role — see §5.3 |
| Dataverse application user | The identity the rendering service uses to query your data |
| Graph `Sites.Selected` + per-site `write` grant | **Only with SharePoint delivery** (§5.7): lets the same app registration upload into the record's SharePoint folder, and nowhere else |

---

## 3. The Entra app registration

**This is the step that most often goes wrong, and the audience setting in 3.3 is why.** Read it
before you start clicking.

### 3.1 Create the application

Single-tenant. It must not be multi-tenant — DocGen is not a multi-tenant service, and widening the
audience adds risk for no benefit.

```bash
az ad app create --display-name "SSS DocGen" --sign-in-audience AzureADMyOrg
```

Record the resulting **Application (client) ID** and your **Directory (tenant) ID**.

### 3.2 Set the Application ID URI

```bash
az ad app update --id <client-id> --identifier-uris "api://<client-id>"
```

### 3.3 Request access-token version 2 — and the audience trap

Set the application to issue v2 access tokens:

```bash
az rest --method PATCH \
  --uri "https://graph.microsoft.com/v1.0/applications/<app-object-id>" \
  --headers "Content-Type=application/json" \
  --body '{"api":{"requestedAccessTokenVersion":2}}'
```

> **The trap.** With v2 access tokens the `aud` claim is the **bare client-id GUID**, *not*
> `api://<client-id>`. The rendering service must therefore be configured with the bare GUID as its
> expected audience. Configure `api://<client-id>` and every call fails authentication with no
> obvious explanation. If you are debugging a persistent 401, check this first.
>
> The token **scope** requested by the plugin is a different string and *does* use the URI form:
> `api://<client-id>/.default`. Both are correct; they are not interchangeable.

### 3.4 Create the service principal and a client secret

```bash
az ad sp create --id <client-id>
az ad app credential reset --id <client-id> --display-name docgen
```

Capture the secret value immediately — it cannot be retrieved later. You will store it in **two**
places (§5.4 explains why), so keep it to hand until both are done.

Set a rotation reminder now. Rotating means resetting the credential and updating both copies
together.

### 3.5 If you will run the supplied CI workflows

The deploy workflow authenticates to Azure with **OIDC**, not a stored secret. That requires a
**federated credential** on an app registration that is **not** the runtime app from §3.1.
`infra/setup-deploy-identity.sh` creates `sss-docgen-deploy-<env>` and grants it `Contributor` on
the resource group and `AcrPush` on the registry. It does not grant Owner, a subscription role, or
any role to the runtime app. The runtime app needs no Azure role: the container’s managed identity
pulls the image and reads Key Vault.

Copy the federated-credential subject from a deploy that already works
(`repo:<org>/<repo>:environment:<env>`, or GitHub’s id-based subject). Do not invent an owner id.
The vendor production app `sss-docgen-prd` still holds subscription Owner; the commands that remove
it, after a dev deploy with the new app has returned `healthz 200`, are
[`production-identity.md`](production-identity.md). Do not grant that shape in a customer tenant.

The workflow references three
repository secrets (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`); if they are
unset, `azure/login` fails in under a second with *"Not all values are present"* and every
subsequent step is skipped.

> Also check the job's GitHub **environment**. If the secrets exist at repository level but the
> environment holds empty copies of the same names, the environment's values win and login keeps
> failing.

### 3.6 Create and assign the `DocGen.Invoke` app role — required

**Skip this and every render returns 403.** The rendering service requires the caller's token to
carry `DocGen.Invoke` in its `roles` claim — an Entra **app role** of type **Application**, which is
what a client-credentials caller like the plugin gets. It is not optional and there is no setting
that turns it off.

The reason it exists: a valid token *for this audience* is not a permission. Any application in your
tenant can ask Entra for one, and the audience is the API's client id — printed in the portal, and
in this document. Before this role, "authenticated" and "authorised" were the same test, on a
service that reads invoices, statements and contact details.

Add the role to the app registration's manifest:

```bash
az rest --method PATCH \
  --uri "https://graph.microsoft.com/v1.0/applications/<app-object-id>" \
  --headers "Content-Type=application/json" \
  --body '{"appRoles":[{
    "id":"'"$(uuidgen)"'",
    "allowedMemberTypes":["Application"],
    "displayName":"DocGen Invoke",
    "description":"Generate documents and read usage through the DocGen API.",
    "value":"DocGen.Invoke",
    "isEnabled":true
  }]}'
```

> `allowedMemberTypes` is **`["Application"]` only** — deliberately. That makes the role assignable
> to service principals and to nothing else. Adding `"User"` would let a directory admin hand it to
> people and groups, so it would arrive in the `roles` claim of a signed-in user's token and every
> such user could render; the callers of this API are the plugin and any automation you run, never an
> interactive user. The service's own check also accepts `scp`/`scope` — a delegated scope, which is
> a different manifest entry (`oauth2PermissionScopes`) that these steps never create. It is kept for
> a possible future delegated-automation caller and is **not** the supported path here.

> `appRoles` is **replaced**, not merged. If the application already has roles, include them in the
> body or you will delete them.

Then assign it to the service principal the plugin authenticates as — which, with the single
registration described in §3.1, is this application's own service principal:

```bash
# Both ids are the SAME service principal here: it is both the caller and the API.
SP=$(az ad sp show --id <client-id> --query id -o tsv)
ROLE=$(az ad sp show --id <client-id> --query "appRoles[?value=='DocGen.Invoke'].id | [0]" -o tsv)

az rest --method POST \
  --uri "https://graph.microsoft.com/v1.0/servicePrincipals/$SP/appRoleAssignments" \
  --headers "Content-Type=application/json" \
  --body "{\"principalId\":\"$SP\",\"resourceId\":\"$SP\",\"appRoleId\":\"$ROLE\"}"
```

An app registration holding an app role on itself looks odd and is correct: §3 deliberately uses one
identity for both sides, so the caller and the resource are the same principal. If you later split
them — a separate registration per calling application, which is the better shape at more than one
caller — assign the role to each caller's `principalId` with `resourceId` still the API's.

**Grant `DocGen.Invoke` only to the service principal(s) that actually call `/render` and `/usage`**
— the Dataverse plugin's identity, plus any automation of yours that renders documents. Do not grant
it tenant-wide, to a group of applications "so it is there when needed", or to any principal you are
not deliberately authorising to read invoices, statements and contact details through this API. Each
assignment is one more identity that can render; the whole point of the role is that the list stays
short and is written down.

> **Seed and render are different identities.** §5.3 splits them: a seeder application user with
> `SSS DocGen Seed` (`roles/docgen-seed.json`), and the runtime application user with the render
> role only. `DocGen.Invoke` is granted to the principal that calls `/render` and `/usage` — the
> plugin — and not to the seeder. An environment that still uses one principal for both follows
> the migration order in §5.3 before the render role is re-synced; re-syncing first removes the
> template CRUD the seeder still needs.

**Assignment is not instant.** A token minted in the seconds after the assignment can still be
missing the claim, and it is cached for its lifetime. If §6 returns 403 immediately after this step,
wait a few minutes and retry before changing anything.

To confirm the assignment took, read it back:

```bash
az rest --method GET \
  --uri "https://graph.microsoft.com/v1.0/servicePrincipals/$SP/appRoleAssignments" \
  --query "value[].{appRoleId:appRoleId, principal:principalDisplayName, resource:resourceDisplayName}" -o json
```

One entry whose `appRoleId` equals `$ROLE` is what you want. This — not a decoded token — is the
authoritative check, and it is what `deployment-verification.md` 1.6/1.7 assert.

The other direction is worth reading too: who *else* holds the role. Swap `appRoleAssignments` for
`appRoleAssignedTo` on the same service principal and every entry should be a `ServicePrincipal` you
recognise as a DocGen caller — no users, no groups, no applications you cannot account for. That is
check 1.8.

> **Do not verify this with `az account get-access-token --resource api://<client-id>`.** It fails
> with `AADSTS65001` (*"the user or administrator has not consented"*), and the failure says nothing
> about your app role: that command asks for a **delegated** token as the signed-in user, through the
> Azure CLI's own client, which nobody has consented to this API. The plugin uses **client
> credentials** with the app's secret, which is a different grant that carries `roles`. Reproducing
> the plugin's token by hand means handling that secret, so read the assignment instead — and take
> the real end-to-end proof from §6, which exercises the path the plugin actually uses.

---

## 4. Azure resources

Deploy with the supplied Bicep template, or create the equivalents by hand. Either way:

1. **Build and push the image first.** The container app cannot start without an image in the
   registry, so image build must precede infrastructure deployment.
2. **Deploy the infrastructure.**
3. **Grant the container app's managed identity access to Key Vault.**

> **First-deploy ordering trap.** The container app is created *with* a system-assigned identity, but
> that identity does not exist until the app is created — so it cannot have been granted
> `Key Vault Secrets User` beforehand. The first deployment can therefore fail while the app tries to
> resolve its secret. This is expected: grant the role to the principal id from the deployment
> output, then re-run the deployment. It succeeds the second time.

`AcrPull` is **not** assigned by the template — grant it (like the Key Vault role) to the app's
identity yourself, or use the supplied setup script which does both. A role assignment created
outside the template must stay outside it, or every re-deploy fails with `RoleAssignmentExists`.
Confirm both role assignments exist before moving on.

### 4.1 The licence public key

If Simple Smooth Safe has issued you a licence key, set one more app setting on the container app:

| Setting | Value |
|---|---|
| `Licensing__PublicKey` | The base64 public key supplied with your licence |

It is a **public** key: it carries no secret, needs no Key Vault, and is safe in a deployment
template or a pipeline variable. It is passed on every deployment, not set once by hand — an ARM
deployment is a full replacement of the container template, so a value it omits is reset rather than
left alone.

Leave it unset on **dev and test environments**. They are not licensed and are not billed, and with
no public key configured the licensing layer is completely dormant there — no checks, no messages,
and no Dataverse calls of any kind.

**Nothing about licensing can stop a document being generated.** Not a missing key, not an expired
one, not an unreachable service. If the key is absent or lapsed, DocGen still produces every
document and reports the fact to administrators, and only to administrators. Whoever is generating a
customer's invoice never sees it.

### 4.2 Two settings the service will not start without

| Setting | Value |
|---|---|
| `Entra__TenantId` | Your directory (tenant) id |
| `Entra__Audience` | The **bare client-id GUID** — not `api://<client-id>`, see §3.3 |

Both ship empty and the container now refuses to start when either is blank, naming the one that is
missing. That is deliberate: an empty tenant id merely breaks the service, but an empty audience
does something quieter and worse — there is nothing to compare `aud` against, so a token minted for
*any* other API in your tenant validates here. A setting whose absence silently removes a check has
to be a startup failure rather than a warning.

### 4.3 How much a failure tells its caller (optional)

| Setting | Value |
|---|---|
| `Diagnostics__ExposeErrorDetail` | `true` (default) or `false` |

DocGen's error responses carry a flattened cause chain in the RFC 7807 `detail` member: the pipeline
stage, and usually the Dataverse fault naming the attribute or the privilege that was actually
missing. It is by far the best diagnostic the service produces, and it is also a description of the
service's internals — table and attribute logical names — handed to whoever called it.

Leave it `true` while you are setting DocGen up; §7 is much harder to use without it. Set it to
`false` on a deployment whose callers are not the people who operate it. The `detail` then contains
the correlation id and nothing else, the response's `title` still classifies the failure, and the
full chain is still written to the log under that same id — where an operator can read it and a
caller cannot. Note that it also flattens the input-validation messages (*"'attach' is only
supported with output 'pdf'"*), which is the cost of the setting rather than a bug.

Either way, the value is reported in the container's startup log, next to the caller-enforcement
mode, so an operator can see the posture without provoking an error to find out.

### 4.4 Caller enforcement — **on by default, and it needs a key**

| Setting | Bicep parameter | Value |
|---|---|---|
| `Caller__Mode` | `callerEnforcementMode` | `Enforce` *(default)*, `Audit`, or `Off` |
| `Caller__SigningKey` | `callerSigningKey` (`@secure()`) | The same random secret as the Dataverse variable `sss_DocGenCallerSigningKey` (§5.4) |
| `Caller__PreviousSigningKey` | `callerPreviousSigningKey` (`@secure()`) | Only while rotating the key; empty otherwise |

`Enforce` refuses, with **403**, a caller who cannot read the record the document is about. It is the
default for new deploys — a control that is only on when somebody remembers to turn it on is off in
most installs — and it is **not free**:

- **Set `callerSigningKey` in the same deployment**, matching §5.4's Dataverse variable exactly.
  Without both halves nothing verifies and every render returns **401**. The container warns about
  exactly this at startup.
- **On an environment that is already live, deploy `Audit` first.** It runs the check and reports who
  *would* be refused without refusing anyone. Move to `Enforce` once that list is empty.
- **`Off` is still a legitimate choice** for an environment that renders templates keyed on a
  non-Dataverse identifier — `Enforce` refuses those, because an id it cannot evaluate is not one it
  may allow.

The signing key is a **Container App secret**, so an ARM deploy that omits it resets it. Pass it on
every deployment rather than setting it by hand. Read §4.1 of
[`security-and-compliance.md`](security-and-compliance.md) for what enforcement does **not** cover
before relying on it.

### Sizing

Defaults are 1 vCPU / 2 GiB (headroom for the PDF renderer), scale-to-zero with a maximum of 20
replicas and 3 concurrent requests each. Scale-to-zero means the first request after an idle period
waits roughly 10–20 seconds while the container starts. If that is unacceptable for interactive use,
raise the minimum replica count — at a cost, since the container then runs continuously.

---

## 5. Dataverse

### 5.1 Import the solution

Import the supplied **managed** solution package through the Power Platform admin centre or `pac`.

> Do **not** attempt to import the hand-authored solution source from the repository directly. It is
> unpacked output rather than an importable artifact, and importing it hits a publishing race that
> leaves the solution half-applied. Use the packaged solution, or create the schema via the
> metadata API.

### 5.2 Create the application user

In the Power Platform admin centre, add an **application user** for the app registration from §3,
using its client id.

### 5.3 Assign security roles — **there are two, and they go to two different identities**

**The solution deliberately ships no security role.** A role is bound to the data model of the
environment it was exported from — a role naming a table your environment does not have fails the
import, and the two product models never coexist. Instead the roles are created in *your*
environment from manifests, with every privilege id resolved from your environment's own metadata.

| Role | Manifest | Assign to |
|---|---|---|
| **SSS DocGen API** (render) | `roles/unit4-psa.json` *or* `roles/practice-pro-365.json` | The **runtime** application user from §5.2 — the identity the container app and the plugin authenticate as |
| **SSS DocGen Seed** | `roles/docgen-seed.json` (one file; it is model-independent) | A **separate** app registration and application user, used only to run `npm run seed` |

```bash
# 1. The render role. Pick the manifest that matches this environment's model.
npm run sync-role -- --manifest roles/unit4-psa.json        --env <env> --create   # Unit4 PSA (invoice / psa_*)
npm run sync-role -- --manifest roles/practice-pro-365.json --env <env> --create   # Practice Pro 365 (ts_*)

# 2. The seed role. Same in every environment, whichever model it runs.
npm run sync-role -- --manifest roles/docgen-seed.json --env <env> --create
```

Run both. Add `--dry-run` first to see the keep/add/remove plan without writing anything.

**Two more roles are for people, not for application users.**

| Role | Manifest | Assign to |
|---|---|---|
| **SSS DocGen User** | `roles/docgen-user.json` | Everyone who presses **Generate**, on top of their ordinary business role. Read on `sss_documenttemplate` (the custom API's execute privilege) and `prvReadEnvironmentVariableValue` |
| **SSS DocGen Template Admin** | `roles/docgen-template-admin.json` | The few people who author templates or use the Document Templates config page. Includes everything in the User role |

```bash
npm run sync-role -- --manifest roles/docgen-user.json           --env <env> --create
npm run sync-role -- --manifest roles/docgen-template-admin.json --env <env> --create
```

> **Template Admin is the same as application-user read access.** The FetchXML a template admin
> writes into `sss_templatedataset` is executed by the render role's application user, and
> `Output=data` returns the rows. Whoever can write that table can therefore read any table the
> render role can read, whatever their own privileges. Assign **Template Admin** only to people you
> would give that read access to, never to the runtime or seeding identities, and do not add its
> privileges to a broad "all users" role. Details and the open items: §4.3c of
> [`security-and-compliance.md`](security-and-compliance.md).
>
> The User role's `prvReadEnvironmentVariableValue` is there because the plugin runs as the calling
> user; on a plain-text client secret it lets them read it (§5.4). Move to `KeyVault` auth mode
> ([`segredo-key-vault.md`](segredo-key-vault.md)) to take the client secret out of that variable.

The render manifests grant reads on the model's source tables, note creation and Append/AppendTo for
`Attach=true`, the Activity set for the optional draft email, and read on the remittance and the two
DocGen configuration tables. They carry **no** Create, Write, Delete or AppendTo on
`sss_documenttemplate` or `sss_templatedataset`: the rendering service only ever reads those, and the
credential that executes a template's FetchXML should not be able to rewrite it. That is the whole
point of the split — see §4.3 of [`security-and-compliance.md`](security-and-compliance.md).

> **Migrating an environment that already runs the single-role install.** `sync-role` applies with
> `ReplacePrivilegesRole`, so re-syncing the render role **removes** the template CRUD it used to
> carry. If you re-sync it before the seeder has its own identity, seeding breaks in between. Do it
> in this order:
>
> 1. `npm run sync-role -- --manifest roles/docgen-seed.json --env <env> --create`
> 2. Create the second app registration and its application user, and assign it **SSS DocGen Seed**
>    (only that role).
> 3. Put that app registration's credentials in the `.env.<env>` the seeding tool uses, and confirm
>    `npm run seed -- --all --env <env> --dry-run` still runs clean.
> 4. Only then re-sync the render role, which drops the eight configuration-table privileges.
>    In any environment other than `dev`/`tst`/`test`/`local`/`sandbox` this removal needs
>    `--yes`; run it with `--dry-run` first and check the listed privileges are exactly those eight.
> 5. Re-run `npm run health -- --env <env>`, and test `Attach=true` explicitly — the health check
>    does not cover it.
>
> **Two privileges are deliberately not in the seed manifest,** because their exact schema-name
> casing could not be verified against live metadata and a misspelled privilege name is *silently*
> not granted: `prvAppend` on `sss_templatedataset` (the `AppendTo` halves are present, and the old
> combined role seeded successfully without it, so it may be unnecessary), and whatever
> `tools/seed-remittance.mjs` needs to create `sss_remittance` rows. If either tool fails on a
> privilege, resolve the name from your own environment's metadata and pass it with `--add`. Run
> `seed-remittance` as an administrator until then.

If you prefer to build the role by hand in the portal, the Practice Pro model needs: read on
`ts_invoice`, `ts_invoiceitem`, `ts_invoiceitemsummary`, `ts_engagement`, `ts_engagementtask`,
`ts_serviceline`, `ts_paymentterm`, `ts_staff`, `ts_timeentry`, `ts_expenseentry`,
`ts_expensecategory`, `ts_artransaction`, `ts_arbatch`, `account` and `contact`, plus `AppendTo`
on `ts_invoice` if you use `Attach=true`. (On Unit4 PSA, invoice **line items** need no separate
privilege — `invoicedetail` has none of its own; access rides on the Invoice privileges.)

Why the tool rather than copying names: privilege names use Dataverse **schema-name** casing,
inconsistent even within one publisher (`prvReadpsa_Invoice` but `prvReadpsa_expenses`), and a
misspelled privilege name is **silently not granted**. The tool resolves names from your
environment's metadata, so that failure mode cannot occur.

> **The privileges most easily dropped by mistake** are `prvAppendNote` and `prvAppendTo<target>`.
> Dataverse needs *both* to attach a note to a record, and an earlier version of this document listed
> only "Create on Note" — which is wrong. Worse, the health check in §6 does **not** exercise
> `Attach=true`, so a role missing them **passes the health check** and then fails the first time
> someone stores a document. Test `Attach=true` explicitly.

See §4.3 and §4.3b of [`security-and-compliance.md`](security-and-compliance.md).

### 5.4 Set the six environment variables

| Variable | Value |
|---|---|
| `sss_DocGenApiBaseUrl` | The container app's HTTPS URL |
| `sss_DocGenTenantId` | Your directory (tenant) id |
| `sss_DocGenClientId` | The application (client) id from §3.1 |
| `sss_DocGenClientSecret` | The client secret from §3.4 — as a **Text** variable |
| `sss_DocGenScope` | `api://<client-id>/.default` |
| `sss_DocGenCallerSigningKey` | See below. **Required for production**, and not part of the solution |

#### The sixth: `sss_DocGenCallerSigningKey` — **required whenever `Caller:Mode` is `Enforce`**

This used to be described here as an optional sixth variable, on the basis that `Caller:Mode`
defaulted to `Off`. **It no longer does: `Enforce` is the default**, in the application's
configuration and in the `callerEnforcementMode` Bicep parameter. Treat this variable as required
for any production install.

`sss_DocGenCallerSigningKey` is **not** part of the shipped solution and is not created by any
tooling — the other five are, this one is not. Create it by hand, as a **Text** variable:

| Variable | Value |
|---|---|
| `sss_DocGenCallerSigningKey` | A random secret of at least 32 characters, matching the container's `callerSigningKey` Bicep parameter exactly |

Generate it with something like `openssl rand -base64 48`, and set the **same** value on the
container through the `@secure()` `callerSigningKey` parameter. Both halves, or neither verifies.

**What happens if you skip it.** The plugin sends no assertion at all, so nothing can verify, and
under the default `Enforce` **every render is refused with 401** — not silently degraded. The
container reports its mode, and warns when the mode is on but the key is empty, in its **startup
log**; read that rather than inferring the state from behaviour. A key that exists but does not match
the container's copy fails the same way.

**If this environment is already live, do not go straight to `Enforce`.** Create both halves of the
key, deploy with `callerEnforcementMode = 'Audit'` first, read the log for the users who *would* be
refused — a user who generates invoices today may hold no privilege at all on the invoice table —
fix their privileges, and only then move to `Enforce`. `infra/prd.bicepparam` is pinned to `Audit`
for this reason: production has no signing keys yet, and leaving the parameter unset would inherit
the Bicep default of `Enforce` and 401 every render. Under `Audit` a missing assertion is logged and
the document is still produced. Read §4.1 of
[`security-and-compliance.md`](security-and-compliance.md) first, **including what enforcement does
not cover**: it checks the root record only, related FetchXML still runs as the application user, and
it depends on §4.4 below.

> **Why the client secret is plain text, and what to do about it.** The plugin reads its
> configuration with `RetrieveEnvironmentVariableValue`, which does **not** resolve Key Vault–backed
> secret variables — and the secret-resolving request is callable only from a Power Automate flow, not
> from a plug-in. So a secret-typed variable would come back empty, and the shipped definition stays
> Text on purpose. Do not flip it. The plug-in can instead read Key Vault itself when
> `sss_DocGenAuthMode` is `KeyVault` ([`segredo-key-vault.md`](segredo-key-vault.md)); until that
> cutover is done in *this* environment, **item 4.4** in
> [`security-and-compliance.md`](security-and-compliance.md) still applies and the two mitigations
> below are still yours:
>
> - **Strip `prvReadEnvironmentVariableValue` from every role that does not need it.** It is the
>   privilege that reads an environment variable's *value*, and it exposes this secret **and**
>   `sss_DocGenCallerSigningKey` above. §4.4 has the least-privilege table.
> - **Rotate the client secret in BOTH places, every time**: Key Vault `entra-client-secret` (the
>   container app's copy) and this `sss_DocGenClientSecret` variable (the plugin's copy). Updating one
>   and not the other leaves a live credential behind and breaks one of the two paths. Reset the Entra
>   credential with `--append` so the old secret stays valid while you update the copies, and remember
>   that writing Key Vault only takes effect on a **new container revision** — a restart reuses the
>   cached value. §4.4 of [`security-and-compliance.md`](security-and-compliance.md) has the detail;
>   ask Simple Smooth Safe for the full runbook before your first rotation.

### 5.4b Install the licence key

Skip this on dev and test environments, and on any environment where §4.1 left
`Licensing__PublicKey` unset.

1. Open the **DocGen Licence** table (`sss_docgenlicense`).
2. Create a row. Put a description in the name — `"<your firm> — PROD — term to <date>"` reads well
   in a list — and paste the key supplied by Simple Smooth Safe into **Licence Key**.
3. Paste it whole. It is long, and line breaks introduced by email or a ticket system are stripped
   automatically, so a wrapped key is fine — a truncated one is not.

Renewing later is "add a new row", not "edit this one". The most recent active row wins, and keeping
the old one preserves the record of what was in force when.

### 5.5 Enable notes on your target tables

Any table you generate documents *for* must have **notes (attachments) enabled**, or storing a
document fails with `0x80040205`. This is a table setting in the maker portal and cannot be changed
by the solution.

### 5.6 Register the command-bar buttons (optional)

The solution ships one button, on the `invoice` table. The script behind it is table-agnostic — it
finds the active templates whose target is the current table — so the same button works on any table
a template targets. Those buttons are **not** in the solution on purpose: a command names its table,
and a solution carrying commands on `incident`, `msdyn_workorder` or `msdyn_project` would not import
into an environment without Customer Service, Field Service or Project Operations. (The `invoice`
button already makes the solution reference Sales; if your environment has no `invoice` table the
import may warn about it — the runtime still installs and the other buttons below are unaffected.)

Add the buttons with one command, run by whoever runs `seed`, **after** the templates are seeded:

```bash
npm run register-commands -- --env <env> --dry-run   # what it would add, per table
npm run register-commands -- --env <env>             # add them, then publish
```

For every table an **active** template in that environment targets, it adds a form command-bar button
"Generate Document" (`SssDocGen.generate` in `sss_docgen_generate.js`, shown in every app that
contains the table — the same shape as the shipped invoice button). It skips a table the
environment does not have, and a table that already has a DocGen button, so a second run writes
nothing. `--entity <table>` limits it to named tables; `--from-manifests` uses the repository's
templates instead of the environment's; `--solution <name>` puts the buttons in an unmanaged solution
of your own (one per product line, if you move them between environments by export) — it refuses
`SSSDocGen` for the reason above; `--no-publish` leaves the publish to you.

> Not yet run against a real environment. Use `--dry-run` first, then check one button in a dev
> environment before running it anywhere else.

Templates can declare **runtime prompts** (an as-of date, a period): the button then asks for them
in a small dialog (`sss_docgen_prompt.html`, in the solution from 1.0.0.9) before generating. That
needs the `sss_parameters` column — in the zip from 1.0.0.9 (current: 1.0.0.11), or `npm run migrate-schema -- --env <env>`
step 9 for an environment upgraded without re-importing. Until it exists, every template simply
generates without asking.

### 5.7 SharePoint delivery (optional — only for templates with `sss_deliverytarget = sharepoint`)

The `sharepoint` delivery target uploads the PDF into the record's own SharePoint folder — the one
Dataverse document management shows on the record's **Documents** tab — through Microsoft Graph, as
the **same app registration** from §3. Nothing is added in Azure. Skip this section unless a template
asks for it.

1. **Dataverse document management** must already be set up for every table you deliver for
   (Power Platform admin center or Advanced Settings > Document Management > *Document Management
   Settings*). Each record also needs its folder (`sharepointdocumentlocation`): Dataverse creates it
   the first time someone opens the record's Documents tab. A record without one fails with
   *"has no active SharePoint document location"* — the document is not silently stored elsewhere.
2. **Graph application permission — `Sites.Selected`, nothing broader.** App registration > *API
   permissions* > *Add a permission* > *Microsoft Graph* > *Application permissions* >
   `Sites.Selected` > *Grant admin consent*. On its own it gives access to **no** site.
3. **Grant `write` on each site that holds DocGen document libraries** (a SharePoint/Global admin,
   or an app holding `Sites.FullControl.All`):

   ```http
   GET  https://graph.microsoft.com/v1.0/sites/contoso.sharepoint.com:/sites/crm?$select=id
   POST https://graph.microsoft.com/v1.0/sites/{site-id}/permissions
   Content-Type: application/json

   { "roles": ["write"],
     "grantedToIdentities": [{ "application": { "id": "<entraClientId>", "displayName": "SSS DocGen" } }] }
   ```

   or `New-MgSitePermission -SiteId $siteId -BodyParameter @{ roles=@("write"); grantedToIdentities=@(@{ application=@{ id="<entraClientId>"; displayName="SSS DocGen" } }) }`.
   `write` is the least role that can upload; `read` is not enough and `manage`/`fullcontrol` are
   more than needed. Do **not** use `Sites.ReadWrite.All`: it works, and it opens every site in the
   tenant to the rendering service.
4. **Turn it on:** deploy with `enableSharePointDelivery: true` (sets `Delivery__SharePoint__Enabled`).
   Off, a `sharepoint` template fails naming that switch.

The application user also needs **Read on Document Location and SharePoint Site**
(`prvReadSharePointData`) — already in the supplied render-role manifests.

The upload path is `{library}/{record folder}/{file name}` with *replace* on conflict, so a retried
request overwrites the same file (a new version in a versioned library), never a second file. The
response's `location` is the file's SharePoint URL; nothing is written to Dataverse.

### 5.8 Sending the email (optional — only for templates with `sss_emaildelivery = send`)

`sss_emaildelivery` on a template chooses `none`, `draft` or `send`. Blank keeps the environment-wide
`Delivery:CreateDraftEmail` behaviour (default: no email), so upgrading changes nothing. `send`
creates the same draft as `draft`, addressed, and then issues Dataverse `SendEmail`:

| | |
|---|---|
| **From** | The queue in `emailSenderQueueId` (Bicep; `Delivery__EmailSenderQueueId`). The application user has no mailbox, so it cannot be the sender |
| **To** | The record itself for `account`, `contact`, `lead`; otherwise the record's `customerid` |

What the admin sets up:

1. A queue with a mailbox **approved and enabled for server-side synchronization** (outgoing email).
2. Give the DocGen application user access to send from it — make it a member of the queue, and
   confirm in a test send that no "send as another user" privilege is missing in your org.
3. Deploy with `emailSenderQueueId: '<queueid>'`.

Every failure is **fail-safe**: no sender configured, no recipient, or `SendEmail` refused — the
note is already stored, the draft is kept for a person to send, and the response carries a warning.
With an idempotency key, a retried request finds the first attempt's note and does not send again;
**without one, a retry sends again** — Power Automate bulk runs should pass a key.

---

## 6. Verify

1. **Service health:** the rendering service exposes an unauthenticated health endpoint that should
   return `{"status":"ok"}`.
2. **End-to-end:** invoke `sss_GenerateDocument` with a template code and a real record id. A
   successful base64 PDF begins with `JVBER` (that is `%PDF` encoded) — the supplied health-check
   tool asserts exactly this.

   A **403** here means the token reached the service and was rejected for lacking `DocGen.Invoke` —
   §3.6. A **401** means it was not accepted at all, which is almost always the audience trap in
   §3.3. The two are worth telling apart before changing anything: they are different steps.
3. **Generate with `Attach=true` as a separate test.** The health check does not pass `Attach`, so it
   never exercises note creation — the one path that depends on the `Append`/`AppendTo` privilege pair
   discussed in §5.3. A role missing those passes step 2 and fails here.
4. **Check the response's `Warnings` field.** Empty is what you want. If it is populated, the
   document was produced but may be wrong — see
   [`usage-and-customization.md`](usage-and-customization.md). Licensing never appears here.
5. **Licensing — only if you set `Licensing__PublicKey` in §4.1.** Invoke `sss_GetDocGenUsage` (it
   takes no parameters) and read `Status`:

   | `Status` | Means |
   |---|---|
   | `ok` | The key is installed, valid, and issued for this environment. Done |
   | `not_configured` | `Licensing__PublicKey` never reached the running container — §4.1 |
   | `unlicensed` | The public key is set but no licence row carries a key — §5.4b |
   | `expired` | Valid, past its term. Contact Simple Smooth Safe about renewal |

   **This step is not about whether DocGen works.** It works in every one of those states. It is here
   because the licensing layer is deliberately silent when it is not configured, so an environment that never
   received its key looks exactly like one that was never meant to have one — and the only moment
   anyone would notice is this one.

Allow for the cold start on the first call.

---

## 7. When it does not work

| Symptom | Cause |
|---|---|
| 401 from the rendering service, no other detail | The audience is configured as `api://<client-id>` instead of the bare GUID — §3.3 |
| 403 from the rendering service on every call, including `/usage` | The caller's token does not carry `DocGen.Invoke`. Either the app role was never assigned, or the token predates the assignment — §3.6 |
| The container will not start, log names `Entra:TenantId` or `Entra:Audience` | Working as intended. Neither has a safe default; set both — §4.2 |
| Errors return only a correlation id in `detail` | `Diagnostics__ExposeErrorDetail` is `false`. The full cause is in the container log under that id — §4.3 |
| Plugin fails retrieving an environment variable | One of the five solution-defined ones in §5.4 is missing, the caller lacks read access to environment variable values, or — for the client secret specifically — it was created as a Secret (Key Vault) variable rather than Text, which reads back empty. The error message names this cause when it is the secret |
| **401 on every render, for everyone, immediately after install** | `Caller:Mode` is `Enforce` (the default) and the two halves of the signing key do not match — usually because `sss_DocGenCallerSigningKey` was never created. The container's **startup log** warns about exactly this. Create it and set the container's `callerSigningKey` to the same value — §5.4 and §4.4 |
| 403 on a render that used to work, naming the caller | `Enforce` is doing its job: that user cannot read the target record. Either grant them read on it, or deploy `Audit` while you work through the list — §4.4 |
| 403 on a template keyed on a non-Dataverse identifier | `Enforce` refuses an id it cannot evaluate. Render those templates from an environment where `Caller:Mode` is `Off` — §4.1 of `security-and-compliance.md` |
| Seeding fails writing a template row, but rendering works | The seeding credential holds the render role rather than `SSS DocGen Seed`. The render role is read-only over the configuration tables by design — §5.3 |
| `0x80040205` when storing a document | Notes are not enabled on the target table — §5.5 |
| First deployment fails resolving the Key Vault secret | Expected on first run. Grant `Key Vault Secrets User` to the container app identity and re-deploy — §4 |
| `azure/login` fails in ~1 second, *"Not all values are present"* | The three Azure secrets are unset, or the GitHub environment holds empty copies — §3.5 |
| Workflow jobs fail in seconds with no runner and no logs | Not a configuration problem: no runner was allocated. On a private repository this usually means exhausted Actions minutes or a spending limit |
| Solution import hits a publishing race | Create the schema via the metadata API rather than importing hand-authored source |
| Template returns 404 but exists | It is deactivated. The API serves active rows only |
| First request very slow, subsequent ones fast | Scale-to-zero cold start, by design — §4 |

---

## 8. After setup

- [`usage-and-customization.md`](usage-and-customization.md) — generating documents, the API contract,
  and authoring or changing templates
- [`security-and-compliance.md`](security-and-compliance.md) — hand to your security team; §4 lists
  open items and the mitigations you can apply immediately
- [`cost-efficiency.md`](cost-efficiency.md) — what this costs at volume and which levers matter
