#!/usr/bin/env bash
set -euo pipefail

# Usage: infra-preflight.sh <test|prod>. Env DEVBOX_SSH_PUBLIC_KEY, optional FORCE_FOUNDATION=true.
# Exit: 0 passed (outputs to $GITHUB_OUTPUT), 1 Azure read failed, 2 bad argument, 3 refused.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENVIRONMENT="${1:-}"

# shellcheck source-path=SCRIPTDIR source=lib/azure-env.sh
source "${REPO_ROOT}/scripts/lib/azure-env.sh"
if [ "$#" -ne 1 ] || ! demi_azure_env "$ENVIRONMENT"; then
  echo "Usage: $0 <test|prod>" >&2
  exit 2
fi

PARAM_FILE="${REPO_ROOT}/azure/main.${ENVIRONMENT}.bicepparam"
KEY_VAULT_MODULE="${REPO_ROOT}/azure/modules/key-vault.bicep"
VAULT="demi-kv-${ENVIRONMENT}"
DEVBOX="demi-devbox-${ENVIRONMENT}"
EXTRACTION_JOB_KEY='extraction-job-api-key'

# The modules main.bicep deploys only when deployFoundation is true.
FOUNDATION_MODULES=(
  azure/modules/identity.bicep
  azure/modules/key-vault.bicep
  azure/modules/cosmos-nosql.bicep
  azure/modules/cosmos-alerts.bicep
  azure/modules/observability.bicep
  azure/modules/audit-logs.bicep
  azure/modules/foundry.bicep
  azure/modules/ai-search.bicep
  azure/modules/search-existing.bicep
  azure/modules/apim.bicep
  azure/modules/static-site.bicep
  azure/modules/document-storage.bicep
  azure/modules/document-intake.bicep
  azure/modules/map-store.bicep
  azure/modules/cost-budget.bicep
)

# These decide what the foundation deploys too, so a change to one also runs it.
FOUNDATION_INPUTS=(
  azure/main.bicep
  'azure/main.*.bicepparam'
)

refused=0
deploy_extraction_job='true'
foundation='false'
devbox_exists='false'

# Names come from `requiredSecretNames` (key-vault.bicep) and `optionalSecretNames` (param file).
# Both stop at the first `]`, so a one-line `= []` yields nothing instead of eating the file.
expected_secret_names() {
  {
    awk '/^var requiredSecretNames *= *\[/{f=1} f{print; if (/\]/) exit}' "$KEY_VAULT_MODULE"
    awk '/^param optionalSecretNames *= *\[/{f=1} f{print; if (/\]/) exit}' "$PARAM_FILE"
  } | grep -o "'[a-z0-9-]*'" | tr -d "'"
}

# ARM lists names and attributes only, never values, and is not behind the vault's network rule.
list_vault_names() {
  local url="https://management.azure.com/subscriptions/${SUBSCRIPTION}/resourceGroups/${RESOURCE_GROUP}/providers/Microsoft.KeyVault/vaults/${VAULT}/secrets?api-version=2023-07-01"
  local page
  while [ -n "$url" ]; do
    page=$(az rest --method get --url "$url" -o json --only-show-errors) || return 1
    jq -r '.value[].name' <<<"$page"
    url=$(jq -r '.nextLink // empty' <<<"$page")
  done
}

check_vault_names() {
  echo "Checking ${VAULT} holds the names the app resolves"
  local -a expected=()
  local name listed
  mapfile -t expected < <(expected_secret_names)
  if [ "${#expected[@]}" -eq 0 ]; then
    echo "  ✗ no secret names found in ${KEY_VAULT_MODULE#"${REPO_ROOT}"/}; the check cannot run" >&2
    refused=1
    return 0
  fi

  # A failed read is not an empty vault: report a broken check, not every secret missing.
  if ! listed=$(list_vault_names); then
    echo "  ✗ listing secret names in ${VAULT} failed; this is not a missing-secret result" >&2
    exit 1
  fi

  for name in "${expected[@]}"; do
    if grep -qx -- "$name" <<<"$listed"; then
      echo "  ✓ ${name}"
    elif [ "$name" = "$EXTRACTION_JOB_KEY" ]; then
      # Only the job module reads this key, so its absence skips the job rather than the deploy.
      deploy_extraction_job='false'
      echo "  ! ${name} is not in ${VAULT}: the extraction job module is skipped, every other module deploys"
    else
      echo "  ✗ ${name} is not in ${VAULT}" >&2
      refused=1
    fi
  done

  if [ "$refused" -ne 0 ]; then
    cat >&2 <<EOF

Refusing to deploy. The app resolves each name above as @Microsoft.KeyVault(SecretUri=...); a name
that is not in the vault deploys clean and reads as an empty credential at runtime.
Set the missing values by hand from ${DEVBOX} with 'az keyvault secret set', never through git, a
workflow input or a template parameter, then re-run.
EOF
  fi
}

# The VM's key is set at create time and ARM refuses to change it, so a different key fails mid-apply.
check_devbox_key() {
  if ! grep -Eq '^param deployDevbox *= *true' "$PARAM_FILE"; then
    echo "deployDevbox is off in ${PARAM_FILE##*/}: no devbox key needed"
    return 0
  fi
  echo "Checking DEVBOX_SSH_PUBLIC_KEY"

  # Trim the ends only: `<algorithm> <base64> [comment]` has inner spaces, and " " must count as empty.
  local key
  key="$(printf '%s' "${DEVBOX_SSH_PUBLIC_KEY:-}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  if [ -z "$key" ]; then
    echo "  ✗ DEVBOX_SSH_PUBLIC_KEY is empty; set it as a variable on the ${ENVIRONMENT}-infra environment (for test, also on the test-infra-plan environment)" >&2
    refused=1
    return 0
  fi
  if ! grep -Eq '^ssh-(ed25519|rsa) [A-Za-z0-9+/=]+( .*)?$' <<<"$key"; then
    echo "  ✗ DEVBOX_SSH_PUBLIC_KEY is not an OpenSSH public key; expected 'ssh-ed25519 …' or 'ssh-rsa …'" >&2
    refused=1
    return 0
  fi

  local vm_rg live
  vm_rg=$(az resource list -n "$DEVBOX" --resource-type Microsoft.Compute/virtualMachines \
    --subscription "$SUBSCRIPTION" --query '[0].resourceGroup' -o tsv --only-show-errors) || exit 1
  if [ -z "$vm_rg" ]; then
    echo "  ✓ DEVBOX_SSH_PUBLIC_KEY is well formed; ${DEVBOX} does not exist yet, so this deploy creates it"
    return 0
  fi
  devbox_exists='true'
  live=$(az vm show -g "$vm_rg" -n "$DEVBOX" --subscription "$SUBSCRIPTION" --only-show-errors \
    --query 'osProfile.linuxConfiguration.ssh.publicKeys[0].keyData' -o tsv) || exit 1
  live="$(printf '%s' "$live" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  if [ "$live" != "$key" ]; then
    echo "  ✗ DEVBOX_SSH_PUBLIC_KEY differs from the key ${DEVBOX} was built with; copy the VM's key into the variable" >&2
    refused=1
    return 0
  fi
  echo "  ✓ DEVBOX_SSH_PUBLIC_KEY matches ${DEVBOX}"
}

# The last successful infra-fnd-<sha>-<HHMMSS> deployment names the commit the foundation came from.
decide_foundation() {
  echo "Deciding whether the foundation deploys"
  if [ "${FORCE_FOUNDATION:-}" = 'true' ]; then
    foundation='true'
    echo "  foundation: asked for by FORCE_FOUNDATION"
    return 0
  fi

  local last sha changed
  last=$(az deployment group list -g "$RESOURCE_GROUP" --subscription "$SUBSCRIPTION" --only-show-errors \
    --query "[?starts_with(name, 'infra-fnd-') && properties.provisioningState=='Succeeded'] | sort_by(@, &properties.timestamp) | [-1].name" \
    -o tsv) || exit 1
  if [ -z "$last" ] || [ "$last" = 'None' ]; then
    foundation='true'
    echo "  foundation: ${RESOURCE_GROUP} holds no successful infra-fnd-* deployment"
    return 0
  fi

  sha="${last#infra-fnd-}"
  sha="${sha%-*}"
  if ! git -C "$REPO_ROOT" cat-file -e "${sha}^{commit}" 2>/dev/null; then
    foundation='true'
    echo "  foundation: ${last} names a commit this checkout does not hold, so nothing to compare"
    return 0
  fi

  changed=$(git -C "$REPO_ROOT" diff --name-only "$sha" HEAD -- "${FOUNDATION_MODULES[@]}" "${FOUNDATION_INPUTS[@]}")
  if [ -n "$changed" ]; then
    foundation='true'
    echo "  foundation: changed since ${last}:"
    printf '    %s\n' "${changed//$'\n'/$'\n'    }"
    return 0
  fi
  echo "  application layer only: no foundation file changed since ${last}"
}

check_vault_names
check_devbox_key
if [ "$refused" -ne 0 ]; then
  exit 3
fi
decide_foundation

outputs="deploy_extraction_job=${deploy_extraction_job}
devbox_exists=${devbox_exists}
foundation=${foundation}"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  printf '%s\n' "$outputs" >>"$GITHUB_OUTPUT"
else
  printf '%s\n' "$outputs"
fi
