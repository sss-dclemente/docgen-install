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
| `GenerateInvoice` command | "Generate Document" button on the **invoice** table |
| `sss_DocGenSettings` model-driven app | Admin UI incl. the **Document templates** configuration page |

> The button ships on `invoice`. To add it to other tables, see step 6.

**Two things the package does NOT contain, and both are required.** `infra/install.sh` creates both; the manual steps below say how.

| Not shipped | Why | Step |
|---|---|---|
| The security roles | A role is bound to the data model it was exported from, and a role naming a table your environment does not have fails the import. There are **two** — `SSS DocGen API` (render) and `SSS DocGen Seed` — created from `roles/` manifests against your own environment's metadata | 4 |
| `sss_DocGenCallerSigningKey` | Not an environment-variable definition in the solution; you create it by hand. **Required for production**, because `Caller:Mode` now defaults to `Enforce` | 3 |

## Fast path: one command in Azure Cloud Shell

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
ROLE_MANIFEST=roles/unit4-psa.json \
SSS_REGISTRY=<registry>.azurecr.io SSS_REGISTRY_USER=<token-name> SSS_REGISTRY_TOKEN=<token> \
bash infra/install.sh
```

`ROLE_MANIFEST` is your data model: `roles/unit4-psa.json` (invoice / `psa_*`) or
`roles/practice-pro-365.json` (`ts_*`). There is no default on purpose; the wrong one creates a role
that grants nothing. Optional: `LOCATION` (default `westeurope`), `ENVN` (`dev` | `tst` | `prd`,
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
| 7 | Solution import (`ImportSolutionAsync`, polled) and the `sss_code_key` alternate key |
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

`sss_documenttemplate` → **Keys** → `sss_code_key` must reach **Active** (async after import). The custom API resolves templates by `Code` through this key.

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

### 6. (Optional) Add the button to other tables

The button ships on `invoice`. For another table: maker portal → table → **Edit command bar** → **+ New command** → Run JavaScript → library `sss_docgen_generate.js`, function `SssDocGen.generate`, parameter **PrimaryControl**.

## Verify

```bash
npm run health -- --env <env>
```

Resolves a template, grabs a sample record of its target table, calls `sss_GenerateDocument`, and asserts a real PDF comes back — exit 0 green / 1 red. Or manually: open an invoice → **Generate Document** → pick a template → a PDF downloads.

## Notes

**What must already exist in the target environment.** The package references three components it does not contain — recorded as missing dependencies in the `MissingDependencies` element of `solution.xml` inside `SSSDocGen_managed.zip`. Import resolves each against what the environment already has; the bracketed version is the source environment's, not a minimum.

| Required | Ships in | Referenced by | If it is not there |
|---|---|---|---|
| `invoice` table | `msdynce_Sales (9.0.4.0076)` — Sales app | the `GenerateInvoice` command | The command import may warn — the runtime (tables, API, plugin) still installs; add the button to a table the client does have (step 6). |
| Web resource `msdyn_/Images/AppModule_Default_Icon.png` | `AppModuleWebResources (2.5)` — platform | the `DocGen Settings` app's icon, by ID `953b9fac-1e5e-e611-80d6-00155ded156f` (`AppModules/sss_DocGenSettings/AppModule.xml`, icon reference) | The app module cannot be created, so the import fails outright — not a warning, and nothing else lands either. |
| Setting definition `AppChannel` | `msdyn_AppFrameworkInfraExtensions (1.0.0.19)` — platform | the app's `AppChannel` app setting (`AppModule.xml`, app settings) | Same as the icon: the app module fails, the import fails. |

The last two are platform solutions present in any environment that has model-driven apps, so in practice only the `invoice` row bites. Confirm all three before importing — both commands are read-only:

```bash
pac auth create --environment https://<client>.crm4.dynamics.com
pac solution list   # match unique names: msdynce_Sales, AppModuleWebResources, msdyn_AppFrameworkInfraExtensions
```

(If your `pac` predates the `--environment` flag it is `--url`; check `pac auth create --help`.)

**The fourth entry, `account`, is about the templates rather than the import.** The unmanaged source records `account` as required from the third-party `AssistancePSA (6.243.1.000)` (`MissingDependencies` in `solution/src/Other/Solution.xml`). It is absent from the managed package, and `account` is a base table, so it never blocks the import; what it records is that the export environment runs that PSA app. The `unit4-psa` templates and `roles/unit4-psa.json` need that app's `psa_*` tables, which nothing here installs. Without it, `npm run sync-role -- --manifest roles/unit4-psa.json --env <env> --create` fails with `Cannot resolve in this environment: prvAppendTopsa_Invoice, ...` and creates no role at all (the `Cannot resolve in this environment` check in `tools/sync-role.mjs`), leaving the app user with no privileges; and step 5 reports `table 'psa_project' does not exist in this environment`, skips those templates and exits 2. Use the `roles/` manifest that matches the client's model, and don't reach for `--no-preflight`. Once step 4's app user exists, `npm run seed -- --all --env <env> --dry-run` runs that same preflight without writing anything — it names every table and column the templates need that this environment does not have.

- The rendering API is per-environment (its own Azure container + Entra app). One shared API can serve multiple environments if each has an app user in that environment's Dataverse.

## Which commands here were validated, and how

Nothing in this document has been run against a live tenant: the repository has no Azure or
Dataverse credentials, and every one of these commands is a live mutation.

| Command / step | How far it was checked |
|---|---|
| `bash infra/install.sh --check-inputs`, `--help`, bad inputs | **Run here**: each input check, a missing registry token, unknown flags (`tools/install-dataverse.test.mjs`, last three tests). These stop before the first `az` call. |
| `install-dataverse.mjs` steps (preflight, import + polling, `sss_code_key` wait, environment variables, application user + role, notes, licence) | **Run here against a mocked Web API** (`tools/install-dataverse.test.mjs`): create-or-skip on a second run, polling to success / failure / timeout, secret values not logged. The request shapes (`ImportSolutionAsync`, `asyncoperations`, `EntityDefinitions` PUT + `PublishXml`, `systemuserroles_association/$ref`) are from the Dataverse Web API reference, not observed against an org. |
| `install.sh` steps 1–6 (`az ad`, `az rest` to Graph, `az acr import`, `az keyvault`, `az deployment group create`, role assignments) | By inspection only. They follow `infra/setup-azure.ps1` and [tenant-setup.md](tenant-setup.md) §3–§4; the Bicep parameters were checked against the `param` list of `infra/main.bicep`. `az keyvault secret set --file /dev/stdin` relies on Cloud Shell being Linux. |
| `sync-role.mjs`, `seed.mjs`, `health-check.mjs` with `DATAVERSE_TOKEN` | By inspection only — the token mode is the one `tools/dataverse.mjs` documents; the tools themselves are unchanged and covered by their own tests. |
| `install.sh --license <key>` | Mocked only (licence row create-or-skip). The `Status=ok` check reads `sss_GetDocGenUsage`, which needs the live container. |
| `pac solution import …` and the other manual steps | By inspection only, as before. The zip's version is 1.0.0.11 (read from `solution.xml` inside `solution/dist/SSSDocGen_managed.zip`). |

