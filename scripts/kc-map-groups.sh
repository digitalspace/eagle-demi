#!/usr/bin/env bash
# Prints, and never runs, the Admin API calls that create the map groups. A rerun of the printed
# block answers 409 for a group that already exists and changes nothing.
set -euo pipefail

usage() {
  local out=1
  [[ "${1:-0}" -eq 0 ]] || out=2
  cat >&"$out" <<'EOF'
Print the commands that create MAP, MAP/CONSULTATION (level 1) and MAP/ADMIN (level 2) in realm eao-epic.

  scripts/kc-map-groups.sh [test|prod]     (default test)

  OC_CONTEXT       oc context that can read the admin secret in 6cdc9e-<env>
  KC_ADMIN_SECRET  admin credential secret (default demi-keycloak-admin)

Paste the output into a shell at the eagle-demi checkout root.
EOF
  exit "${1:-0}"
}

case "${1:-test}" in
  -h|--help) usage ;;
  test) KC_BASE="https://test.loginproxy.gov.bc.ca/auth"; NS="6cdc9e-test" ;;
  prod) KC_BASE="https://loginproxy.gov.bc.ca/auth"; NS="6cdc9e-prod" ;;
  *) usage 1 ;;
esac
[[ $# -le 1 ]] || usage 1
OC_CONTEXT="${OC_CONTEXT:-$NS/api-silver-devops-gov-bc-ca:6443/system:serviceaccount:6cdc9e-tools:github-cicd}"
SECRET_NAME="${KC_ADMIN_SECRET:-demi-keycloak-admin}"

# The access model reads `level` and `display_name` (src/centre/access-model.js).
child() { jq -cn --arg name "$1" --arg level "$2" --arg display "$3" \
  '{name: $name, attributes: {level: [$level], display_name: [$display]}}'; }

cat <<EOF
source scripts/lib/keycloak-admin.sh
KC_TOKEN=\$(KC_ADMIN_SECRET='$SECRET_NAME' kc_admin_token '$OC_CONTEXT' '$NS')
# The token goes through /dev/fd so it never shows in ps.
kc() { curl -fsS -H @<(printf 'Authorization: Bearer %s\n' "\$KC_TOKEN") -H 'Content-Type: application/json' "\$@"; }
api='$KC_BASE/admin/realms/eao-epic'
kc -X POST "\$api/groups" -d '{"name":"MAP"}'
MAP_ID=\$(kc "\$api/group-by-path/MAP" | jq -r .id)
kc -X POST "\$api/groups/\$MAP_ID/children" -d '$(child CONSULTATION 1 'Consultation areas')'
kc -X POST "\$api/groups/\$MAP_ID/children" -d '$(child ADMIN 2 'Map admin')'
kc "\$api/groups/\$MAP_ID/children?briefRepresentation=false" | jq -r '.[] | "\(.path) level=\(.attributes.level[0]) \(.attributes.display_name[0])"'
EOF
