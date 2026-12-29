# Install SSS DocGen at a client

One managed solution + Azure rendering API + a few config values.

## What ships in the managed solution (`solution/dist/SSSDocGen_managed.zip`)

| Component | Purpose |
|---|---|
| `sss_documenttemplate` / `sss_templatedataset` tables | Template + dataset config (the "what to render") |
| `sss_remittance` table | Per-account payment/remittance config (lookup to `account`) |
| `sss_docgenlicense` table | The signed licence key for the environment ([licensing.md](licensing.md)) |
| `account` additions | Solution-specific additions to `account` (`solution/src/Entities/Account`) |
| `sss_GenerateDocument` custom API | Entry point: `Code` + `EntityId` in, PDF (base64) out |
| `sss_GetDocGenUsage` custom API | Read-only entitlement and usage report; never affects generation |
| `SssDocGenPlugins` plugin assembly | Thin proxy: both custom APIs → Azure rendering API |
| 5 environment-variable **definitions** | `sss_DocGenApiBaseUrl`, `sss_DocGenTenantId`, `sss_DocGenClientId`, `sss_DocGenScope`, `sss_DocGenClientSecret` (values set per env) |
| `sss_docgen_generate.js` web resource | Command-bar action that calls the custom API + downloads the PDF |
| Application Ribbon + `sss_docgen_launcher.js`, `sss_docgen_pane.html`, `sss_docgen_icon.svg` | Global "Generate Document" button + side pane on every table that has an active template |
| `sss_DocGenSettings` model-driven app | Admin UI incl. the **Document templates** configuration page |

> The button appears on any table with an active template; no per-table setup.

**Two things the package does NOT contain, and both are required.** `infra/install.sh` creates both; the manual steps below say how.

| Not shipped | Why | Step |
|---|---|---|
| The security roles | A role is bound to the data model it was exported from, and a role naming a table your environment does not have fails the import. There are **two** — `SSS DocGen API` (render) and `SSS DocGen Seed` — created from `roles/` manifests against your own environment's metadata | 4 |
| `sss_DocGenCallerSigningKey` | Not an environment-variable definition in the solution; you create it by hand. **Required for production**, because `Caller:Mode` now defaults to `Enforce` | 3 |

## Fast path: one command in Azure Cloud Shell

> **DocGen already installed and in use?** Follow [Upgrade](#upgrade) instead.

`infra/install.sh` does the whole install, Azure and Dataverse, as you, in one run. It needs only
what [Azure Cloud Shell](https://shell.azure.com) (Bash) already has: `az`, `node`, `unzip`,
`openssl`. No PowerShell, no PAC CLI, no GitHub access. Expect about 20–30 minutes, most of it the
solution import and the first container start; each step prints a timestamp and the elapsed time.

**Who runs it.** One person who is, at the same time:

- **Owner** of the Azure subscription (or Contributor + User Access Administrator),
- allowed to create app registrations (Application Administrator, or a tenant that lets users register apps),
- **System Administrator** in the target Dataverse environment.

The script checks all three, read-only, before it changes anything.

1. Upload the DocGen bundle you were sent (a `.zip`) to Cloud Shell (*Manage files → Upload*), then
   `unzip <bundle>.zip -d docgen && cd docgen`.
2. Run, with your own values:

```bash
SUBSCRIPTION_ID=<subscription-guid> \
DATAVERSE_URL=https://<org>.crm4.dynamics.com \
ALERT_EMAIL=<admin@your-domain> \
bash infra/install.sh
```

`ROLE_MANIFEST` is your data model: `roles/unit4-psa.json` (invoice / `psa_*`) or
`roles/practice-pro-365.json` (`ts_*`). When unset, the script picks `practice-pro-365` if the
`ts_invoice` table exists in the environment, else `unit4-psa`. `ALERT_EMAIL` is required and has no default: it is the address in **your**
subscription that should receive the 5xx and replica-restart alerts. The install does not choose
one. Optional: `LOCATION` (default `westeurope`), `ENVN` (`dev` | `tst` | `prd`,
default `prd`), `LICENSING_PUBLIC_KEY` (if you already have one), `IMAGE_TAG` (default `stable`).
`--check-inputs` validates the inputs and stops; `--help` lists everything.

It ends **GREEN** (a real PDF came back from the health check) or **RED** (it names the step that
stopped). Every step is create-or-skip, so after a RED you fix the cause and **re-run the same
command**.

**What it does**, in order:

| # | Step |
|---|---|
| 1 | Preflight, read-only: inputs, your Azure and Dataverse roles, the solution's dependencies ([Notes](#notes)), and that the role manifest's tables exist |
| 2 | Entra app registration: `api://<client-id>`, v2 access tokens, service principal, the `DocGen.Invoke` app role assigned to it |
| 3 | Resource providers, resource group, container registry, Key Vault (RBAC) |
| 4 | Client secret and caller signing key, generated into Key Vault (kept on a re-run) |
| 5 | Container image: imported from the Simple Smooth Safe registry |
| 6 | Container app from `infra/main.bicep`, `AcrPull` + `Key Vault Secrets User` for its identity, redeploy |
| 7 | Solution import (`ImportSolutionAsync`, polled) and the `sss_codekey` alternate key |
| 8 | Security roles from `roles/`: **SSS DocGen API**, **SSS DocGen Seed**, **SSS DocGen User**, **SSS DocGen Template Admin** |
| 9 | All six environment variables (including `sss_DocGenCallerSigningKey`), the application user, and the render role on it |
| 10 | Templates (`seed --all`, as you) and notes enabled on each template's target table |
| 11 | Health check, retried while the container starts and the app role propagates |
| 12 | Prints the API URL and your **OrganizationId** |

The client secret and the caller signing key go from Key Vault to Dataverse on stdin. They are never
printed, written to a file, or put on a command line.

**After it is green:**

1. Send the printed `OrganizationId` to Simple Smooth Safe. You get back a licence key; install it
   with `DATAVERSE_URL=... bash infra/install.sh --license <key>`, which adds the DocGen Licence row
   and confirms `Status=ok`. Documents are produced with or without a licence, so this never blocks
   the install. If you received `LICENSING_PUBLIC_KEY` only now, re-run the install with it first:
   it is a container setting.
2. Assign **SSS DocGen User** to everyone who generates documents, and **SSS DocGen Template Admin**
   to the few who author templates (read the warning in [tenant-setup.md](tenant-setup.md) §5.3).
3. Restrict `prvReadEnvironmentVariableValue`: [security-and-compliance.md](security-and-compliance.md) §4.4.

**Two differences from the manual steps.** Seeding runs as you, the administrator, so no second app
registration is needed and the render identity never holds template CRUD. And `Caller:Mode` is
`Enforce` from the start, with both halves of the signing key created for you. On an environment
that is **already live**, do not use this script to switch to `Enforce`; follow §4.4 of
[tenant-setup.md](tenant-setup.md) (`Audit` first).

### Legacy scripts

`infra/setup-azure.ps1` + `infra/setup-dataverse.ps1` (vendor repo only, not shipped to clients) are the previous two-script path (PowerShell
and PAC CLI). They still work for what they cover but **do not** create the `DocGen.Invoke` app role
assignment or `sss_DocGenCallerSigningKey`, both required. They will be removed once `install.sh`
has been validated on a live tenant; use them only to troubleshoot.

## Steps (manual)

What `install.sh` automates, broken out: use these to troubleshoot or to run a step on its own.

### 1. Import the solution

```bash
pac solution import --path solution/dist/SSSDocGen_managed.zip --publish-changes
```

### 2. Confirm the alternate key is active

`sss_documenttemplate` → **Keys** → `sss_codekey` must reach **Active** (async after import). The custom API resolves templates by `Code` through this key.

### 3. Set the environment variable values

Maker portal → **Solutions** → SSS DocGen → each environment variable → **Edit** → set value:

| Variable | Value | From |
|---|---|---|
| `sss_DocGenApiBaseUrl` | `https://<container-app>.azurecontainerapps.io` | install.sh output |
| `sss_DocGenTenantId` | Entra tenant GUID | install.sh output |
| `sss_DocGenClientId` | Entra app (client) ID | install.sh output |
| `sss_DocGenScope` | `api://<client-id>/.default` | install.sh output |
| `sss_DocGenClientSecret` | client secret (plain text) | Key Vault — retrieve locally, never route through chat |

Then **create a sixth by hand** — it has no definition in the solution, so there is no row to edit:

| Variable | Value |
|---|---|
| `sss_DocGenCallerSigningKey` | A random secret ≥32 chars (`openssl rand -base64 48`), **identical** to the container's `callerSigningKey` |

This is required for production. `Caller:Mode` defaults to **`Enforce`**, and with either half of the
key missing nothing verifies and every render returns 401 — the container warns about it at startup.
On an environment that is already live, deploy `callerEnforcementMode = 'Audit'` first and move to
`Enforce` once nobody is being reported. [tenant-setup.md](tenant-setup.md) §4.4 and §5.4;
[security-and-compliance.md](security-and-compliance.md) §4.1 for what enforcement does not cover.

Restrict `prvReadEnvironmentVariableValue` to the roles that need it — it reads the *values* above,
including both secrets. [security-and-compliance.md](security-and-compliance.md) §4.4.

### 4. Create the application users + assign the two roles

**Render identity.** Power Platform admin center → target env → **Settings → Users + permissions → Application users → New app user** → pick the Entra app (`sss_DocGenClientId`) → assign the **SSS DocGen API** security role. This is how the Azure API reads Dataverse to run dataset queries.

**Seeding identity.** Repeat with a **second** app registration, and assign it **SSS DocGen Seed** only. It exists so the credential that executes a template's FetchXML cannot rewrite it.

Neither role ships in the solution; create both from the manifests against this environment's metadata:

```bash
npm run sync-role -- --manifest roles/unit4-psa.json   --env <env> --create   # or practice-pro-365.json
npm run sync-role -- --manifest roles/docgen-seed.json --env <env> --create
```

[tenant-setup.md](tenant-setup.md) §5.3 has the migration order for an environment that already runs the older single-role install — re-syncing the render role **removes** the template CRUD it used to carry, so the seeder needs its own identity first.

### 5. Seed templates

Run this as the **seeding** identity (`.env.<env>` pointing at the second app registration):

```bash
npm run seed -- --all --env <env>
```

Seeds every template under `templates/`. For a single product group, seed by code: `npm run seed <code> -- --env <env>`.

Each template is written as one transaction, and the tool prints the target org URL before it writes. Run `--dry-run` first. If the run would **delete** dataset rows (rows in Dataverse that the manifest no longer lists) and `--env` is not `dev`, `tst`, `test`, `local` or `sandbox`, it stops before writing anything and lists the rows; re-run with `--yes` once you have checked the list. `--dry-run` never needs `--yes`. `sync-role` follows the same rule when a run would **remove** privileges from an existing role (the role set is replaced); adding privileges or creating the role never needs it.

### 6. Button

Nothing to do: the global **Generate Document** button shows on the form and grid of any table that has an active template (1.0.0.12+).

## Verify

```bash
npm run health -- --env <env>
```

Resolves a template, grabs a sample record of its target table, calls `sss_GenerateDocument`, and asserts a real PDF comes back — exit 0 green / 1 red. Or manually: open a record of the template's table → **Generate Document** → pick a template → a PDF downloads.

## Diagnose

All read-only. Run them in the same shell as the install (`az` signed in to the client tenant,
`DATAVERSE_URL` set) and send the output, never secret values.

```bash
az account show --query "{sub:name, tenant:tenantId}" -o table      # right tenant and subscription?
bash infra/install.sh --check-inputs                                  # inputs only, no az writes

# Which DocGen APIs exist, which image they run and which Dataverse each serves
az containerapp list --query "[?contains(name,'docgen')].{app:name, rg:resourceGroup, image:properties.template.containers[0].image, dataverse:properties.template.containers[0].env[?name=='Dataverse__Url'].value | [0]}" -o table

# Last API errors (replace <envn>)
az containerapp logs show -g rg-sss-docgen-<envn> -n sss-docgen-<envn>-app --tail 100

DV="$DATAVERSE_URL/api/data/v9.2"
# Installed solution
az rest --method GET --resource "$DATAVERSE_URL" --uri "$DV/solutions?\$select=uniquename,version,ismanaged&\$filter=uniquename eq 'SSSDocGen'"
# Non-secret environment variables only. Never expand all sss_DocGen* values: sss_DocGenClientSecret
# and sss_DocGenCallerSigningKey can be Text variables and would print in clear.
az rest --method GET --resource "$DATAVERSE_URL" --uri "$DV/environmentvariabledefinitions?\$select=schemaname&\$filter=schemaname eq 'sss_DocGenApiBaseUrl' or schemaname eq 'sss_DocGenClientId' or schemaname eq 'sss_DocGenAuthMode'&\$expand=environmentvariabledefinition_environmentvariablevalue(\$select=value)" --query "value[].{name:schemaname, value:environmentvariabledefinition_environmentvariablevalue[0].value}" -o table
# Application user enabled? (client id of the sss-docgen-<envn> app registration)
APP_ID=$(az ad app list --display-name sss-docgen-<envn> --query "[0].appId" -o tsv)
az rest --method GET --resource "$DATAVERSE_URL" --uri "$DV/systemusers?\$select=fullname,isdisabled&\$filter=applicationid eq $APP_ID"

npm run health -- --env <envn>                                        # end-to-end PDF
```

What to look for: `sss_DocGenApiBaseUrl` and `sss_DocGenClientId` must belong to **this** environment's
container app and app registration; the container app's `Dataverse__Url` must be this environment; the
application user must not be disabled (Administration mode off). A RED from `install.sh` names the step;
fix the cause and re-run the same command.

### Common errors

| Error (step) | Cause | Fix |
|---|---|---|
| `ENVN must be dev, tst or prd` | Value like `sandbox` | `export ENVN=tst` |
| `You cannot create app registrations in this tenant` (1) | Missing Entra role | Application Administrator, or someone pre-creates `sss-docgen-<env>` |
| `You need Owner (or Contributor + User Access Administrator)` (1) | Subscription permissions | Ask for those roles |
| `VaultAlreadyExists` / `soft-deleted` (3) | Earlier attempt deleted the RG; KV kept 90 days | `az keyvault recover -n <name>` or `export KEY_VAULT_NAME=sssdg-<env>2-<suffix>` |
| Registry name not available (3) | Name taken | `export ACR_NAME=sssdg<env>2<suffix>` |
| `StorageAccountAlreadyTaken` (6) | `sssdocgen<env>docs` is global and fixed in `main.bicep` | Use another `ENVN`; real fix needs a bicep parameter |
| `Could not get a Dataverse token` | Not admin in that environment, or wrong URL | Check `.crm.` vs `.crm4.` and System Administrator |
| `Role '...' not found in the root business unit` (9) | Step 8 failed first | Re-run; read step 8's error |
| Health check 403 (11) | `DocGen.Invoke` not yet in the token | Wait 5 min, re-run |
| Health check 401 (11) | Signing key differs between container and `sss_DocGenCallerSigningKey` | Re-run; if it repeats, compare the two (names only) |
| Every render refused | `Caller__Mode` unset = Enforce | No signing key either: `install.sh --upgrade` sets `Audit`. Signing key present: keep Enforce and fix the key mismatch |
| `AADSTS7000215 invalid client secret` | Env vars still hold another environment's secret (copied sandbox) | Re-run the script; step 9 rewrites them |
| `The user is disabled` / `not a member of the organization` | Administration mode on, or application user disabled | PPAC → environment → Edit → Administration mode off |
| `0x80040205` on save | Notes disabled on the table | Enable Notes |
| Generate Document hits prod | Sandbox env vars still point to prod | Check `sss_DocGenApiBaseUrl` / `sss_DocGenClientId`; re-run the script |
| Upgrade import fails: plug-in type missing (e.g. `NotifyClientPlugin`) | Old custom build in the target | Solution ≥ 1.0.0.14 ships assembly 1.1.0.0 with new ids; the stray type can go |
| Wait-key times out after 15 min | Installer ≤ 1.0.0.12 looked for `sss_code_key` (real: `sss_codekey`) | Use ≥ 1.0.0.13 |

## Upgrade, rollback, uninstall

By inspection only, like the rest of this page: none of it has been run against a client tenant.
Names below are `install.sh`'s defaults: resource group `rg-sss-docgen-<envn>`, container app
`sss-docgen-<envn>-app`, app registration `sss-docgen-<envn>` (`<envn>` = `ENVN`, default `prd`).

### Upgrade

Run it on a sandbox first, then on production. Before production, take a Dataverse backup (Power
Platform admin center → **Backups**). In Cloud Shell, from the bundle folder:

```bash
SUBSCRIPTION_ID=<guid> DATAVERSE_URL=https://<org>.crm4.dynamics.com bash infra/install.sh --upgrade
```

Same `ENVN` / `RESOURCE_GROUP` as the install if you overrode them; the registry is the one the
container app already pulls from. `IMAGE_TAG` picks a
release (default `stable`). It:

1. prints the running image and the `az containerapp update ... --image <old>` line that rolls it back;
2. downloads the release's managed solution and imports it (skipped when the installed version is the
   same or higher; an **update**, so components a release drops stay until removed by hand);
3. copies the image into your registry and points the container at it **by digest**, changing nothing
   else on the container, except `Caller__Mode=Audit` when both that setting and the signing key are missing (an unset mode means
   `Enforce`, which refuses every render until the signing key exists; [tenant-setup.md](tenant-setup.md) §4.4);
4. runs the health check (end-to-end PDF).

It never seeds templates and never redeploys `main.bicep`, so edited templates and container settings
stay as they are. Do **not** run the plain installer on a live environment: that reseeds every
template and resets every setting it does not pass.

`SSSDocGen` must be **managed** in the environment; if it is unmanaged, stop and contact Simple Smooth
Safe (a migration, not an upgrade).

**Templates, only the ones you want** (optional, after the upgrade):

```bash
npm run seed -- --all --dry-run       # what would change; writes nothing
npm run seed <code>                   # one template
```

Seeding replaces the template in the environment with the bundle's copy. For a template that was
edited there, carry the edit into the bundle's file first, or leave that template alone. If the run
would delete dataset rows, it stops and lists them; add `-- --yes` only after checking the list.

### Rollback

- **API (container):** put back the image you recorded in step 1:
  `az containerapp update -n sss-docgen-<envn>-app -g rg-sss-docgen-<envn> --image <previous-image>`.
- **Solution:** Dataverse does not import a managed solution over a higher version, so there is no
  downgrade. Fix forward: ship the previous content with a **higher** `<Version>`. Uninstalling to
  reinstall the old version deletes all DocGen data (see below); do not do it to roll back.
- **Templates:** `npm run seed <code> -- --env <env>` from the previous release's
  `templates/` restores a template's content; it is one transaction per template.

### Uninstall

Deleting the managed solution deletes its tables **and every row in them**: templates, datasets,
licence rows (`sss_docgenlicense`) and remittance rows. Export what the client edited first
(**Advanced find** → Export to Excel on each `sss_` table).

1. Dataverse: remove the **Generate Document** buttons/flows the client added, then **Solutions** →
   `SSSDocGen` → **Delete**. Then delete the four `SSS DocGen` security roles (created unmanaged
   from `roles/`, so the solution delete leaves them) and the application user.
2. Azure: `az group delete -n rg-sss-docgen-<envn>` (container app, registry, Key Vault). Key Vault is
   soft-deleted; `az keyvault purge -n <vault>` if the name must be reused.
3. Entra: `az ad app delete --id $(az ad app list --display-name sss-docgen-<envn> --query '[0].appId' -o tsv)`.
4. Tell Simple Smooth Safe the `OrganizationId`, so the licence is marked revoked in the register.

## Notes

**What must already exist in the target environment.** Nothing beyond plain Dataverse: since 1.0.0.12 `solution.xml` has an empty `MissingDependencies` (no Sales, Project Operations, Field Service or Omnichannel). `sss_remittance` looks up `account`, which every Dataverse environment has.

**Templates and roles are per data model, not part of the import.** The `unit4-psa` templates and `roles/unit4-psa.json` need that app's `psa_*` tables, which nothing here installs. Without it, `npm run sync-role -- --manifest roles/unit4-psa.json --env <env> --create` fails with `Cannot resolve in this environment: prvAppendTopsa_Invoice, ...` and creates no role at all (the `Cannot resolve in this environment` check in `tools/sync-role.mjs`), leaving the app user with no privileges; and step 5 reports `table 'psa_project' does not exist in this environment`, skips those templates and exits 2. Use the `roles/` manifest that matches the client's model, and don't reach for `--no-preflight`. Once step 4's app user exists, `npm run seed -- --all --env <env> --dry-run` runs that same preflight without writing anything — it names every table and column the templates need that this environment does not have.

- The rendering API is per-environment (its own Azure container + Entra app). One shared API can serve multiple environments if each has an app user in that environment's Dataverse.

## Which commands here were validated, and how

Nothing in this document has been run against a live tenant: the repository has no Azure or
Dataverse credentials, and every one of these commands is a live mutation.

| Command / step | How far it was checked |
|---|---|
| `bash infra/install.sh --check-inputs`, `--help`, bad inputs | **Run here**: each input check, `--upgrade` without `ALERT_EMAIL`, unknown flags (`tools/install-dataverse.test.mjs`, last three tests). These stop before the first `az` call. |
| `install-dataverse.mjs` steps (preflight, import + polling, `sss_codekey` wait, environment variables, application user + role, notes, licence) | **Run here against a mocked Web API** (`tools/install-dataverse.test.mjs`): create-or-skip on a second run, polling to success / failure / timeout, secret values not logged. The request shapes (`ImportSolutionAsync`, `asyncoperations`, `EntityDefinitions` PUT + `PublishXml`, `systemuserroles_association/$ref`) are from the Dataverse Web API reference, not observed against an org. |
| `install.sh` steps 1–6 (`az ad`, `az rest` to Graph, `az acr import`, `az keyvault`, `az deployment group create`, role assignments) | By inspection only. They follow `infra/setup-azure.ps1` and [tenant-setup.md](tenant-setup.md) §3–§4; the Bicep parameters were checked against the `param` list of `infra/main.bicep`. `az keyvault secret set --file /dev/stdin` relies on Cloud Shell being Linux. |
| `sync-role.mjs`, `seed.mjs`, `health-check.mjs` with `DATAVERSE_TOKEN` | By inspection only — the token mode is the one `tools/dataverse.mjs` documents; the tools themselves are unchanged and covered by their own tests. |
| `install.sh --license <key>` | Mocked only (licence row create-or-skip). The `Status=ok` check reads `sss_GetDocGenUsage`, which needs the live container. |
| `pac solution import …` and the other manual steps | By inspection only, as before. The zip's version is 1.0.0.14 (read from `solution.xml` inside `solution/dist/SSSDocGen_managed.zip`). |

