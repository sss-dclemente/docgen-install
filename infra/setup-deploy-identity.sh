#!/usr/bin/env bash
# GitHub OIDC deploy identity for one DocGen environment.
#
# The deploy app is sss-docgen-deploy-<env>. It is not the runtime app
# sss-docgen-<env>. The runtime app is the Dataverse application user and the
# client-credentials caller. It gets no Azure role from this script.
#
# Grants, and only these:
#   Contributor on the resource group
#   AcrPush on the container registry
# No subscription scope. No Owner. No Key Vault role. No User Access Administrator.
#
# Default is --plan: print the commands and do not call Azure.
# --apply runs the grants. This script never deletes a role assignment.
# Removing Owner from the production runtime app is docs/production-identity.md.
# Do that only after a dev deploy with sss-docgen-deploy-dev has returned healthz 200.
# Do not add the deletion to this script, and do not run it from CI.
set -euo pipefail

ENVN=""
SUBSCRIPTION=""
RESOURCE_GROUP=""
ACR=""
REPO="sss-dclemente/DocGen"
SUBJECT=""
APPLY=0

die() { echo "error: $*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --plan) APPLY=0 ;;
    --apply) APPLY=1 ;;
    --env) ENVN="${2:-}"; shift ;;
    --subscription) SUBSCRIPTION="${2:-}"; shift ;;
    --resource-group) RESOURCE_GROUP="${2:-}"; shift ;;
    --acr) ACR="${2:-}"; shift ;;
    --repo) REPO="${2:-}"; shift ;;
    --subject) SUBJECT="${2:-}"; shift ;;
    -h|--help)
      sed -n '2,20p' "$0"
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done

[[ "$ENVN" == "dev" || "$ENVN" == "tst" || "$ENVN" == "prd" ]] || die "--env must be dev, tst, or prd"
[[ -n "$SUBSCRIPTION" && -n "$RESOURCE_GROUP" && -n "$ACR" && -n "$SUBJECT" ]] ||
  die "--subscription, --resource-group, --acr, and --subject are required"
[[ "$SUBJECT" != *" "* ]] || die "--subject must be one token (the federated-credential subject)"
# The subject has to be copied from a deploy that already works, not invented.
# GitHub's id-based subject is repo:<owner-id>:<repo-id>:environment:<env>.
[[ "$SUBJECT" == *":environment:${ENVN}" ]] ||
  die "--subject must end in :environment:${ENVN} (copy the working dev subject and change only the environment segment)"

DEPLOY_APP="sss-docgen-deploy-${ENVN}"
RUNTIME_APP="sss-docgen-${ENVN}"
RG_SCOPE="/subscriptions/${SUBSCRIPTION}/resourceGroups/${RESOURCE_GROUP}"
ACR_SCOPE="${RG_SCOPE}/providers/Microsoft.ContainerRegistry/registries/${ACR}"

# The runtime app is a different display name, so a role grant here cannot land on it.
[[ "$DEPLOY_APP" != "$RUNTIME_APP" ]] || die "deploy app and runtime app must differ"

plan() {
  cat <<EOF
# Plan only. Nothing below has been run.
# Deploy app: ${DEPLOY_APP}
# Runtime app ${RUNTIME_APP} is not granted an Azure role.
# Roles: Contributor on ${RG_SCOPE}
#        AcrPush on ${ACR_SCOPE}
# Not granted: Owner, User Access Administrator, any subscription scope, any Key Vault role.

APP_ID=\$(az ad app list --display-name "${DEPLOY_APP}" --query "[0].appId" -o tsv)
if [[ -z "\$APP_ID" ]]; then
  APP_ID=\$(az ad app create --display-name "${DEPLOY_APP}" --sign-in-audience AzureADMyOrg --query appId -o tsv)
fi
az ad sp show --id "\$APP_ID" --query id -o tsv >/dev/null 2>&1 || az ad sp create --id "\$APP_ID" --query id -o tsv >/dev/null
SP_ID=\$(az ad sp show --id "\$APP_ID" --query id -o tsv)

# No client secret. GitHub signs in with the federated credential.
if [[ -z "\$(az ad app federated-credential list --id "\$APP_ID" --query "[?subject=='${SUBJECT}'].id | [0]" -o tsv)" ]]; then
  az ad app federated-credential create --id "\$APP_ID" --parameters '{
    "name": "docgen-deploy-${ENVN}",
    "issuer": "https://token.actions.githubusercontent.com",
    "subject": "${SUBJECT}",
    "audiences": ["api://AzureADTokenExchange"]
  }'
fi

grant() {
  local n
  n=\$(az role assignment list --assignee "\$1" --role "\$2" --scope "\$3" --query "length(@)" -o tsv)
  if [[ "\$n" == "0" ]]; then
    az role assignment create --assignee-object-id "\$1" --assignee-principal-type ServicePrincipal --role "\$2" --scope "\$3" -o none
  fi
}
grant "\$SP_ID" Contributor "${RG_SCOPE}"
grant "\$SP_ID" AcrPush "${ACR_SCOPE}"

echo "Set GitHub environment ${ENVN} secret AZURE_CLIENT_ID to \$APP_ID"
echo "Do not grant any role to ${RUNTIME_APP}."
EOF
}

if [[ "$APPLY" -eq 0 ]]; then
  plan
  exit 0
fi

command -v az >/dev/null || die "az is required for --apply"
echo "Applying deploy identity ${DEPLOY_APP}. This does not delete Owner assignments."
APP_ID=$(az ad app list --display-name "$DEPLOY_APP" --query "[0].appId" -o tsv)
if [[ -z "$APP_ID" ]]; then
  APP_ID=$(az ad app create --display-name "$DEPLOY_APP" --sign-in-audience AzureADMyOrg --query appId -o tsv)
fi
az ad sp show --id "$APP_ID" --query id -o tsv >/dev/null 2>&1 || az ad sp create --id "$APP_ID" --query id -o tsv >/dev/null
SP_ID=$(az ad sp show --id "$APP_ID" --query id -o tsv)

existing=$(az ad app federated-credential list --id "$APP_ID" --query "[?subject=='${SUBJECT}'].id | [0]" -o tsv)
if [[ -z "$existing" ]]; then
  az ad app federated-credential create --id "$APP_ID" --parameters "{
    \"name\": \"docgen-deploy-${ENVN}\",
    \"issuer\": \"https://token.actions.githubusercontent.com\",
    \"subject\": \"${SUBJECT}\",
    \"audiences\": [\"api://AzureADTokenExchange\"]
  }"
fi

grant_role() {
  local n
  n=$(az role assignment list --assignee "$1" --role "$2" --scope "$3" --query "length(@)" -o tsv)
  if [[ "$n" == "0" ]]; then
    az role assignment create --assignee-object-id "$1" --assignee-principal-type ServicePrincipal \
      --role "$2" --scope "$3" -o none
  fi
}
grant_role "$SP_ID" Contributor "$RG_SCOPE"
grant_role "$SP_ID" AcrPush "$ACR_SCOPE"

echo "AZURE_CLIENT_ID=${APP_ID}"
echo "Runtime app ${RUNTIME_APP} was not modified."
