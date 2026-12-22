#!/usr/bin/env bash
# infra/install.sh — install SSS DocGen in one command, from Azure Cloud Shell (Bash).
#
# Azure half (app registration, Key Vault, registry, image, container app) and Dataverse half
# (solution, roles, environment variables, application user, templates, notes, health check),
# as the signed-in administrator. Needs only az, node, unzip and openssl — all in Cloud Shell.
# No PowerShell, no pac, no GitHub PAT.
#
#   SUBSCRIPTION_ID=<guid> DATAVERSE_URL=https://<org>.crm4.dynamics.com \
#   ALERT_EMAIL=<admin@your-domain> ./infra/install.sh
#
# Re-run the same command after any failure: every step is create-or-skip.
#
#   ./infra/install.sh --upgrade            upgrade a live install: solution, then image. No templates,
#                                           no settings touched. Same SUBSCRIPTION_ID and DATAVERSE_URL.
#   ./infra/install.sh --license <key>      add the licence key later (never part of the install)
#   ./infra/install.sh --check-inputs       validate the inputs and stop
#
# Inputs (environment variables):
#   SUBSCRIPTION_ID       required  Azure subscription to deploy into
#   DATAVERSE_URL         required  https://<org>.crm<N>.dynamics.com
#   ALERT_EMAIL           required  address notified of 5xx and replica restarts. No default.
#   ROLE_MANIFEST         optional  roles/unit4-psa.json or roles/practice-pro-365.json — the data model.
#                                   Default: practice-pro-365 when the ts_invoice table exists, else unit4-psa.
#   LOCATION              optional  Azure region (default westeurope)
#   ENVN                  optional  dev | tst | prd (default prd)
#   LICENSING_PUBLIC_KEY  optional  base64 public key supplied with your licence
#   IMAGE_TAG             optional  release to install (default stable)
#   SSS_REGISTRY          optional  default sssdocgenreleases.azurecr.io (public, anonymous pull)
#   RESOURCE_GROUP, ACR_NAME, KEY_VAULT_NAME, APP_NAME
#                         optional  override the generated resource names
#
# Secrets: the client secret and the caller signing key are generated here, stored in Key Vault, and
# handed to Dataverse on stdin. They are never printed, written to a file, or put on a command line.

set -euo pipefail
export AZURE_EXTENSION_USE_DYNAMIC_INSTALL=yes_without_prompt # az containerapp is an extension

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

ZIP=solution/dist/SSSDocGen_managed.zip
RENDER_ROLE="SSS DocGen API"
KV_CLIENT_SECRET=entra-client-secret # hard-wired in main.bicep
KV_CALLER_KEY=caller-signing-key

START=$(date +%s)
STEP_NAME="start"
red()   { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
elapsed() { local s=$(( $(date +%s) - START )); printf '%02d:%02d' $((s / 60)) $((s % 60)); }
step() { STEP_NAME="$*"; printf '\n[%s +%s] %s\n' "$(date -u +%H:%M:%SZ)" "$(elapsed)" "$*"; }
note() { printf '    %s\n' "$*"; }
die()  { red "ERROR: $*" >&2; exit 1; }

usage() { sed -n '2,36p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

# ------------------------------------------------------------------------------------------- args
LICENSE_KEY="" CHECK_ONLY=0 UPGRADE=0
while (($#)); do
  case "$1" in
    --license) [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || die "--license needs the key."; LICENSE_KEY="$2"; shift ;;
    --check-inputs) CHECK_ONLY=1 ;;
    --upgrade) UPGRADE=1 ;;
    -h | --help) usage; exit 0 ;;
    *) die "Unknown argument '$1'. See --help." ;;
  esac
  shift
done

GUID_RE='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
DATAVERSE_URL="${DATAVERSE_URL:-}"; DATAVERSE_URL="${DATAVERSE_URL%/}"
[[ -n "$DATAVERSE_URL" ]] || die "DATAVERSE_URL is required (https://<org>.crm4.dynamics.com)."
[[ "$DATAVERSE_URL" =~ ^https://[a-z0-9-]+\.crm[0-9]*\.dynamics\.com$ ]] ||
  die "DATAVERSE_URL '$DATAVERSE_URL' is not a Dataverse org URL (https://<org>.crm<N>.dynamics.com)."

for tool in az node; do command -v "$tool" >/dev/null || die "'$tool' not found. Run this in Azure Cloud Shell (Bash)."; done

# Node tools authenticate as the signed-in admin; the token is fetched per call so a long install
# never outlives it (tools/dataverse.mjs, DATAVERSE_TOKEN).
dv() {
  local token
  token=$(az account get-access-token --resource "$DATAVERSE_URL" --query accessToken -o tsv) ||
    die "Could not get a Dataverse token for $DATAVERSE_URL. Are you signed in as one of its administrators?"
  DATAVERSE_URL="$DATAVERSE_URL" DATAVERSE_TOKEN="$token" node "$@"
}
ensure_npm() { [[ -d node_modules ]] || npm ci --omit=dev --no-audit --no-fund --loglevel=error; }

# ------------------------------------------------------------------- licence (off the critical path)
if [[ -n "$LICENSE_KEY" ]]; then
  step "Licence: add the key to $DATAVERSE_URL and confirm Status=ok"
  ensure_npm
  dv tools/install-dataverse.mjs license --key "$LICENSE_KEY"
  green "Licence installed ($(elapsed))."
  exit 0
fi

# --------------------------------------------------------------------------------- input checks
SUBSCRIPTION_ID="${SUBSCRIPTION_ID:-}" ROLE_MANIFEST="${ROLE_MANIFEST:-}"
LOCATION="${LOCATION:-westeurope}" ENVN="${ENVN:-prd}" IMAGE_TAG="${IMAGE_TAG:-stable}"
LICENSING_PUBLIC_KEY="${LICENSING_PUBLIC_KEY:-}"
ALERT_EMAIL="${ALERT_EMAIL:-}"
[[ "$SUBSCRIPTION_ID" =~ $GUID_RE ]] || die "SUBSCRIPTION_ID must be a subscription GUID (az account list -o table)."
((UPGRADE)) || [[ "$ALERT_EMAIL" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]] ||
  die "ALERT_EMAIL is required: the address in this subscription that should receive 5xx and restart alerts. The install does not choose one."
[[ "$ENVN" =~ ^(dev|tst|prd)$ ]] || die "ENVN must be dev, tst or prd (got '$ENVN')."
if [[ -z "$ROLE_MANIFEST" ]]; then
  # The data model decides the render role: Practice Pro 365 has ts_invoice, Unit4 PSA does not.
  tok=$(az account get-access-token --resource "$DATAVERSE_URL" --query accessToken -o tsv) ||
    die "Could not get a Dataverse token for $DATAVERSE_URL. Are you signed in as one of its administrators?"
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $tok" \
    "$DATAVERSE_URL/api/data/v9.2/EntityDefinitions(LogicalName='ts_invoice')?\$select=LogicalName")
  case $code in
    200) ROLE_MANIFEST=roles/practice-pro-365.json ;;
    404) ROLE_MANIFEST=roles/unit4-psa.json ;;
    *) die "Could not read $DATAVERSE_URL (HTTP $code) to pick the data model. Set ROLE_MANIFEST." ;;
  esac
  note "data model: $ROLE_MANIFEST"
fi
[[ -f "$ROLE_MANIFEST" ]] || die "ROLE_MANIFEST '$ROLE_MANIFEST' not found."
[[ "$(node -p "require('./$ROLE_MANIFEST').role" 2>/dev/null)" == "$RENDER_ROLE" ]] ||
  die "ROLE_MANIFEST must be a render manifest (role '$RENDER_ROLE'), not '$ROLE_MANIFEST'."
[[ -z "$LICENSING_PUBLIC_KEY" || "$LICENSING_PUBLIC_KEY" =~ ^[A-Za-z0-9+/]+=*$ ]] ||
  die "LICENSING_PUBLIC_KEY must be the base64 key you were given, on one line."
SSS_REGISTRY="${SSS_REGISTRY:-sssdocgenreleases.azurecr.io}"; SSS_REGISTRY="${SSS_REGISTRY%/}"
# The managed solution is not in the public repo: it is pulled from the SSS registry (OCI artifact
# sss-docgen-solution, same tag as the image; anonymous pull) and checked against the layer digest.
fetch_solution() {
  local reg="$SSS_REGISTRY" repo=sss-docgen-solution tok digest
  tok=$(curl -fsS "https://$reg/oauth2/token?service=$reg&scope=repository:$repo:pull" | jq -r .access_token) ||
    die "Could not reach the SSS registry $reg."
  digest=$(curl -fsS -H "Authorization: Bearer $tok" -H "Accept: application/vnd.oci.image.manifest.v1+json" \
    "https://$reg/v2/$repo/manifests/$IMAGE_TAG" | jq -r '.layers[0].digest') ||
    die "$repo:$IMAGE_TAG not found in $reg."
  mkdir -p "$(dirname "$ZIP")"
  curl -fsSL -H "Authorization: Bearer $tok" "https://$reg/v2/$repo/blobs/$digest" -o "$ZIP.part"
  echo "${digest#sha256:}  $ZIP.part" | sha256sum -c --quiet - || { rm -f "$ZIP.part"; die "$ZIP failed its checksum."; }
  mv "$ZIP.part" "$ZIP"
}
# An upgrade always downloads the release it names, never a zip left over from an earlier run.
if ((UPGRADE && !CHECK_ONLY)) || [[ ! -f "$ZIP" ]]; then
  for tool in curl jq sha256sum; do command -v "$tool" >/dev/null || die "'$tool' not found."; done
  note "downloading the managed solution ($IMAGE_TAG) from $SSS_REGISTRY"
  fetch_solution
fi
for tool in unzip openssl; do command -v "$tool" >/dev/null || die "'$tool' not found."; done
if ((CHECK_ONLY)); then green "Inputs OK."; exit 0; fi

on_exit() {
  local rc=$?
  ((rc == 0)) && return
  echo
  red "RED — install stopped at: $STEP_NAME (after $(elapsed))."
  red "Fix what the message above says and re-run the same command; finished steps are skipped."
}
trap on_exit EXIT

SUFFIX="${SUBSCRIPTION_ID//-/}"; SUFFIX="$(tr 'A-F' 'a-f' <<<"${SUFFIX:0:8}")"
RG="${RESOURCE_GROUP:-rg-sss-docgen-$ENVN}"
ACR="${ACR_NAME:-sssdg$ENVN$SUFFIX}"      # globally unique, 5-50 alphanumerics
KV="${KEY_VAULT_NAME:-sssdg-$ENVN-$SUFFIX}" # globally unique, 3-24 characters
APP="${APP_NAME:-sss-docgen-$ENVN}"
CONTAINER_APP="sss-docgen-$ENVN-app"      # ${prefix}-${env}-app in main.bicep

# ------------------------------------------------------------------------------------- upgrade
# Solution first, image second (an old image on a new solution renders; the reverse can fail every
# render), then the health check. Never seeds templates and never redeploys main.bicep, so edited
# templates and every container setting stay as they are (docs/install.md, Upgrade).
if ((UPGRADE)); then
  az account set --subscription "$SUBSCRIPTION_ID" || die "Cannot select subscription $SUBSCRIPTION_ID."
  OLD_IMAGE=$(az containerapp show -n "$CONTAINER_APP" -g "$RG" --query "properties.template.containers[0].image" -o tsv) ||
    die "No DocGen container app '$CONTAINER_APP' in '$RG'. Install first, or set ENVN/RESOURCE_GROUP."
  # The registry the app already pulls from: setup-azure.ps1 installs do not use install.sh's name.
  ACR="${OLD_IMAGE%%.*}"
  # An unset mode means Enforce, which refuses every render until both halves of the signing key
  # exist. An install with neither mode nor key starts in Audit instead (docs/tenant-setup.md §4.4).
  # By name, not value: an empty mode is a deliberate Off, and a key means Enforce already works.
  CALLER=$(az containerapp show -n "$CONTAINER_APP" -g "$RG" --query "properties.template.containers[0].env[?name=='Caller__Mode' || name=='Caller__SigningKey'].name | [0]" -o tsv)
  AUDIT=(); [[ -n "$CALLER" ]] || { AUDIT=(--set-env-vars Caller__Mode=Audit); note "no Caller__Mode and no signing key; the update sets it to Audit"; }
  note "rollback: az containerapp update -n $CONTAINER_APP -g $RG --image $OLD_IMAGE"
  ensure_npm
  VERSION=$(unzip -p "$ZIP" solution.xml | grep -o '<Version>[^<]*' | head -1 | cut -d'>' -f2)
  step "1/3 Dataverse: import $ZIP ($VERSION)"
  dv tools/install-dataverse.mjs import --zip "$ZIP" --version "$VERSION"
  dv tools/install-dataverse.mjs wait-key
  step "2/3 Container image $IMAGE_TAG"
  az acr import --name "$ACR" --source "$SSS_REGISTRY/sss-docgen-api:$IMAGE_TAG" --image "sss-docgen-api:v$VERSION" --force -o none
  # Stored under its version, never over the tag that is running (stable): that would turn the
  # rollback line above into the new image. By digest, so a new image always starts a new revision.
  DIGEST=$(az acr repository show -n "$ACR" --image "sss-docgen-api:v$VERSION" --query digest -o tsv)
  if [[ "$OLD_IMAGE" == *"@$DIGEST" && ${#AUDIT[@]} == 0 ]]; then note "already on $DIGEST; skipped"
  else az containerapp update -n "$CONTAINER_APP" -g "$RG" --image "$ACR.azurecr.io/sss-docgen-api@$DIGEST" ${AUDIT[@]+"${AUDIT[@]}"} -o none; fi
  step "3/3 Health check (end-to-end PDF)"
  for attempt in 1 2 3; do
    dv tools/health-check.mjs && { trap - EXIT; green "GREEN — upgraded to $VERSION. Total $(elapsed)."; exit 0; }
    ((attempt < 3)) && { note "retrying in 60 s"; sleep 60; }
  done
  die "Solution $VERSION and its image are in place, but the health check did not produce a PDF. Read its message above first (docs/tenant-setup.md §7 lists the usual causes). Use the rollback command only if documents that worked before the upgrade now fail."
fi

# ----------------------------------------------------------------------------------- 1 preflight
step "1/12 Preflight (read-only)"
az account set --subscription "$SUBSCRIPTION_ID" || die "Cannot select subscription $SUBSCRIPTION_ID. Run 'az login' / check access."
TENANT_ID=$(az account show --query tenantId -o tsv)
ME=$(az ad signed-in-user show --query id -o tsv) || die "Sign in as a user (not a service principal): az login."
note "subscription $(az account show --query name -o tsv), tenant $TENANT_ID"

SUB_ROLES=$(az role assignment list --assignee "$ME" --scope "/subscriptions/$SUBSCRIPTION_ID" \
  --include-inherited --include-groups --query "[].roleDefinitionName" -o tsv)
grep -qx "Owner" <<<"$SUB_ROLES" ||
  { grep -qx "Contributor" <<<"$SUB_ROLES" && grep -qx "User Access Administrator" <<<"$SUB_ROLES"; } ||
  die "You need Owner (or Contributor + User Access Administrator) on the subscription: this script grants the container app's identity access to the registry and Key Vault."

if [[ -z "$(az ad app list --display-name "$APP" --query '[0].appId' -o tsv)" ]]; then
  DIR_ROLES=$(az rest --method GET --uri 'https://graph.microsoft.com/v1.0/me/memberOf/microsoft.graph.directoryRole?$select=displayName' \
    --query "value[].displayName" -o tsv 2>/dev/null || true)
  CAN_CREATE=$(az rest --method GET --uri 'https://graph.microsoft.com/v1.0/policies/authorizationPolicy' \
    --query "defaultUserRolePermissions.allowedToCreateApps" -o tsv 2>/dev/null || true)
  grep -Eqx "Global Administrator|Application Administrator|Cloud Application Administrator|Application Developer" <<<"$DIR_ROLES" ||
    [[ "$CAN_CREATE" == "true" ]] ||
    die "You cannot create app registrations in this tenant. Ask for the Application Administrator role, or have one create '$APP' first."
fi

ensure_npm
dv tools/install-dataverse.mjs preflight --manifest "$ROLE_MANIFEST"

# ------------------------------------------------------------------------------------ 2 Entra app
step "2/12 Entra app registration '$APP' (api://<id>, v2 tokens, DocGen.Invoke)"
CLIENT_ID=$(az ad app list --display-name "$APP" --query "[0].appId" -o tsv)
[[ -n "$CLIENT_ID" ]] || CLIENT_ID=$(az ad app create --display-name "$APP" --sign-in-audience AzureADMyOrg --query appId -o tsv)
APP_OBJECT_ID=$(az ad app show --id "$CLIENT_ID" --query id -o tsv)
az ad app update --id "$CLIENT_ID" --identifier-uris "api://$CLIENT_ID"
# v2 access tokens: aud is then the bare client id, which is what main.bicep sets Entra__Audience to.
# Without this the API rejects every token with 401 (tenant-setup.md §3.3).
az rest --method PATCH --uri "https://graph.microsoft.com/v1.0/applications/$APP_OBJECT_ID" \
  --headers "Content-Type=application/json" --body '{"api":{"requestedAccessTokenVersion":2}}'
# DocGen.Invoke, Application-only. appRoles is REPLACED by a PATCH, so existing roles are kept.
ROLES_JSON=$(az ad app show --id "$CLIENT_ID" --query appRoles -o json)
if ! node -e 'process.exit(JSON.parse(process.argv[1]).some(r=>r.value==="DocGen.Invoke")?0:1)' "$ROLES_JSON"; then
  BODY=$(node -e '
    const roles = JSON.parse(process.argv[1]);
    roles.push({ id: require("crypto").randomUUID(), allowedMemberTypes: ["Application"], displayName: "DocGen Invoke",
      description: "Generate documents and read usage through the DocGen API.", value: "DocGen.Invoke", isEnabled: true });
    console.log(JSON.stringify({ appRoles: roles }));' "$ROLES_JSON")
  az rest --method PATCH --uri "https://graph.microsoft.com/v1.0/applications/$APP_OBJECT_ID" \
    --headers "Content-Type=application/json" --body "$BODY"
  note "added app role DocGen.Invoke"
fi
SP_ID=$(az ad sp show --id "$CLIENT_ID" --query id -o tsv 2>/dev/null || az ad sp create --id "$CLIENT_ID" --query id -o tsv)
ROLE_ID=""
for _ in 1 2 3 4 5 6; do # the service principal picks up a new app role a little later
  ROLE_ID=$(az ad sp show --id "$CLIENT_ID" --query "appRoles[?value=='DocGen.Invoke'].id | [0]" -o tsv)
  [[ -n "$ROLE_ID" ]] && break; sleep 10
done
[[ -n "$ROLE_ID" ]] || die "DocGen.Invoke did not appear on the service principal."
HAS=$(az rest --method GET --uri "https://graph.microsoft.com/v1.0/servicePrincipals/$SP_ID/appRoleAssignments" \
  --query "length(value[?appRoleId=='$ROLE_ID'])" -o tsv)
if [[ "$HAS" == "0" ]]; then
  # Caller and API are the same principal (tenant-setup.md §3.6). Without this every render is 403.
  az rest --method POST --uri "https://graph.microsoft.com/v1.0/servicePrincipals/$SP_ID/appRoleAssignments" \
    --headers "Content-Type=application/json" \
    --body "{\"principalId\":\"$SP_ID\",\"resourceId\":\"$SP_ID\",\"appRoleId\":\"$ROLE_ID\"}" -o none
  note "assigned DocGen.Invoke to the app's own service principal"
fi
note "client id $CLIENT_ID"

# ------------------------------------------------------------------------- 3 resource group etc.
step "3/12 Resource providers, resource group '$RG', registry '$ACR', Key Vault '$KV'"
for ns in Microsoft.App Microsoft.OperationalInsights Microsoft.Insights Microsoft.ContainerRegistry Microsoft.KeyVault; do
  az provider register --namespace "$ns" --wait -o none
done
az group create -n "$RG" -l "$LOCATION" -o none
az acr show -n "$ACR" -o none 2>/dev/null ||
  az acr create -g "$RG" -n "$ACR" -l "$LOCATION" --sku Basic --admin-enabled false -o none
az keyvault show -n "$KV" -o none 2>/dev/null ||
  az keyvault create -g "$RG" -n "$KV" -l "$LOCATION" --enable-rbac-authorization true --enable-purge-protection true -o none
KV_ID=$(az keyvault show -n "$KV" --query id -o tsv)
ACR_ID=$(az acr show -n "$ACR" --query id -o tsv)

# grant <assignee-object-id> <principal-type> <role> <scope>; prints "new" when it created one.
grant() {
  local n
  n=$(az role assignment list --assignee "$1" --role "$3" --scope "$4" --query "length(@)" -o tsv)
  if [[ "$n" == "0" ]]; then
    az role assignment create --assignee-object-id "$1" --assignee-principal-type "$2" --role "$3" --scope "$4" -o none
    echo new
  fi
}
grant "$ME" User "Key Vault Secrets Officer" "$KV_ID" >/dev/null
for i in $(seq 1 18); do # role assignments take a minute or two to apply
  az keyvault secret list --vault-name "$KV" -o none 2>/dev/null && break
  ((i == 18)) && die "Still no access to Key Vault $KV after 3 minutes."
  sleep 10
done

# --------------------------------------------------------------------------------------- 4 secrets
step "4/12 Client secret and caller signing key in Key Vault"
kv_has() { [[ -n "$(az keyvault secret show --vault-name "$KV" -n "$1" --query id -o tsv 2>/dev/null)" ]]; }
if kv_has "$KV_CLIENT_SECRET"; then
  note "$KV_CLIENT_SECRET already in Key Vault; kept (rotation: docs/tenant-setup.md §5.4)"
else
  # --append: an older credential (if any) keeps working until it is deleted by hand.
  SECRET=$(az ad app credential reset --id "$CLIENT_ID" --display-name docgen --append --query password -o tsv)
  printf '%s' "$SECRET" | az keyvault secret set --vault-name "$KV" -n "$KV_CLIENT_SECRET" --file /dev/stdin --encoding utf-8 -o none
  unset SECRET
  note "issued a client secret and stored it as $KV_CLIENT_SECRET"
fi
if kv_has "$KV_CALLER_KEY"; then
  note "$KV_CALLER_KEY already in Key Vault; kept"
else
  openssl rand -base64 48 | tr -d '\n' |
    az keyvault secret set --vault-name "$KV" -n "$KV_CALLER_KEY" --file /dev/stdin --encoding utf-8 -o none
  note "generated $KV_CALLER_KEY"
fi

# ----------------------------------------------------------------------------------------- 5 image
IMAGE="$ACR.azurecr.io/sss-docgen-api:$IMAGE_TAG"
step "5/12 Container image $IMAGE"
if [[ -n "$(az acr repository show-tags -n "$ACR" --repository sss-docgen-api --query "[?@=='$IMAGE_TAG']" -o tsv 2>/dev/null)" ]]; then
  note "already in $ACR; skipped"
else
  az acr import --name "$ACR" --source "$SSS_REGISTRY/sss-docgen-api:$IMAGE_TAG" --image "sss-docgen-api:$IMAGE_TAG" -o none
fi

# -------------------------------------------------------------------------------- 6 container app
step "6/12 Container app (infra/main.bicep), identity grants, redeploy"
deploy() {
  az deployment group create -g "$RG" -n main --template-file infra/main.bicep -o none --parameters \
    env="$ENVN" containerImage="$IMAGE" acrName="$ACR" keyVaultName="$KV" \
    entraTenantId="$TENANT_ID" entraClientId="$CLIENT_ID" dataverseUrl="$DATAVERSE_URL" \
    callerSigningKeySecretName="$KV_CALLER_KEY" licensingPublicKey="$LICENSING_PUBLIC_KEY" \
    alertEmail="$ALERT_EMAIL"
}
principal() { az containerapp show -n "$CONTAINER_APP" -g "$RG" --query identity.principalId -o tsv 2>/dev/null || true; }
PRINCIPAL_ID=$(principal)
if [[ -z "$PRINCIPAL_ID" ]]; then
  # The first deploy creates the system identity and is EXPECTED to fail to boot: that identity
  # cannot pull the image or read Key Vault until the grants below (tenant-setup.md §4).
  deploy 2>/dev/null || note "first deploy did not boot (expected on a first run)"
  PRINCIPAL_ID=$(principal)
fi
[[ -n "$PRINCIPAL_ID" ]] || die "Could not read the container app's managed identity."
# These two roles go to the container's managed identity, not to the Entra app $CLIENT_ID.
# The runtime app gets no Azure role. A GitHub deploy identity is a second app
# (infra/setup-deploy-identity.sh): Contributor on this resource group and AcrPush on this
# registry. Never Owner. See docs/production-identity.md.
NEW=$(grant "$PRINCIPAL_ID" ServicePrincipal AcrPull "$ACR_ID"; grant "$PRINCIPAL_ID" ServicePrincipal "Key Vault Secrets User" "$KV_ID")
[[ -n "$NEW" ]] && { note "granted AcrPull + Key Vault Secrets User; waiting 60 s for them to apply"; sleep 60; }
deploy
FQDN=$(az containerapp show -n "$CONTAINER_APP" -g "$RG" --query properties.configuration.ingress.fqdn -o tsv)
note "https://$FQDN"

# --------------------------------------------------------------------------------- 7 solution
VERSION=$(unzip -p "$ZIP" solution.xml | grep -o '<Version>[^<]*' | head -1 | cut -d'>' -f2)
step "7/12 Dataverse: import $ZIP ($VERSION) and wait for the template key"
dv tools/install-dataverse.mjs import --zip "$ZIP" --version "$VERSION"
dv tools/install-dataverse.mjs wait-key

# ------------------------------------------------------------------------------------------ 8 roles
step "8/12 Security roles (render, seed, and the two for people)"
for m in "$ROLE_MANIFEST" roles/docgen-seed.json roles/docgen-user.json roles/docgen-template-admin.json; do
  dv tools/sync-role.mjs --manifest "$m" --create
done

# ----------------------------------------------------------------------------- 9 env vars + user
step "9/12 Environment variables and application user"
CLIENT_SECRET=$(az keyvault secret show --vault-name "$KV" -n "$KV_CLIENT_SECRET" --query value -o tsv)
CALLER_KEY=$(az keyvault secret show --vault-name "$KV" -n "$KV_CALLER_KEY" --query value -o tsv)
printf '%s\n' \
  "sss_DocGenApiBaseUrl=https://$FQDN" \
  "sss_DocGenTenantId=$TENANT_ID" \
  "sss_DocGenClientId=$CLIENT_ID" \
  "sss_DocGenScope=api://$CLIENT_ID/.default" \
  "sss_DocGenClientSecret=$CLIENT_SECRET" \
  "sss_DocGenCallerSigningKey=$CALLER_KEY" | dv tools/install-dataverse.mjs env-vars
unset CLIENT_SECRET CALLER_KEY
dv tools/install-dataverse.mjs app-user --app-id "$CLIENT_ID" --role "$RENDER_ROLE"

# ------------------------------------------------------------------------------- 10 seed + notes
step "10/12 Templates and notes on their target tables"
# As the admin, so the render identity never holds template CRUD (tenant-setup.md §5.3).
set +e; dv tools/seed.mjs --all; rc=$?; set -e
case $rc in
  0) ;;
  2) note "some templates were skipped: their tables are not in this environment (expected)" ;;
  *) die "Seeding failed (exit $rc)." ;;
esac
dv tools/install-dataverse.mjs notes

# --------------------------------------------------------------------------------- 11 health check
step "11/12 Health check (end-to-end PDF)"
HEALTHY=0
for attempt in 1 2 3; do # a cold container and a fresh DocGen.Invoke grant both take a minute
  if dv tools/health-check.mjs; then HEALTHY=1; break; fi
  ((attempt < 3)) && { note "retrying in 60 s"; sleep 60; }
done

# ------------------------------------------------------------------------------------ 12 summary
step "12/12 Organization id"
ORG_ID=$(dv tools/install-dataverse.mjs usage 2>/dev/null | sed -n 's/^ORGANIZATION_ID=//p' || true)

trap - EXIT
echo
if ((HEALTHY)); then green "GREEN — DocGen is installed and rendering. Total $(elapsed)."
else red "RED — everything is installed but the health check did not produce a PDF. Total $(elapsed)."
  red "Read its message above; docs/tenant-setup.md §7 lists the usual causes. Re-running is safe."; fi
cat <<EOF

  API             https://$FQDN
  Dataverse       $DATAVERSE_URL
  OrganizationId  ${ORG_ID:-"(not available yet; run: ./infra/install.sh --license later, or sss_GetDocGenUsage)"}
  Key Vault       $KV  (client secret: $KV_CLIENT_SECRET, caller key: $KV_CALLER_KEY)

  Next:
  1. Send the OrganizationId above to Simple Smooth Safe to receive your licence key, then run
       ./infra/install.sh --license <key>
     (with DATAVERSE_URL set; documents are produced with or without it).
  2. Assign 'SSS DocGen User' to everyone who generates documents, and 'SSS DocGen Template Admin'
     to the few who author templates (docs/tenant-setup.md §5.3).
  3. Restrict prvReadEnvironmentVariableValue (docs/security-and-compliance.md §4.4).
EOF
((HEALTHY))
