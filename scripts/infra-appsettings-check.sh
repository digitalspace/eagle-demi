#!/usr/bin/env bash
set -euo pipefail

# Usage: infra-appsettings-check.sh <test|prod>. Lines also go to $GITHUB_STEP_SUMMARY when set.
# Exit: 0 passed, 1 Azure read failed, 2 bad argument or template, 5 live setting not in template.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENVIRONMENT="${1:-}"

# shellcheck source-path=SCRIPTDIR source=lib/azure-env.sh
source "${REPO_ROOT}/scripts/lib/azure-env.sh"
if [ "$#" -ne 1 ] || ! demi_azure_env "$ENVIRONMENT"; then
  echo "Usage: $0 <test|prod>" >&2
  exit 2
fi

# Each module with an `appSettings: [` block, and the variable in it that holds the site name.
APP_MODULES=(
  'api-function-flex.bicep apiAppName'
  'pdf-title-worker.bicep appName'
  'secret-rotator.bicep appName'
  'secret-sync.bicep syncAppName'
)

say() {
  printf '%s\n' "$1"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then printf '%s\n' "$1" >>"$GITHUB_STEP_SUMMARY"; fi
}

unreadable() {
  echo "  ✗ $1; the check cannot run" >&2
  exit 2
}

site_name() {
  local file="$1" var="$2" expr
  expr=$(sed -n "s/^var ${var} = '\\(.*\\)'\$/\\1/p" "$file")
  [ -n "$expr" ] || unreadable "no 'var ${var} = ...' in ${file#"${REPO_ROOT}"/}"
  printf '%s\n' "${expr//\$\{environmentName\}/$ENVIRONMENT}"
}

# Every name in the block, conditional entries included: the list is a superset of what one deploy sets.
template_names() {
  local file="$1" line
  local -a lines=()
  mapfile -t lines < <(awk '
    match($0, /^ *appSettings: \[/) { indent = RLENGTH - 14; inside = 1; next }
    inside && /^ *\]/ && match($0, /^ */) && RLENGTH == indent { exit }
    inside && /^ *name:/ { print }
  ' "$file")
  [ "${#lines[@]}" -gt 0 ] || unreadable "no names in the appSettings block of ${file#"${REPO_ROOT}"/}"
  for line in "${lines[@]}"; do
    [[ $line =~ ^\ *name:\ \'([^\']+)\'\ *$ ]] || unreadable "not a literal name in ${file#"${REPO_ROOT}"/}: ${line}"
    printf '%s\n' "${BASH_REMATCH[1]}"
  done
}

sites=$(az resource list -g "$RESOURCE_GROUP" --subscription "$SUBSCRIPTION" --resource-type Microsoft.Web/sites \
  --query '[].name' -o tsv --only-show-errors) || { echo "  ✗ listing the sites in ${RESOURCE_GROUP} failed" >&2; exit 1; }

say "Checking that the templates name every live app setting in ${RESOURCE_GROUP}"
failed=0
for entry in "${APP_MODULES[@]}"; do
  module="azure/modules/${entry%% *}"
  site=$(site_name "${REPO_ROOT}/${module}" "${entry#* }")
  declared=$(template_names "${REPO_ROOT}/${module}")
  if ! grep -qx -- "$site" <<<"$sites"; then
    say "- ${site} does not exist; skipped"
    continue
  fi
  # The query keeps values out of this script entirely; only names come back.
  live=$(az functionapp config appsettings list -g "$RESOURCE_GROUP" -n "$site" --subscription "$SUBSCRIPTION" \
    --query '[].name' -o tsv --only-show-errors) || { echo "  ✗ listing the app settings of ${site} failed" >&2; exit 1; }
  extra=$(grep -vxF -f <(printf '%s\n' "$declared") <<<"$live" || true)
  count=$(grep -c . <<<"$live" || true)
  if [ -z "$extra" ]; then
    say "- ✓ ${site}: ${count} live names, each in ${module}"
    continue
  fi
  failed=1
  say "- ✗ ${site}: ${count} live names, $(grep -c . <<<"$extra") not in ${module}"
  while IFS= read -r name; do say "  - ${name}"; done <<<"$extra"
done

if [ "$failed" -ne 0 ]; then
  say ""
  say "The apply replaces the whole app settings list and would delete each name above. Add it to the module's appSettings, or remove it from the app, then re-run."
  exit 5
fi
