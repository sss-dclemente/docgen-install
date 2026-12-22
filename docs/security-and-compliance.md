# SSS DocGen — Security & Compliance

Written to answer a security review directly. It states what the system does, what it does **not**
do, where it draws its security boundaries by design, and where it currently falls short of its own
target design — including items still open. If you are evaluating DocGen for your organisation, §4 is
the section to read first, and nothing in it is hidden elsewhere.

Companion documents: [`tenant-setup.md`](tenant-setup.md) (how your admins deploy it),
[`cost-efficiency.md`](cost-efficiency.md) (cost at volume).

---

## 1. Deployment model and data residency

**DocGen is deployed into your own Azure subscription and your own Power Platform tenant.** Simple
Smooth Safe supplies the container image, the Dataverse solution and this documentation. We do not
host a shared service, and there is no multi-tenant component.

The consequence is the most important fact in this document:

> **No customer data leaves your tenant.** The rendering service runs in your subscription, queries
> your Dataverse, and returns the document to your caller. No document, record or field value is
> transmitted to Simple Smooth Safe or to any third party.

There are no sub-processors beyond Microsoft (Azure and Power Platform), both of which you already
have a relationship with.

### Egress — every external host contacted

| Host | Purpose | Called by |
|---|---|---|
| `login.microsoftonline.com` | OAuth2 token acquisition (client credentials) | Dataverse plugin, and the API for its Dataverse connection |
| `<your-org>.crm*.dynamics.com` | Reading template config and running the FetchXML queries | Rendering service |
| `<your-registry>.azurecr.io` | Pulling the container image at startup | Azure Container Apps |

One further host appears **only if you enable blob delivery** (`enableBlobDelivery`, off by
default): `<your-storage-account>.blob.core.windows.net`, written to by the rendering service. See
§3.

**Only if you enable SharePoint delivery** (`enableSharePointDelivery`, off by default), the
rendering service also calls `graph.microsoft.com` (upload) and acquires a Graph token from
`login.microsoftonline.com`. See §3.

Chromium renders from an in-memory HTML string, and this is **enforced, not merely intended**: the
renderer disables JavaScript and aborts every request the page attempts other than `data:` URIs
(`src/SssDocGen.Api/Services/PdfRenderer.cs`). A template referencing an external URL therefore
produces no outbound request at all — the reference is simply dropped. The guard is covered by a
test that renders against a local listener and asserts nothing arrives, so it cannot regress
silently. This matters because the rendering container holds a managed identity: without it, a
template body would be a route to the network the container sits in.

### Region

The deployment region is a parameter (`location`, defaulting to the resource group's region), so
data residency is your choice at deploy time. Nothing pins the service to a region we control.

---

## 2. Identity model

Two distinct identities, with deliberately different jobs.

**1. An Entra app registration** — single-tenant (`--sign-in-audience AzureADMyOrg`), created in your
tenant. It serves two purposes at once:

- **Inbound:** the rendering service validates bearer tokens issued for this application.
- **Outbound:** the same application authenticates to Dataverse, via a client secret, as a Dataverse
  *application user*.

**2. The container app's system-assigned managed identity** — used only for infrastructure: pulling
the image from your registry (`AcrPull`) and reading the client secret from your Key Vault
(`Key Vault Secrets User`). It has **no** Dataverse access.

### What token validation checks — and what it does not

The service validates the token's **issuer** (your tenant) and **audience** (the application), plus
signature and lifetime. It then requires the token to carry **`DocGen.Invoke`** in its `roles` claim
— an Entra app role of type **Application**, which is what a client-credentials caller such as the
plugin presents. `/render` and `/usage` are both behind it; only `/healthz` is anonymous. There is no
configuration that disables the check.

The role is what separates *authenticated* from *authorised*. Issuer and audience alone do not: any
application in your tenant may request a token, and the audience is the API's client id, which is
not a secret. The role must be assigned deliberately, **only to the plugin and automation service
principals that actually call `/render` and `/usage`** — not to every application in the tenant, and
not to users or groups. See §3.6 of [`tenant-setup.md`](tenant-setup.md), which is a required setup
step, not an optional hardening one, and checks 1.6–1.8 of
[`deployment-verification.md`](deployment-verification.md), which read the assignment back.

The check also accepts `DocGen.Invoke` in the token's `scp`/`scope` claim (a delegated scope). That
is retained for a possible future delegated-automation caller; it is not the documented deployment
path, and the setup steps grant an Application-type app role only.

> **Seed and render are different identities.** The Dataverse role split is §4.3: the runtime
> identity is read-only on the template tables, and `roles/docgen-seed.json` holds the template
> CRUD. `DocGen.Invoke` stays on the principal that calls `/render` and `/usage` — the plugin —
> and is not granted to the seeder. The migration for an environment that still uses one principal
> for both is §5.3 of [`tenant-setup.md`](tenant-setup.md). It has not been applied to a live
> environment yet.

What it still does not check is the **end user** behind an app-only call. That is a separate control
with its own trade-offs; see §4.1.

The two settings that make issuer and audience validation mean anything — `Entra:TenantId` and
`Entra:Audience` — are now startup requirements: the container refuses to start with either blank,
naming the missing one. An empty audience is the reason. It does not disable validation loudly; it
leaves `ValidateAudience` with nothing to compare against, so a token minted for a different API in
the same tenant would be accepted.

Because the app registration is configured for access-token version 2, the expected `aud` is the
**bare client-id GUID**, not `api://<client-id>`. This trips up most first deployments; see
[`tenant-setup.md`](tenant-setup.md).

---

## 3. What is stored, and where

**By default, nothing is persisted.** A generation request returns the document to the caller and
stores nothing.

| Data | Where it lives | Retention |
|---|---|---|
| Generated document | Returned to the caller. Stored as a Dataverse **note** (annotation) *only* when the caller passes `Attach=true` | Your Dataverse retention policy |
| Template configuration | Dataverse (`sss_documenttemplate`, `sss_templatedataset`) | Your Dataverse retention policy |
| Client secret | Your Key Vault, referenced by the container app **and** a plain-text Dataverse environment variable — see §4.4 | Until rotated |
| Generated PDFs | **Only if blob delivery is enabled** — a storage account in your subscription, see below | `blobRetentionDays`, default 7 years |
| Generated PDFs | **Only if SharePoint delivery is enabled** — the record's SharePoint folder in your tenant, see below | That library's own retention |
| Container logs | Log Analytics workspace in your subscription | `logRetentionDays`, default 90 days |

**In the default configuration no blob storage, database or file share is provisioned.** The
rendering service is stateless: it holds a document in memory for the duration of one request, and
Chromium runs from the container's ephemeral filesystem and writes no document output to disk.

**If you enable blob delivery, that changes and you should review it as a document store.**
Setting `enableBlobDelivery` (Bicep, default `false`) provisions a storage account in your
subscription and the `blob` delivery target writes each generated PDF to it. `docs/cost-efficiency.md`
recommends this mode for volume, so it is a realistic configuration rather than a corner case:

| | |
|---|---|
| What is stored | The generated PDF, in container `documents` (`Delivery:Blob:Container`) |
| Retention | `blobRetentionDays`, **default 2555 days (7 years)**, applied as a lifecycle delete rule |
| Access | Public access disabled, shared-key access disabled, TLS 1.2 minimum. The container app's managed identity with the Storage Blob Data Contributor role is the only way in |
| How the link is issued | A **user-delegation SAS** URL returned to the caller, valid for `Delivery:Blob:SasMinutes` (default **60 minutes**, with 5 minutes of clock skew allowance) |
| Bearer semantics | The SAS URL is a bearer credential for that one blob until it expires. Anyone it is forwarded to can read the document — treat it like the document itself |

If your review requires that generated documents are never persisted outside Dataverse, leave
`enableBlobDelivery` at its default and use the annotation target.

**If you enable SharePoint delivery, generated PDFs are stored in your SharePoint Online**, in the
record's existing document-management folder, under that library's own retention, versioning and
sharing settings. The permission model is chosen to be the narrowest that works:

| | |
|---|---|
| Graph permission | **`Sites.Selected`** (application), admin-consented. By itself it grants access to no site |
| Site access | An explicit **`write`** grant per site, made by your SharePoint admin (`POST /sites/{id}/permissions`) — `docs/tenant-setup.md` §5.7. Revocable per site |
| Not requested | `Sites.ReadWrite.All`, `Sites.FullControl.All`, `Files.ReadWrite.All` — each would open every site in the tenant |
| Identity | The existing app registration (client credentials), the same one that authenticates to Dataverse. No new secret |
| What is called | `GET /sites/{host}:/{path}`, `GET /sites/{id}/drives`, `PUT /drives/{id}/root:/{path}:/content`. Nothing is read from SharePoint beyond the site and library ids |
| Returned link | The file's SharePoint URL — **not** a bearer link; opening it needs the reader's own SharePoint access |

The optional draft-email feature is **disabled by default**, specifically so that a generated
document is not stored twice in Dataverse file capacity. A template can opt in per template with
`sss_emaildelivery` (`draft`, or `send`). **`send` sends the document to the record's customer**
from one configured queue (`Delivery:EmailSenderQueueId`); review that before turning it on, since
it is the one setting that makes DocGen deliver a document outside your organisation on its own.

---

## 4. Security posture — open items and mitigations

This is a candid register. Each item states the risk, what you can do about it today, and its
status. Items marked **open** are real and present in the current release. Items marked **by design**
are settled positions rather than pending work — they will not change in a later release, so evaluate
them as permanent properties of the product.

### 4.1 The caller's Dataverse privileges — **enforced by default since this release; residual limits below**

**What it was.** Every FetchXML query runs on the rendering service's own Dataverse connection, as
the application user. The calling user's identity was never forwarded from the plugin, `CallerId`
impersonation is not used, and nothing checked whether the caller could read the target record.

**Risk it carried.** A user who can invoke the custom API could obtain data from any record of the
right type, including records Dataverse security would otherwise deny them. For a professional-services
firm whose row-level security separates client engagements, this is material, and it remains the
single most important thing to understand about the product's security model.

**What changed.** `Caller:Mode` now defaults to **`Enforce`**, in the application's own
configuration (`src/SssDocGen.Api/appsettings.json`), in the Bicep parameter
(`callerEnforcementMode`) and in the type default the configuration binds onto. A new deployment
enforces unless somebody deliberately chooses otherwise. The previous default was `Off`, and the
reason for changing it is not subtle: a security control that is only on when an operator remembers
to turn it on is off in most installs.

**What it does not change.** DocGen still does not re-implement Dataverse row-level security inside
the rendering service — read *What enforcement does not cover*, below, before you treat this as a
row-level-security boundary. The invocation gate is still the primary control and still has to be
administered: **the privilege to call `sss_GenerateDocument` is a data-access grant, not a feature
toggle.** 4.2 is how it is administered — the message carries `executeprivilegename`, so the
population that can invoke it is the population you grant that privilege to. Grant it only to roles
you would be willing to give read access over the tables in `sss_templatedataset` for the templates
you have installed, and review it whenever you add a template that reaches a new table.

#### The three modes

`Caller:Mode` (Bicep: `callerEnforcementMode`) has three settings:

| Mode | Behaviour |
|---|---|
| `Enforce` *(default)* | A caller who cannot read the target record gets **403** and no document. A record id that *cannot be evaluated* — a template keyed on a non-Dataverse identifier — is also refused, because an id the check cannot evaluate is not one it may allow |
| `Audit` | The check runs and reports who **would** be refused, as a warning on the response and a log line, but refuses nobody. The migration step, not a destination |
| `Off` | The pre-enforcement behaviour: the execute privilege is the whole boundary. Now an explicit opt-**out** |

The plugin signs an assertion naming the user who invoked it — `InitiatingUserId`, which cannot be
redirected by step registration, rather than `UserId`, which can — over the template code, the record
id and a timestamp. The API verifies it with a shared key, then asks Dataverse whether that user can
read that record, before any dataset runs.

#### The signing key is a prerequisite, not an optional extra

The key has two copies that must match exactly: the `callerSigningKey` Bicep parameter on the
container, and a Dataverse environment variable `sss_DocGenCallerSigningKey`. **That variable is not
part of the shipped solution and no tooling creates it** — you make it, as described in §5.4 of
[`tenant-setup.md`](tenant-setup.md).

Under the old `Off` default, leaving it uncreated cost nothing. **Under the new default it does not.**
With either half missing, no assertion can verify, and `Enforce` then refuses every render with 401.
The container says which mode it is in, and warns when the mode is on but the key is empty, in its
**startup log** — check that log rather than inferring the state from behaviour. So: provision both
halves of the key as part of the install, before the mode bites.

**Existing tenants: go through `Audit` first.** This is unchanged, and the new default does not
remove the need for it. Enforcement cannot be switched on blind: because the execute privilege has
been the only gate, a user who legitimately generates invoices today may hold no privilege at all on
the invoice table. `infra/prd.bicepparam` therefore sets `callerEnforcementMode = 'Audit'` rather
than inheriting `Enforce`. Production has no signing keys yet; `Audit` logs a missing assertion and
still returns the document, while `Enforce` would 401 every render. The sequence for an environment
that is already live is

1. create `sss_DocGenCallerSigningKey` and deploy the matching `callerSigningKey` — both, or nothing
   verifies;
2. set `Caller:Mode` to `Audit` and leave it there long enough to cover a real month-end;
3. read the warnings for the users who *would* be refused, and fix their privileges;
4. move to `Enforce` once that list is empty.

Audit-first is about the users' privileges. It is **not** a substitute for step 1: `Audit` with no
key does not report who would be refused, it reports every render as unattributed.

**No new privilege is needed for the application user.** The check uses `RetrievePrincipalAccess`,
which asks the question while running as the application user. The alternative — cloning the
connection with `CallerId` and running the queries as the caller — would need
`prvActOnBehalfOfAnotherUser` in every tenant and would break every install whose users lack read on
the queried tables.

#### What enforcement does **not** cover

Five limits, none of them incidental, and none of them removed by making `Enforce` the default:

1. **The root record only.** `Enforce` checks whether the caller can read the **root** record — the
   one named by `EntityId` — and nothing else. The datasets still execute as the **application
   user**, so a template that reaches related rows still reads them with the application user's
   privileges, not the caller's. This closes the vector that mattered most — passing an arbitrary
   record id and receiving a document about a record you cannot open — and it does not make DocGen a
   row-level-security-respecting query engine. If a template's related FetchXML reaches rows that
   row-level security separates, `Enforce` does not separate them.
2. **It depends on §4.4.** The container's copy of the signing key is a Container App *secret*, so
   reading it needs the `listSecrets` action rather than the ordinary resource read. The plugin's
   copy is not: it comes from a Dataverse environment variable, readable by anyone holding
   `prvReadEnvironmentVariableValue` — and per §4.4 the client secret lives the same way, with no
   plug-in-callable API able to change that. A caller who reads both can bypass the plugin, call the container directly and
   mint their own assertion. **Enforcement closes the ordinary path — the command bar, Power
   Automate, anything going through the custom API — and does not close that one.** It becomes sound
   when §4.4 is fixed, and until then it is protection against misuse of the feature rather than
   against someone who already holds the tenant's secrets. Stripping
   `prvReadEnvironmentVariableValue` back to the identities that genuinely need it is therefore part
   of making §4.1 mean something, not only part of §4.4 — see the guidance there.
3. **`Enforce` is incompatible with templates keyed on a non-Dataverse identifier.** `entityId` is
   deliberately a free string so Business Central and F&O rows can be addressed, but access can only
   be evaluated for a Dataverse record id — and those ids still reach Dataverse, because `entityId`
   is spliced into every dataset's FetchXML. Rather than wave them through, `Enforce` refuses them and
   `Audit` reports them. **This is now a default-on incompatibility:** if you render such templates,
   the new default breaks them, and the answer is to render them from an environment where
   `Caller:Mode` is `Off`, or to key the template on the Dataverse record.
4. **An empty signing key does not fail closed — it fails loud.** With no signing key, no assertion
   can verify. Under `Enforce` that means every request is refused with 401; under `Audit`, every
   render is logged as unattributed. The container says which mode it is in, and warns when the mode
   is on but the key is empty, in its startup log — so check that log rather than inferring the state
   from behaviour. Note what this means with the new default: an install that sets nothing up gets
   `Enforce` with no key, and **every render fails**. That is the intended direction of failure, but
   it is a first-render failure rather than a warning, so provision the key during the install.
5. **An unrecognised mode string parses to `Off`.** The Bicep parameter is constrained to the three
   names, so the documented deploy path cannot produce one — but a hand-set `Caller__Mode` on the
   container app can, and `"Enforced"` is not `"Enforce"`. It parses to `Off`, which is now a silent
   downgrade from the default rather than a no-op. The startup line reports the **parsed** mode for
   exactly this reason; read it there.

**For records whose confidentiality depends on row-level security within a table the templates
query,** `Enforce` plus §4.4 is the path, and partitioning by environment or by installed templates
remains the stronger control until §4.4 is closed. Say so during evaluation rather than after.

### 4.2 The custom API had no execute privilege — **resolved**

**What it was.** `sss_GenerateDocument` was registered as a public (non-private) message with no
`executeprivilegename`, so Dataverse applied no privilege check to invoking it. The only incidental
gate was that the caller needed read access to environment variable values.

**Risk it carried.** Any authenticated user in the environment could call it, with any template code
and any record id. Combined with 4.1 — where the boundary now rests — that was the main exposure.

**Resolution.** `executeprivilegename` is now set to `prvReadsss_documenttemplate` on the live
message and round-tripped into the exported solution, so new installs carry it. It is the pragmatic
choice: every legitimate caller already needs it, because the command-bar button queries the
template table before invoking the API. So it gates the message to exactly the population that can
already use the feature, without granting anyone anything new. Verified after the change: the app
user still holds the privilege and the end-to-end health check passes.

**Why this is not shipped as a repository change.** The custom API is not a solution root component —
it was created as Dataverse *rows* via the metadata API, and the documented deployment path never
imports the hand-authored solution source. Editing that file would look like a fix while changing
nothing. It has to be applied to the `customapi` row in the environment and then re-exported.

### 4.3 The security role was far broader than the service needs — **trimmed**

**What it was.** The shipped `SSS DocGen API` role carried **258 privileges**, including full CRUD
plus Assign and Share at Global scope on `Account`, `Invoice`, `Note`, the 17 `psa_*` tables and the
DocGen configuration tables. If that credential leaked, someone could delete invoices and accounts.

**What changed.** The role was reduced to a reviewed 99-privilege baseline — every Write, Delete,
Assign and Share on business data gone, reads untouched — then re-expanded to **108** with the
additions in 4.3b. Applied live and verified: end-to-end health check plus an explicit
`Attach=true` test, which the health check alone does not cover. This release removes a further
**eight** — the Create, Write, Delete and AppendTo on the two DocGen configuration tables — to the
separate seeding role below, leaving the `roles/unit4-psa.json` manifest at **101** and
`roles/practice-pro-365.json` at 65 plus its 13 `ts_*` table grants; a later change (4.3c) removes two
more, to **99** and 63. Those reductions have **not**
been applied to any live environment yet. The role **no longer ships in the
solution at all**: it is bound to the source environment's data model, so it is created in the
target environment from a per-model manifest (`roles/`, applied by `tools/sync-role.mjs` with ids
resolved from that environment's metadata). Specifically retained, each because a caller needs it:

| Retained | Needed by |
|---|---|
| All `Read` privileges | The FetchXML queries — removing one fails generation late, in your environment |
| `prvCreateNote` **and `prvAppendNote`** | Creating the note when `Attach=true` |
| `prvAppendTo<target>` on each target table | Attaching that note **to** a record. Dropping it breaks `Attach=true` silently |
| `prvReadEntity` | The health-check tool's entity-metadata lookup |
| **Read** on the two DocGen config tables | Loading the template and its datasets before a render |

#### The seeding identity is now a separate role — **`SSS DocGen Seed`**

Earlier releases of this section said the render role also carried Create/Write/Delete on
`sss_documenttemplate` and `sss_templatedataset`, because the documented install ran the template
**seeding** tool as the same app user, and that separating the credentials "is worth doing". It has
now been done.

**Why it mattered more than a tidy-up.** The rendering service reads `sss_templatedataset` and
executes the FetchXML it finds there. With template CRUD on the same credential, anyone who obtained
that credential — which §4.4 says is everyone holding `prvReadEnvironmentVariableValue` — could
**rewrite the query the service was about to run**, and get back a document built from it. Read
access to the templates plus write access to the templates is not two privileges, it is a way to
turn the render role's read privileges into arbitrary queries over them.

| Role | Assign to | Over the two config tables |
|---|---|---|
| `SSS DocGen API` *(render)* | The runtime Dataverse identity — the container app's application user, which is also what the plugin's token resolves to | **Read only.** No Create, Write, Delete or AppendTo |
| `SSS DocGen Seed` | A **separate** app registration used only by `tools/seed.mjs` | Create / Write / Delete / Read / AppendTo, and nothing else beyond platform-metadata and user/org reads |

The manifests are `roles/unit4-psa.json` and `roles/practice-pro-365.json` for the render role, and
one model-independent `roles/docgen-seed.json` for the seed role — one file rather than two because
every privilege in it is model-independent: the seeder writes only the two `sss_*` tables, and its
preflight reads table metadata through `prvReadEntity`/`prvReadAttribute`, which are not per-table.
Both are applied with `tools/sync-role.mjs`, which takes the role name from the manifest. §5.3 of
[`tenant-setup.md`](tenant-setup.md) has the commands and the migration order for an environment
that is already running the single-role install.

**Every privilege in the seed manifest was moved, not invented.** Each name was lifted from a render
manifest where it had been verified against live metadata, and `tools/sync-role.test.mjs` asserts
that — because a privilege name with the wrong Dataverse schema-name casing is *silently* not
granted. Two things are consequently **absent and left for you to resolve in your own environment**:
`prvAppend` on `sss_templatedataset` (the `AppendTo` halves are there, and the combined role seeded
successfully without the `Append` half, so it may be unnecessary), and anything
`tools/seed-remittance.mjs` needs to create `sss_remittance` rows. The manifest records both, and
`--add` is the escape hatch for each.

**Not yet applied to any live environment.** The split is a manifest change; nothing has been synced.
See the Duarte checklist in the pull request and §5.3 of `tenant-setup.md`.

**Removed with justification:** every Write/Delete/Assign/Share on business data; the 15 `psa_*`
tables no query ever touches; the whole Workflow, SharePoint, async-operation and
user-personalisation blocks; and the administrative metadata reads other than `prvReadEntity`.

**Not yet verified against a live environment.** The trim was derived from the code and applied by
deletion only (no privilege name was invented), but it has not been imported anywhere. Before
trusting it, see the verification steps in [`tenant-setup.md`](tenant-setup.md).

### 4.3c Who may edit templates — **template-admin is application-user read access**

**The statement to evaluate.** `sss_templatedataset.sss_fetchxml` is executed by the rendering
service as the **application user**, and `Output=data` (§4.7) returns the rows. So anyone who can
write `sss_templatedataset` — or `sss_documenttemplate`, which owns the datasets — can read **every
table the application user can read**, with the application user's depth, not their own. That holds
even when `Caller:Mode` is `Enforce`: §4.1 checks the root record only, and the datasets still run as
the application user. **Granting template write is granting the render role's read access.** It is
not "permission to edit some documents".

Nothing in the solution assigns that privilege to anyone. Before this change nothing shipped told a
customer which role should hold it, so in practice it landed on whatever custom role someone built, or
on System Administrator. Two human roles now ship as manifests, applied with `tools/sync-role.mjs`
like the machine roles:

| Role | Manifest | Holds | Assign to |
|---|---|---|---|
| **SSS DocGen User** | `roles/docgen-user.json` | `prvReadsss_documenttemplate` (the custom API's execute privilege) and `prvReadEnvironmentVariableValue` | Everyone who presses **Generate**, **in addition to** their ordinary business role |
| **SSS DocGen Template Admin** | `roles/docgen-template-admin.json` | Create / Read / Write / Delete / AppendTo on `sss_documenttemplate` and `sss_templatedataset`, plus everything the User role holds | The **few** people you would trust with read access to everything the application user reads. Never the runtime identity |

Why the User role holds an environment-variable privilege. The plugin runs as the **calling**
user (`GenerateDocumentPlugin` creates its service with `context.UserId`) and reads its
configuration through `RetrieveEnvironmentVariableValue`, so without it no one can generate. That
makes §4.4 apply to every person you give this role: on an environment still using the plain-text
`sss_DocGenClientSecret`, they can read the client secret. Switching `sss_DocGenAuthMode` to
`KeyVault` removes the client secret from that variable; the caller-signing key (§4.1) stays
readable either way. This is the existing "keep it for the calling user" row of §4.4, now written
down as a role rather than left to whatever role a tenant happens to have.

What each role does **not** include: read on any business table (with `Enforce`, the caller still
needs read on the root record through their own role), and any platform baseline such as access to
the model-driven app. Both come from the ordinary user role. The Template Admin manifest is a
superset of the User manifest because the config page's **Preview** calls `sss_GenerateDocument`; its
**Test query** runs the FetchXML as the signed-in user, so that path is bounded by their own
privileges, unlike the render path.

Unverified (nothing here can run against an org): `prvReadEnvironmentVariableValue` appears in no
other manifest; whether the definition table's read privilege is also required; and `prvAppend` on
`sss_templatedataset`, absent for the same reason as in the seed role. The manifests' `notes` say
how to resolve each with `--add`.

**Candidates for removal from the render role, not removed.** Removed in this change, because no
code in `src/SssDocGen.Api`, `tools/` or the shipped templates queries them: `prvReadPluginTraceLog`
(trace logs hold each render's code, record id and parameters) and `prvReadSdkMessageProcessingStep`.
Left in, because the code does not prove them unused or the platform may need them implicitly:
`prvReadRole` and `prvReadWorkflow` (nothing queries them, but `RetrievePrincipalAccess` in
`CallerAccessCheck` runs inside the platform and what it reads is not visible from the code),
`prvReadCustomization` (same), `prvCreateActivity` / `prvWriteActivity` (draft-email delivery uses
Create; Write is not called, but §4.3b records the whole Activity set as verified live),
`prvCreateSharePointData` / `prvWriteSharePointData` (no caller in the code; not shown to be
unneeded by note creation). Trim these only with a live `Attach=true` and `Enforce` test.

### 4.3b The same role is **missing** privileges it needs — **partially resolved; open for Practice Pro only**

Found while trimming, and it mattered more: the role was not only over-broad, it was **incomplete**.
The Unit4-PSA-model gaps have since been **fixed and verified live** (health check plus an explicit
`Attach=true` note-creation test after the change); the shipped role now also reads the
`sss_remittance` configuration table introduced for the remittance block. What was fixed, and how
the original findings held up against the live metadata:

| Finding | Outcome |
|---|---|
| Any `ts_*` privilege — there are **none** | **Still open.** All 12 Practice Pro templates fail at the first query in a `ts_*` environment. Must be built per environment (see below); `tools/sync-role.mjs` applies a reviewed baseline plus additions with names resolved from the target environment's metadata |
| `prvReadContact` | **Added** (Global) |
| `prvReadInvoiceDetail` | **Finding was wrong** — no such privilege exists in this model's metadata. `invoicedetail` carries no privileges of its own; line-item access rides on the Invoice privileges the role already had. The `psa-invoice` line-items query works as shipped |
| Email and attachment privileges | **Added**: the Activity privilege set (create/read/write/append/append-to) that draft-email delivery and its attachment use. (No attachment-specific privilege exists; `activitymimeattachment` is governed by the activity privileges) |

**Cause.** The solution source is an export of a Unit4 PSA environment, so the export captured that
model's privileges. The Practice Pro grants only ever existed in the other environment and were never
round-tripped into source control.

**Consequence for the trim above:** it is a reduction against a baseline that was already incomplete.
It removes real excess and breaks nothing that worked, but it does not make the role sufficient for
Practice Pro — that needs privileges **added**.

**Why they are not added here.** Privilege names use Dataverse *schema-name* casing, which is
inconsistent even within one publisher (`prvReadpsa_Invoice` but `prvReadpsa_expenses`), and no `ts_*`
table metadata exists in this repository. Guessing `prvReadts_invoice` versus `prvReadts_Invoice`
yields a privilege that silently is not granted. These must be generated from the target
environment's own metadata.

**A union role will not work.** A privilege naming a table that does not exist in the target
environment fails the import, and the two product models never coexist — so this must become one role
per model, not one role listing both.

### 4.3e Azure roles on the Entra app — **open on the vendor production subscription**

The runtime app registration is the Dataverse application user and the client-credentials caller. It needs no Azure role. Image pull and the Key Vault read belong to the container’s system-assigned identity (`AcrPull`, `Key Vault Secrets User`). A GitHub deploy uses a second app, `sss-docgen-deploy-<env>`, with `Contributor` on that environment’s resource group and `AcrPush` on that environment’s registry. Dev already deploys with those two roles.

On the vendor subscription the production runtime app `sss-docgen-prd` still holds **Owner** on the subscription, the resource group, and the Key Vault ([#74](https://github.com/sss-dclemente/DocGen/issues/74)). A leaked runtime secret is then Owner of the subscription. The intended roles and the deletion commands are [`production-identity.md`](production-identity.md). They have not been run. A customer install does not copy them: `install.sh` grants the container identity, not the Entra app, and it does not grant Owner to either.

### 4.4 The client secret is stored in plain text in Dataverse — **open; a permanent property of the current install model**

**What it is.** The plugin reads its configuration through `RetrieveEnvironmentVariableValue`, which
does not resolve Key Vault–backed secret variables. The client secret must therefore be stored as a
plain **Text** environment variable.

The solution source says so explicitly and will keep saying so:
`solution/src/environmentvariabledefinitions/sss_DocGenClientSecret/environmentvariabledefinition.xml`
declares `<type>100000000</type>` (Text) and `<secretstore>0</secretstore>` (no secret store). **That
is not an oversight and must not be "fixed" by editing the XML.** Flipping the definition to a
secret type would make the plugin's read return empty and break every render in the environment, for
the reason below. The file is the honest record of the constraint, not a to-do.

**Risk.** Any user with read access to environment variable values can retrieve the secret, along
with the client and tenant ids — enough to authenticate as the application user and inherit the role
in 4.3. The same privilege also exposes `sss_DocGenCallerSigningKey`, which is why §4.1's second
residual points back here.

**Mitigate today — two things, and both of them matter.**

1. **Least privilege on `prvReadEnvironmentVariableValue`.** This is the privilege that reads the
   *value* of an environment variable, and it is what turns "the secret is in Dataverse" into "the
   secret is readable by that user". Strip it from every security role except the identities that
   genuinely need it:

   | Keep it | Why |
   |---|---|
   | The DocGen plugin's execution context — i.e. the calling user, since the plugin runs in the caller's context | Without it `RetrieveEnvironmentVariableValue` fails and no document is generated |
   | System Administrator / the operator doing an install or rotation | Setting and verifying the five values |

   Everyone else should not have it. Audit it as a **role** privilege, not per-user: it arrives
   through whatever custom roles a tenant has accumulated, and the common cause of over-exposure is
   a broad "all users" role that was cloned from something permissive. Note the uncomfortable
   consequence of the first row: because the plugin runs in the caller's context, *every user who can
   generate a document can read this secret*. That is the standing property, and it is why §4.1's
   enforcement is protection against misuse rather than against a determined insider.

2. **Rotate on a schedule, in BOTH places.** The secret has copies that nothing keeps in sync, and
   the two that matter here are Key Vault `entra-client-secret` (read by the container app) and the
   Dataverse environment variable `sss_DocGenClientSecret` (read by the plugin). **Updating one and
   not the other is a half-rotation: it leaves a live credential behind and breaks one of the two
   paths, in a way that reads as an unrelated fault.** Three things make the difference between a
   rotation and an outage:

   - Reset the Entra credential with **`--append`**, so the new secret exists *alongside* the old
     one. Without it, every copy dies the moment the command returns.
   - Write **both** copies, then verify, then delete the old credential. The rotation is not done
     until the old one is gone.
   - Writing Key Vault does not take effect on its own: the container app references the secret by
     an **unversioned** URL and caches the resolved value for the life of the revision. Only a
     **new revision** re-resolves it — a restart reuses the cache.

   Simple Smooth Safe will supply the full runbook on request; ask before your first rotation
   rather than during it.

Note that the *container app* reads its copy from Key Vault correctly; the plain-text problem
concerns only the plugin's copy.

**The fix this document used to name does not exist.** Earlier releases of this section said the
remedy was "switching the plugin to the secret-resolving request" — that is, calling
`RetrieveEnvironmentVariableSecretValue` instead. It cannot be done. Microsoft's reference for that
action states plainly: *"This API is limited to being called within a Power Automate Flow and cannot
be called directly in your code."* A Dataverse plug-in is not a flow, so there is no secret-resolving
request available to it. The previous status was resting on a premise that was never true, and this
correction is the reason to read the rest of this item rather than assume a patch is pending.

**What would actually fix it.** [Power Platform managed
identity](https://learn.microsoft.com/power-platform/admin/set-up-managed-identity) lets a plug-in
acquire a token through `IManagedIdentityService` with **no credential of its own** — strictly better
than storing the secret differently, because it removes the secret rather than relocating it. It is
also a change to the deployment model, not a code change, and the cost is honest:

- The plug-in assembly must be **signed with a code-signing certificate** (Microsoft's guidance is
  explicit that self-signed is for development only).
- An app registration or user-assigned managed identity is needed, with a **federated identity
  credential** whose subject identifier is built from SHA-256 hashes of the certificate's issuer and
  subject distinguished names.
- That subject identifier embeds the **environment id**, so a separate federated credential is
  required **per environment** — dev, tst, prd, and every customer tenant this ships into.
- A `managedidentity` row must be created in Dataverse and bound to the plug-in assembly.

For a product installed into other organisations' tenants, that last point is the weight: it turns a
one-time vendor task into a per-customer install step, and it needs a real certificate in the release
pipeline. It is the right destination and it is not a patch.

**What shipped instead of that call.** `RetrieveEnvironmentVariableSecretValue` is still not
available to a plug-in, and flipping `sss_DocGenClientSecret` to a Secret type still returns
empty and breaks every render. The plug-in can now read the same Key Vault secret the container
already uses (`entra-client-secret`) when `sss_DocGenAuthMode` is `KeyVault`: it acquires a
Key Vault token through `IManagedIdentityService` and GETs the secret. The value is not traced.
Until that variable is set, the plug-in keeps reading the Text variable, so an environment that
has not been cut over does not break on the new assembly.

That path is the managed-identity install above, narrowed to one Azure call (Key Vault), and it
is not free: the assembly has to be Authenticode-signed, each environment needs its own federated
credential, and a `managedidentity` row has to be bound to the assembly. The procedure is
[`segredo-key-vault.md`](segredo-key-vault.md). The flip — mode on, one render, clear the Text
value, record the date — is [`keyvault-cutover.md`](keyvault-cutover.md). It has **not** been run
in production. An environment still on the Text variable — which is every environment this paragraph was written
for, including the vendor's — is unchanged, and the two mitigations below are still the whole
control there.

**Status.** Open in every environment that has not set `sss_DocGenAuthMode` to `KeyVault` and
then cleared the Text value. Not a standing "no patch exists" any more: the patch is the mode
above, and the cutover is operational. Until that cutover, treat the plug-in's copy of the client
secret as readable by every user who can invoke DocGen, and grant
`prvReadEnvironmentVariableValue` accordingly.

If that is unacceptable in your environment, the available answer is the same one §4.1 gives for
row-level security: partition by environment, so the tenants where this matters do not share a
Dataverse organisation with the ones where it does not. Say so during evaluation rather than after.

**4.4b The same secret leaked through the export path — found and closed.** Because the secret is a
Text environment variable, `pac solution export` serialized its value as a `<defaultvalue>` inside
the package — so for several days the repository and the client-installable managed zip carried the
live secret (plus client id, tenant id and service URL). Closed: values are stripped from all
artifacts, sanitizing the export is a mandatory build step, and the build pipeline fails
on any secret-shaped content or surviving `<defaultvalue>`.

**The exposed secret has been rotated**: the credential was reset and both copies — the Key Vault
secret and the Dataverse environment variable — were updated. Sanitizing the artifacts
never un-exposed a value that had reached git history, and rotation is what actually remediated it,
so the archives that carried the old value no longer carry a working credential. **Rotation did not
change how the replacement is stored**; §4.4 above is unaffected and remains open.

### 4.5 The target entity type is not validated — **open**

The template's declared target table is not checked against the actual type of the supplied record
id. A mismatch produces an empty or confusing result rather than a disclosure, so this is a
robustness issue rather than a security one, but it is on the same fix list.

### 4.6 Error responses include the underlying cause — **by design; now switchable**

Failures return an RFC 7807 problem response whose detail carries the flattened exception chain
(capped at 1500 characters, no stack trace), so an integrator can diagnose a broken query without
reading container logs. This can include Dataverse fault text naming attributes or tables.

It is deliberate and bounded to callers holding both the API's execute privilege and the
`DocGen.Invoke` app role — which, per 4.1, is a population you should already be treating as holding
read access over the tables the templates query.

**If your review objects, there is now a setting rather than a code change.**
`Diagnostics__ExposeErrorDetail=false` on the container app reduces the `detail` member to the
correlation id alone, on every problem response including the input-validation 400s. The response's
`title` still classifies the failure, and the full chain is still logged under the same correlation
id, so an operator loses nothing and a caller learns nothing. It defaults to `true`, which is what
this service has always returned — an existing integration's error handling is unaffected until you
change it. The effective value is written to the container's startup log.

### 4.7 `Output=data` returns more than the document does — **by design, use with care**

The `data` mode returns the assembled data tree rather than a rendered document, so it exposes
**every column the template's queries selected**, including fields the template chooses not to
print. It exists so template authors can discover the available data.

**Guidance:** do not expose Data mode on end-user buttons. The shipped command-bar button does not.
It is appropriate for developers and for the template configuration page.

### 4.8 The service endpoint is publicly reachable — **by design, worth knowing**

Container Apps ingress is configured as external, with no IP allow-list and no private networking.
The endpoint is protected by token validation, not by network position. If your standards require
network-level restriction, this is a deployment-time change (IP restrictions, or private ingress with
the plugin reaching it over your network).

---

## 5. Secrets and credentials

| Secret | Stored in | Notes |
|---|---|---|
| Entra client secret | Your Key Vault (container app). The plug-in reads that same secret when `sss_DocGenAuthMode` is `KeyVault`; until that cutover it also has a plain-text Dataverse environment variable | See §4.4 |
| Dataverse connection | Composed at runtime from the client secret; never persisted | |
| CI credentials | GitHub Actions secrets, if you use the supplied workflows | OIDC federated credential recommended over a stored secret |

**Never logged.** The plugin explicitly avoids tracing configuration values and the access token —
the code carries comments to that effect at both sites, and traces only the token's length. The
rendering service logs template codes, record ids, annotation ids and timings, not credentials.

Secret rotation is a matter of resetting the app registration credential and updating both copies —
the Key Vault secret and the Dataverse environment variable. Both must be updated together, and the
container app needs a **new revision** before it picks the new value up. Adding the new credential
before retiring the old one, and confirming the new revision is serving before that retirement, does
this without an outage window.

---

## 6. Encryption

- **In transit:** HTTPS throughout. The Dataverse plugin explicitly enables TLS 1.2, because the
  .NET Framework 4.6.2 sandbox it runs in may not negotiate it by default.
- **At rest:** inherited from the platforms — Dataverse encryption for stored documents and template
  configuration, Azure platform encryption for the container image, Key Vault and logs. DocGen adds
  no storage of its own and therefore no encryption surface of its own.

---

## 7. Availability, scale and recovery

**The service is stateless.** This is a genuine advantage in a DR conversation: there is no DocGen
database to back up, and no state to restore. Recovery is redeploying the container image, which
takes minutes. Your recovery objectives for the *documents* are whatever your Dataverse policy
already provides, since that is the only place they are stored.

Current limits, all deployment parameters rather than hard constraints:

| Limit | Value | Consequence |
|---|---|---|
| Replicas | min 0, max 20 | Scale-to-zero means the first request after idle waits ~10–20 s while the image starts. This is a design target, not a measured p95 — no cold-start benchmark has been published |
| Concurrency | 3 requests per replica (KEDA scale-out threshold) | Each render drives a Chromium page on a 1 vCPU / 2 GiB replica, so the shape is scale-out rather than pack-in |
| Dataverse fan-out | 8 concurrent queries per replica (`Concurrency:MaxConcurrentDatasetQueries`) | Bounds what the renders collectively do to Dataverse. A render fires its template's 1–8 datasets concurrently and each pages in up to ten round trips, so this is a larger number than the render count. Per replica, so it narrows the multiplier against the per-user limits below rather than enforcing them |
| Admission control | 6 concurrent renders per replica (`Concurrency:MaxConcurrentRenders`) | A hard per-replica ceiling above the scale threshold. Past it, a request waits up to 10 s for a slot and is then shed with **429** and a `Retry-After` header rather than queueing behind a wait its caller has already abandoned |
| Request timeout | 120 s (plugin) | Sits at the Dataverse sandbox execution ceiling |
| Rows per query | 50,000 | Beyond this the render **fails** rather than returning partial data — those rows feed totals and aging, so a truncated statement understates the amount due. Narrow the dataset's FetchXML filter |
| Container size | 1 vCPU / 2 GiB | Sized for headroom for the Chromium renderer |

Raise replica counts for known batch windows; the cost impact is minor (see
[`cost-efficiency.md`](cost-efficiency.md)).

**What admission control does not do.** It stops one replica from accepting more concurrent Chromium
pages than its vCPU and memory can carry, which is the difference between a slow response and an
out-of-memory kill. It does not add throughput, and it does not protect the system's actual ceiling,
which is not in this container at all: Dataverse enforces [service protection
limits](https://learn.microsoft.com/power-apps/developer/data-platform/api-limits) *per user* — 6,000
requests and 1,200 seconds of execution per five-minute sliding window, and 52 concurrent requests,
each per web server — and the rendering service is an external client that calls Dataverse as a
single application user. Plugin code is exempt from those limits; this container is not. Since a
render runs its datasets concurrently and templates carry four to eight of them, in-flight renders
multiply into Dataverse requests several times over against one identity's allowance. **Adding
replicas past that point produces Dataverse-side throttling rather than relieving it.** A month-end
batch of thousands therefore still needs a queue-based path that paces work *toward Dataverse*; a
higher replica ceiling is not a substitute, and neither is this gate.

### Correctness signalling

Worth raising in a review because it is unusual: the engine's realistic failure mode is a document
that renders **successfully but wrongly** — a join that silently duplicated rows, a missing
remittance configuration, or a template no enricher applies to, which blanks every computed total.
Rather than leave that invisible, generation responses carry a `Warnings` field describing exactly
these cases, and the shipped model-driven-app command surfaces them to the user rather than
discarding them: the class that means the numbers are wrong holds the download behind an explicit
confirmation.

Two conditions are deliberately **not** warnings, because a warning is only as good as the caller
that reads it: a dataset exceeding the row cap, and a licence that has positively verified and
opted into enforcement past its grace period. Both fail the request outright.

Integrations calling the API directly should still branch on `Warnings` rather than treating
HTTP 200 as proof of correctness. See [`usage-and-customization.md`](usage-and-customization.md).

---

## 8. Change management

Templates and their queries are **configuration data**, version-controlled in the source repository
and pushed into Dataverse by an idempotent seeding tool. Engine changes ship as a new container
image. Template bindings are checked by an automated linter before release.

Two honest caveats:

- Dataverse auditing is **not** enabled on the DocGen configuration tables by default, and the tables
  carry no version column, so the platform records *that* a template changed but not its previous
  content. Enable auditing on `sss_documenttemplate` if your change-control requires it.
- The seeding tool overwrites template rows from source. A hotfix applied directly in the environment
  will be replaced on the next seed unless it is committed back.

---

## 9. Summary for a reviewer

**Strengths.** Runs entirely in your tenant with no data leaving it; no third-party sub-processors;
stateless with no data store of its own; nothing persisted by default; secrets never logged; region
of your choosing; correctness warnings surfaced rather than swallowed. Calling the service requires
an app role assigned per service principal, not merely a token from your tenant (§2), and the two
settings that make token validation mean anything are startup requirements rather than defaults.

**The boundary to understand first.** `Caller:Mode` now defaults to **`Enforce`** (4.1): the caller
is checked against the target record before any dataset runs, and a caller who cannot read it gets
403. Read 4.1 for what that does **not** cover, because the residuals are the substance: it checks
the **root** record only — the related FetchXML still runs as the **application user**, with the
application user's privileges — it refuses templates keyed on a non-Dataverse identifier, and it is
only as strong as 4.4, since the plugin's half of the signing key sits behind the same
`prvReadEnvironmentVariableValue` as the client secret. **It also requires a signing key you
provision**: without both halves, every render is refused with 401. Enforcement does not retire the
invocation gate — the privilege to invoke `sss_GenerateDocument` remains a data-access grant over
every record the installed templates can reach, and the custom API carries an execute privilege so
that grant is expressible (4.2, resolved). An environment that is already live should pass through
`Audit` before `Enforce`.

**Open items.** The security role has
been trimmed to a verified least-read set plus the delivery privileges it genuinely needs (4.3,
4.3b), and template CRUD has moved out of it into a separate `SSS DocGen Seed` role for the seeding
identity (4.3) — but it still carries nothing for the Practice Pro model, which needs a
per-environment role built from that environment's own metadata (4.3b), and neither the trim nor the
split has been applied to a live environment yet. The plugin's copy of the client secret is stored
in plain text (4.4) until `sss_DocGenAuthMode` is set to `KeyVault` and the Text value is cleared.
That cutover is operational, not a secret-typed environment variable — a plug-in still cannot call
`RetrieveEnvironmentVariableSecretValue` — and it is the boundary on the caller enforcement in 4.1
until it is done. The two mitigations that are yours to run in the meantime — least privilege on
`prvReadEnvironmentVariableValue`, and rotating the secret in **both** Key Vault and Dataverse — are
the whole control.

We would rather you read that list here than discover it in your own assessment.
