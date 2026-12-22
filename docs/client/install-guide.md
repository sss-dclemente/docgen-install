# Install SSS DocGen in one command

One person installs DocGen in about 30 minutes from Azure Cloud Shell. Nothing is installed on your computer, and Simple Smooth Safe needs no access to your tenant.

## Before you start

**Who runs it.** One person who holds all three of these at the same time:

| Where | Role needed |
| --- | --- |
| Azure subscription | Owner (or Contributor + User Access Administrator) |
| Microsoft Entra ID | Allowed to create app registrations (Application Administrator, or a tenant that lets users register apps) |
| Target Dataverse environment | System Administrator |

The script checks all three before it changes anything, and stops with a clear message if one is missing.

**What Simple Smooth Safe sends you:**

- The DocGen bundle, a `.zip` file.
- Optionally, `LICENSING_PUBLIC_KEY`. You can also add it later.

**What you need to know about your environment:**

- The Azure subscription id (`az account list -o table` shows it).
- The Dataverse environment URL, such as `https://contoso.crm4.dynamics.com`.

## Step 1 · Open Cloud Shell and upload the bundle

1. Go to [shell.azure.com](https://shell.azure.com) and sign in as the person above.
2. If it asks, choose **Bash** (not PowerShell). If it opens in PowerShell, switch with the selector at the top left.
3. Select **Manage files → Upload** and pick the DocGen `.zip`.
4. Unzip it and go into the folder:

```bash
unzip <bundle>.zip -d docgen && cd docgen
```

## Step 2 · Run the install

Paste this, with your own values in place of the angle brackets:

```bash
SUBSCRIPTION_ID=<subscription-guid> \
DATAVERSE_URL=https://<org>.crm4.dynamics.com \
ALERT_EMAIL=<admin@your-domain> \
bash infra/install.sh
```

| Value | What to put |
| --- | --- |
| `SUBSCRIPTION_ID` | Your Azure subscription id |
| `DATAVERSE_URL` | Your Dataverse environment URL |
| `ALERT_EMAIL` | The address in your organisation that should receive server-error and restart alerts. Required. The install does not choose one. |
| `ROLE_MANIFEST` (optional) | Your data model. Detected for you: `roles/practice-pro-365.json` when the `ts_invoice` table exists, else `roles/unit4-psa.json` |
| `LOCATION` (optional) | Azure region. Default `westeurope` |
| `ENVN` (optional) | `dev`, `tst` or `prd`. Default `prd` |
| `LICENSING_PUBLIC_KEY` (optional) | Only if Simple Smooth Safe already sent it |

> To check your values without changing anything, add `--check-inputs` at the end first.

The script prints each of its 12 steps with the time, so you can follow it. Most of the wait is the solution import and the first start of the service. Leave the tab open until it finishes. The secrets it creates are kept in your Key Vault and are never shown on screen.

## Step 3 · Read the result

The last lines say **GREEN** or **RED**.

- **GREEN**: DocGen is installed and produced a real PDF in your environment. The summary shows the API address, your **OrganizationId** and the Key Vault name. Copy the OrganizationId for Step 4.
- **RED**: the message names the step that stopped and why. Fix that cause, then **run exactly the same command again**. Finished steps are skipped, so nothing is created twice.

If everything is installed but only the health check is red, see the last section.

## Step 4 · Send the OrganizationId and install the licence

1. Email the OrganizationId and your Dataverse URL to Simple Smooth Safe. You receive a licence key back.
2. In Cloud Shell, in the same folder, run:

```bash
DATAVERSE_URL=https://<org>.crm4.dynamics.com bash infra/install.sh --license <key>
```

It adds the licence and confirms its status is `ok`. Documents are produced with or without a licence, so this never blocks your users.

If you received `LICENSING_PUBLIC_KEY` only now, run the Step 2 command once more with it added, before this step.

## Upgrade

When Simple Smooth Safe announces a new release, open Cloud Shell in the same folder and run:

```bash
SUBSCRIPTION_ID=<subscription-guid> DATAVERSE_URL=https://<org>.crm4.dynamics.com \
bash infra/install.sh --upgrade
```

It imports the new solution, then switches the service to the new image, then runs the health check. Your templates and settings are not touched. It prints the command that puts the previous image back, in case you need it. Run it on a sandbox first, then on production.

## Step 5 · Give people access

The install creates four security roles. Assign two of them to people, in the Power Platform admin center:

| Role | Assign to |
| --- | --- |
| SSS DocGen User | Everyone who generates documents, on top of their usual role |
| SSS DocGen Template Admin | Only the few people who author templates |

> Template Admin lets its holders read any table DocGen can read, through the templates they write. Give it only to people you would trust with that access.

Then restrict the privilege `prvReadEnvironmentVariableValue` to the roles that need it. It can read the DocGen secrets stored in environment variables. The security guide in the bundle (`docs/security-and-compliance.md`, section 4.4) lists which roles need it.

The other two roles, SSS DocGen API and SSS DocGen Seed, are for DocGen's own identities. Do not assign them to people.

## If something goes wrong

After any fix, run the Step 2 command again. It continues from where it stopped.

| What you see | What to do |
| --- | --- |
| You need Owner on the subscription | Ask your Azure admin for Owner, or Contributor + User Access Administrator, on that subscription |
| You cannot create app registrations | Ask for the Application Administrator role in Entra ID |
| Not System Administrator in Dataverse | Assign it to yourself directly in the Power Platform admin center (a role held only through a team is not detected) |
| A privilege or table does not exist | The `ROLE_MANIFEST` does not match your data model. Use the other one, or ask Simple Smooth Safe |
| Solution `AppModuleWebResources` or `msdyn_AppFrameworkInfraExtensions` not installed | The environment has no model-driven apps enabled. Contact Microsoft support or Simple Smooth Safe |
| Warning about `msdynce_Sales` | Only the Generate button on invoices is missing. You can add it to other tables later |
| Image import fails | Cloud Shell could not reach `sssdocgenreleases.azurecr.io`. Check outbound access, then re-run |
| Health check red: 403 | Permission is still spreading through Microsoft Entra ID. Wait 10 minutes and run again |
| Health check red: no rows to render | Your environment has no record of the template's table yet. Create one and run again |

---

**Questions during the install?** Send Simple Smooth Safe the last 30 lines of the script's output. They never contain your secrets.

Simple Smooth Safe Unipessoal Lda · NIPC 518264742 · Rua Retiro dos Pacatos 50, Edifício Startup, Sala 9, 2635-224 Rio de Mouro · [simplesmoothsafe.com](https://simplesmoothsafe.com)

> PDF versions: [in English](SSS-DocGen-Installation-Guide-en.pdf) · [em português](SSS-DocGen-Installation-Guide-pt.pdf). Keep both PDFs in step with this file when it changes.
