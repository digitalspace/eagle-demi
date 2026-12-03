#!/usr/bin/env bash
set -euo pipefail

# Usage: infra-postdeploy.sh <test|prod>. Optional DEPLOY_STARTED_AT (UTC ISO time) bounds the boot log.
# Exit: 0 settings intact, 1 Azure read failed, 2 bad argument, 4 a credential lost or unresolved.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENVIRONMENT="${1:-}"

# shellcheck source-path=SCRIPTDIR source=lib/azure-env.sh
source "${REPO_ROOT}/scripts/lib/azure-env.sh"
if [ "$#" -ne 1 ] || ! demi_azure_env "$ENVIRONMENT"; then
  echo "Usage: $0 <test|prod>" >&2
  exit 2
fi

API_APP="demi-api-fc-${ENVIRONMENT}"
PROVIDERS="https://management.azure.com/subscriptions/${SUBSCRIPTION}/resourceGroups/${RESOURCE_GROUP}/providers"
REFERENCE_SETTINGS=(ADMIN_API_KEY DOCLING_API_KEY MINIO_ACCESS_KEY MINIO_SECRET_KEY TRACK_CLIENT_SECRET KEYCLOAK_ADMIN_CLIENT_SECRET)
# Kept in step with the message src/utils/logger.js writes at boot.
BOOT_LOG_PREFIX='[config] Key Vault reference did not resolve'

since="${DEPLOY_STARTED_AT:-}"
if [ -z "$since" ]; then
  since=$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ)
elif ! grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$' <<<"$since"; then
  echo "DEPLOY_STARTED_AT must look like 2026-01-31T17:05:00Z" >&2
  exit 2
fi

lost=0
unresolved=0

# Only the named settings come back, so no other value enters this shell.
check_setting_shapes() {
  echo "Checking app settings on ${API_APP}"
  local names settings value
  names="'EAGLE_API_BASE'$(printf ",'%s'" "${REFERENCE_SETTINGS[@]}")"
  settings=$(az functionapp config appsettings list -n "$API_APP" -g "$RESOURCE_GROUP" \
    --subscription "$SUBSCRIPTION" --only-show-errors \
    --query "[?contains([${names}], name)].[name, value]" -o tsv) || exit 1

  # Absent, src/seed/sources.js silently repoints this environment's seed at eagle-DEV.
  value=$(awk -F'\t' '$1 == "EAGLE_API_BASE" { print $2 }' <<<"$settings")
  if [ -z "$value" ]; then
    echo "  ✗ EAGLE_API_BASE is empty or absent" >&2
    lost=1
  else
    echo "  ✓ EAGLE_API_BASE (${#value} chars)"
  fi

  # The shape, not the length: an unresolved reference is about as long as a real key.
  local name
  for name in "${REFERENCE_SETTINGS[@]}"; do
    value=$(awk -F'\t' -v n="$name" '$1 == n { print $2 }' <<<"$settings")
    case "$value" in
      '@Microsoft.KeyVault(SecretUri='*) echo "  ✓ ${name} (Key Vault reference)" ;;
      *)
        echo "  ✗ ${name} is not a Key Vault reference" >&2
        lost=1
        ;;
    esac
  done
}

check_references_resolved() {
  echo "Checking the platform resolved each Key Vault reference"
  local bad
  bad=$(az rest --method get --only-show-errors \
    --url "${PROVIDERS}/Microsoft.Web/sites/${API_APP}/config/configreferences/appsettings?api-version=2023-12-01" \
    --query "value[?properties.status!='Resolved' && !starts_with(name, 'APPSETTING_')].[name, properties.status]" \
    -o tsv) || exit 1
  if [ -n "$bad" ]; then
    while IFS=$'\t' read -r name status; do
      echo "  ✗ ${name}: ${status}" >&2
    done <<<"$bad"
    unresolved=1
  else
    echo "  ✓ every reference reports Resolved"
  fi
}

# A worker that started mid-deploy keeps the unresolved literal after ARM reports Resolved; the app
# logs the names at boot.
check_boot_log() {
  echo "Checking App Insights for a boot that saw unresolved references since ${since}"
  local query body found
  query="traces | where timestamp > datetime(${since}) and cloud_RoleName == '${API_APP}' and message startswith '${BOOT_LOG_PREFIX}' | top 1 by timestamp desc | project message"
  body=$(jq -nc --arg q "$query" '{query: $q}')
  found=$(az rest --method post --only-show-errors \
    --url "${PROVIDERS}/microsoft.insights/components/demi-insights-${ENVIRONMENT}/api/query?api-version=2020-02-02" \
    --body "$body" --query 'Tables[0].Rows[0][0]' -o tsv) || exit 1
  if [ -n "$found" ]; then
    echo "  ✗ ${found}" >&2
    unresolved=1
  else
    echo "  ✓ no such boot"
  fi
}

# Only a stop and start makes the workers re-read the references.
recycle_app() {
  echo "Stopping and starting ${API_APP} so its workers re-read the Key Vault references"
  az functionapp stop -g "$RESOURCE_GROUP" -n "$API_APP" --subscription "$SUBSCRIPTION" -o none || return 0
  trap 'az functionapp start -g "$RESOURCE_GROUP" -n "$API_APP" --subscription "$SUBSCRIPTION" -o none || true' EXIT
  sleep 10
  if ! az functionapp start -g "$RESOURCE_GROUP" -n "$API_APP" --subscription "$SUBSCRIPTION" -o none; then
    echo "✗ ${API_APP} is STOPPED and 'az functionapp start' failed; start it by hand now" >&2
    exit 4
  fi
  trap - EXIT
}

check_setting_shapes
check_references_resolved
check_boot_log

if [ "$unresolved" -ne 0 ]; then
  recycle_app
  echo "✗ a Key Vault reference did not resolve on ${API_APP}. The app was restarted once; re-run to confirm." >&2
fi
if [ "$lost" -ne 0 ] || [ "$unresolved" -ne 0 ]; then
  echo "✗ a live credential was lost or unresolved. Restore it before anything else." >&2
  exit 4
fi
echo "✓ app settings intact on ${API_APP}"
