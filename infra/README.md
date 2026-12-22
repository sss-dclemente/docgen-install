# SSS DocGen — Infrastructure

Bicep template for the DocGen API on Azure Container Apps (scale-to-zero), plus
GitHub Actions CI/CD (`.github/workflows/build.yml`, `deploy.yml`).

Per environment (`dev`/`tst`/`prd`) you need, pre-existing: a resource group, an
Azure Container Registry, and a Key Vault. `main.bicep` creates the Log
Analytics workspace, the Container Apps managed environment, and the container
app itself. ACR and Key Vault are assumed to be in the same resource group.

## Fastest path: `install.sh` in Azure Cloud Shell

One command, Azure and Dataverse together, from **[shell.azure.com](https://shell.azure.com)** in
**Bash**. Run it from the unzipped client bundle:

```bash
SUBSCRIPTION_ID=<guid> DATAVERSE_URL=https://<org>.crm4.dynamics.com ALERT_EMAIL=<admin@your-domain> \
bash infra/install.sh            # upgrade a live install: add --upgrade (no ALERT_EMAIL needed)
```

`ALERT_EMAIL` is required. It is the address in the customer's subscription that receives the 5xx
and restart alerts. There is no default.

[`docs/install.md`](../docs/install.md) has the inputs, what each of the twelve steps does, and what
to do after it is green. It is safe to re-run after a failure.

### Legacy: `setup-azure.ps1` + `setup-dataverse.ps1`

Vendor repo only; not in the client bundle. The previous two-script path (PowerShell + PAC CLI). Superseded by `install.sh` and kept only until
that has been validated on a live tenant. Neither creates the `DocGen.Invoke` app role assignment
(§3.6 of [`docs/tenant-setup.md`](../docs/tenant-setup.md); every render returns 403 without it) nor
`sss_DocGenCallerSigningKey` (every render returns 401 under the default `Enforce` without it).

## Bootstrap (once per environment)

1. **App registration (Entra ID)**
   - Create an app registration (e.g. `sss-docgen-<env>`); note tenant id + client id.
   - *Expose an API*: set Application ID URI to `api://<client-id>`, set
     `requestedAccessTokenVersion` to 2, and add the `DocGen.Invoke` app role. With v2 tokens
     the audience the API checks (`Entra__Audience`) is the **bare client-id GUID**, not
     `api://<client-id>` — see `docs/tenant-setup.md` §3.3 and §3.6.
   - Create a client secret and store it in the Key Vault as secret
     **`entra-client-secret`** (name is hard-wired in `main.bicep`).
2. **Dataverse application user**
   - In the Power Platform admin center, add an application user for the client
     id in the target Dataverse environment and assign it the DocGen security
     role (read on target tables + CRUD on `sss_documenttemplate` /
     `sss_templatedataset` for seeding).
3. **GitHub OIDC for deploys**
   - A **second** app registration, `sss-docgen-deploy-<env>`, not the runtime
     app. Federated credential for this repo
     (`repo:<org>/<repo>:environment:<env>`, or the id-based subject already
     working in dev — copy it, do not invent it). `Contributor` on the
     resource group and `AcrPush` on the ACR. No Owner, no subscription role,
     no Key Vault role. The runtime app gets no Azure role.
   - `infra/setup-deploy-identity.sh` prints that plan and, with `--apply`,
     creates it. Removing the Owner assignments that `sss-docgen-prd` still
     holds is [`docs/production-identity.md`](../docs/production-identity.md),
     and only after a dev deploy with the new app has returned `healthz 200`.
4. **First deploy** (order matters):
   1. Run the `deploy` workflow (or `az acr build` + `az deployment group create`
      manually). The image must exist in ACR before the app can start, hence
      image build first in the workflow.
   2. Expect the *first* container-app provisioning to possibly fail: the
      system-assigned identity is created during that run, but it does not yet
      have Key Vault access, and the AcrPull role assignment propagates late.
   3. Grant the app's identity (the `principalId` deployment output)
      **Key Vault Secrets User** on the Key Vault:
      `az role assignment create --assignee <principalId> --role "Key Vault Secrets User" --scope <kv-resource-id>`
      (Key Vault must use RBAC authorization; for access-policy vaults grant
      *Get* on secrets instead.)
   4. Re-run the deployment — it now provisions cleanly.
   5. Import the Dataverse solution (tables + plugin steps prerequisites).
   6. Seed templates: `npm ci && npm run seed -- --all --env <env>` (the deploy
      workflow does this automatically).
   7. Register/verify the plugin step(s) pointing at the container app FQDN
      (deployment output `fqdn`).

## GitHub environments, secrets and variables

Create GitHub environments `dev`, `tst`, `prd`; add required reviewers on
`tst` and `prd` (push to `main` auto-deploys only `dev`; `tst`/`prd` deploy via
manual `workflow_dispatch`).

Per environment:

| Name | Type | Purpose |
| --- | --- | --- |
| `AZURE_CLIENT_ID` | secret | Client id of the deploy app registration (OIDC login) |
| `AZURE_TENANT_ID` | secret | Entra tenant id (OIDC login, bicep param, seed `TENANT_ID`) |
| `AZURE_SUBSCRIPTION_ID` | secret | Target subscription |
| `DATAVERSE_CLIENT_ID` | secret | Client id used by the seed script (the DocGen app registration) |
| `DATAVERSE_CLIENT_SECRET` | secret | Its client secret (same value as the Key Vault `entra-client-secret`) |
| `AZURE_RESOURCE_GROUP` | variable | Resource group to deploy into |
| `ACR_NAME` | variable | Container registry name (no `.azurecr.io`) |
| `KEY_VAULT_NAME` | variable | Existing Key Vault name |
| `ENTRA_CLIENT_ID` | variable | DocGen API app registration client id (bicep param) |
| `DATAVERSE_URL` | variable | Dataverse environment URL |

## Notes

- **Scale-to-zero cold start**: min replicas is 0; a cold request waits
  ~10–20 s while the (Chromium-bearing) image is pulled and started. Accepted
  trade-off for a low-traffic internal service — do not "fix" by raising min
  replicas without a cost discussion.
- Container spec is fixed at CPU 1 / 2 Gi (Chromium), max 20 replicas, HTTP
  scale rule at 3 concurrent requests.
- Health probes hit `GET /healthz` on port 8080.
- Validate the template locally with `az bicep build --file infra/main.bicep`
  (or the standalone `bicep build`).
