# SSS DocGen — installation bundle

Everything needed to install DocGen into one Dataverse environment. Start with
[`docs/client/install-guide.md`](docs/client/install-guide.md) (also as PDF, English and Portuguese, in the
same folder): one command, `bash infra/install.sh`, from Azure Cloud Shell.
[`docs/tenant-setup.md`](docs/tenant-setup.md) is the full runbook behind it.

| Path | What it is |
|---|---|
| `solution/dist/SSSDocGen_managed.zip` | The managed solution. Not in the public repository: `infra/install.sh` downloads it from the public release registry |
| `infra/` | Provisioning scripts and the Bicep template for the rendering container |
| `templates/` | Template and dataset configuration, installed by `npm run seed` |
| `roles/` | Security-role manifests, applied by `npm run sync-role` |
| `docs/` | Setup, usage, verification, and the security & compliance pack |

Requires the Azure CLI, the Power Platform CLI (`pac`), and Node 18+.

This bundle contains no Simple Smooth Safe environment values. Every tenant, subscription and
credential is supplied by you at install time — see `docs/tenant-setup.md`.
