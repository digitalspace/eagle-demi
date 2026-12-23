#!/usr/bin/env bash
set -euo pipefail

# Gives .github/workflows/infra.yaml its Azure identities for one environment. The c4b0a8 management
# group blocks granting Contributor, Owner and RBAC Administrator, hence the custom roles below.
usage() {
  cat <<'EOF'
Usage: scripts/bootstrap-infra.sh [--dry-run] --env <test|prod> <resource-group>
  --dry-run       print the roles and every Azure write instead of running them; reads nothing
                  from Azure or GitHub, and shows the default OIDC subject prefix
  --env           test: a plan identity for test-infra-plan (pull requests) and a deploy identity
                  for test-infra. prod: a deploy identity for prod-infra only, since no pull
                  request runs against prod
  resource-group  the group scripts/lib/azure-env.sh names for that environment
Run by hand, once per environment, as someone who can create roles and role assignments on the
resource group and on its subscription (the malware scanner role is subscription-wide), with gh
signed in: the federated credential subject uses the repo's OIDC prefix read from GitHub.
Rerunning updates the roles, assignments and federated credentials in place. Rerun after a deploy creates an identity the
templates grant roles to: the deploy identity may grant Azure roles only to principals that existed
here. That limit does not cover Cosmos data-plane role assignments, which the templates deploy.
Rerun after intakeTagReaderRoleId changes in the param file: this run creates the intake tag-read role
under that id and lets the deploy identity grant it.
Rerun once the subscription's Defender storageDataScanner exists: the deploy identity may then grant
it the malware scanner role that on-upload scanning needs.
EOF
}

DRY_RUN=0
ENVIRONMENT=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --env) ENVIRONMENT="${2:-}"; shift "$(( $# > 1 ? 2 : 1 ))" ;;
    -h|--help) usage; exit 0 ;;
    -*) usage >&2; exit 2 ;;
    *) break ;;
  esac
done
if [ "$#" -ne 1 ]; then usage >&2; exit 2; fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib/azure-env.sh
source "${REPO_ROOT}/scripts/lib/azure-env.sh"
demi_azure_env "$ENVIRONMENT" || { usage >&2; exit 2; }
if [ "$1" != "$RESOURCE_GROUP" ]; then
  echo "${ENVIRONMENT} deploys into ${RESOURCE_GROUP} (scripts/lib/azure-env.sh), not $1" >&2
  exit 2
fi

REPO='digitalspace/eagle-demi'
SUBJECT_PREFIX="repo:${REPO}"
RG_ID="/subscriptions/${SUBSCRIPTION}/resourceGroups/${RESOURCE_GROUP}"
PLAN_IDENTITY="eagle-demi-infra-plan-${ENVIRONMENT}"
INFRA_IDENTITY="eagle-demi-infra-${ENVIRONMENT}"
PLAN_ENV="${ENVIRONMENT}-infra-plan"
INFRA_ENV="${ENVIRONMENT}-infra"
READER='acdd72a7-3385-48ef-bd42-f606fba81ae7'
SUB_ID="/subscriptions/${SUBSCRIPTION}"

# Turning on-upload malware scanning on for an account that never had it ("action set 2" in
# Microsoft's Defender for Storage prerequisites). Without these, Azure answers 201 and stores it off.
SCANNER_ACTIONS=('Microsoft.Security/datascanners/read' 'Microsoft.Security/datascanners/write')
SCANNER_ROLE='cd50fd1f-0421-46f2-8cce-afc587dbcc77'

# One entry per resource provider azure/main.bicep and its modules deploy. Compute is listed action by
# action so the role cannot run commands on the devbox; disks/write covers its implicit OS disk.
DEPLOY_ACTIONS=(
  'Microsoft.Resources/deployments/*'
  'Microsoft.Resources/subscriptions/resourceGroups/read'
  'Microsoft.Web/*'
  'Microsoft.Storage/*'
  'Microsoft.DocumentDB/*'
  'Microsoft.KeyVault/*'
  'Microsoft.ApiManagement/*'
  'Microsoft.Search/*'
  'Microsoft.CognitiveServices/*'
  'Microsoft.App/*'
  'Microsoft.EventGrid/*'
  'Microsoft.Insights/*'
  'Microsoft.OperationalInsights/*'
  'Microsoft.Consumption/budgets/*'
  'Microsoft.Security/defenderForStorageSettings/*'
  'Microsoft.Security/advancedThreatProtectionSettings/read'
  'Microsoft.Security/advancedThreatProtectionSettings/write'
  'Microsoft.DevTestLab/schedules/*'
  'Microsoft.Network/privateEndpoints/*'
  'Microsoft.Network/networkInterfaces/*'
  'Microsoft.Compute/virtualMachines/read'
  'Microsoft.Compute/virtualMachines/write'
  'Microsoft.Compute/virtualMachines/start/action'
  'Microsoft.Compute/virtualMachines/deallocate/action'
  'Microsoft.Compute/disks/read'
  'Microsoft.Compute/disks/write'
  'Microsoft.ManagedIdentity/userAssignedIdentities/read'
  'Microsoft.ManagedIdentity/userAssignedIdentities/write'
  'Microsoft.ManagedIdentity/userAssignedIdentities/assign/action'
  'Microsoft.Authorization/roleAssignments/read'
  'Microsoft.Authorization/roleAssignments/write'
  'Microsoft.Authorization/roleAssignments/delete'
)
# The templates call no list*() function and the vault uses RBAC, so none of these is needed. Kept:
# sites/config/list/action: infra-postdeploy.sh, check-api-functions.sh, infra-appsettings-check.sh use it.
DEPLOY_NOT_ACTIONS=(
  'Microsoft.Compute/virtualMachines/runCommand/action'
  'Microsoft.Compute/virtualMachines/runCommands/*'
  'Microsoft.Storage/storageAccounts/listkeys/action'
  'Microsoft.Storage/storageAccounts/regeneratekey/action'
  'Microsoft.Storage/storageAccounts/listAccountSas/action'
  'Microsoft.Storage/storageAccounts/listServiceSas/action'
  'Microsoft.Storage/storageAccounts/localusers/listKeys/action'
  'Microsoft.Storage/storageAccounts/localusers/regeneratePassword/action'
  'Microsoft.DocumentDB/databaseAccounts/listKeys/action'
  'Microsoft.DocumentDB/databaseAccounts/readonlykeys/action'
  'Microsoft.DocumentDB/databaseAccounts/readonlykeys/read'
  'Microsoft.DocumentDB/databaseAccounts/listConnectionStrings/action'
  'Microsoft.DocumentDB/databaseAccounts/regenerateKey/action'
  'Microsoft.Search/searchServices/listAdminKeys/action'
  'Microsoft.Search/searchServices/listQueryKeys/action'
  'Microsoft.Search/searchServices/createQueryKey/action'
  'Microsoft.Search/searchServices/regenerateAdminKey/action'
  'Microsoft.CognitiveServices/accounts/listKeys/action'
  'Microsoft.CognitiveServices/accounts/regenerateKey/action'
  'Microsoft.KeyVault/vaults/accessPolicies/write'
  'Microsoft.KeyVault/vaults/deploy/action'
  'Microsoft.Web/sites/host/listkeys/action'
  'Microsoft.Web/sites/host/functionkeys/write'
  'Microsoft.Web/sites/host/systemkeys/write'
  'Microsoft.Web/sites/functions/listkeys/action'
  'Microsoft.Web/sites/functions/listsecrets/action'
  'Microsoft.Web/sites/functions/keys/write'
  'Microsoft.Web/sites/publishxml/*'
  'Microsoft.ApiManagement/*/listSecrets/action'
  'Microsoft.ApiManagement/*/listValue/action'
  'Microsoft.ApiManagement/*/regeneratePrimaryKey/action'
  'Microsoft.ApiManagement/*/regenerateSecondaryKey/action'
  'Microsoft.ApiManagement/service/portalConfigs/listDelegationSecrets/action'
  'Microsoft.ApiManagement/service/portalConfigs/listMediaContentSecrets/action'
  'Microsoft.ApiManagement/service/gateways/keys/action'
  'Microsoft.ApiManagement/service/gateways/listKeys/action'
  'Microsoft.ApiManagement/service/gateways/regenerateKey/action'
  'Microsoft.ApiManagement/service/gateways/generateToken/action'
  'Microsoft.ApiManagement/service/gateways/token/action'
  'Microsoft.ApiManagement/service/gateways/listDebugCredentials/action'
  'Microsoft.ApiManagement/service/getssotoken/action'
  'Microsoft.ApiManagement/service/users/token/action'
  'Microsoft.ApiManagement/service/users/generateSsoUrl/action'
  'Microsoft.ApiManagement/service/users/keys/read'
  'Microsoft.ApiManagement/service/tenants/keys/*'
)
# The roles azure/main.bicep grants; the deploy identity may grant or revoke these and no other.
# check_grantable fails when the templates and this list differ.
GRANTABLE=(
  '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3 Storage Table Data Contributor'
  '17d1049b-9a84-46fb-8f53-869881c3d3ab Storage Account Contributor'
  '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1 Storage Blob Data Reader'
  '3913510d-42f4-4e42-8a64-420c390055eb Monitoring Metrics Publisher'
  '4633458b-17de-408a-b874-0445c86b69e6 Key Vault Secrets User'
  '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd Cognitive Services OpenAI User'
  '72fafb9e-0641-4937-9268-a91bfd8191a3 Cost Management Reader'
  '73c42c96-874c-492b-b04d-ab87d138a893 Log Analytics Reader'
  '8ebe5a00-799e-43f5-93ac-243d3dce84a7 Search Index Data Contributor'
  '974c5e8b-45b9-4653-ba55-5f855dd0fb88 Storage Queue Data Contributor'
  'b7e6dc6d-f1e8-4753-8033-0f276bb0955b Storage Blob Data Owner'
  'b86a8fe4-44ce-4948-aee5-eccb2c155cd7 Key Vault Secrets Officer'
  'ba92f5b4-2d11-453d-a403-e96b0029c9fe Storage Blob Data Contributor'
  'c6a89b2d-59bc-44d0-9896-0f6e12d7b80a Storage Queue Data Message Sender'
  'db58b8e5-c6ad-4a2a-8342-4190687cbf4a Storage Blob Delegator'
  'fb879df8-f326-4884-b1cf-06f3ad86be52 Virtual Machine User Login'
  'fbdf93bf-df7d-467e-a4d2-9458aa1360c8 Cosmos DB Account Reader Role'
)

# Who the templates grant roles to: <principalId expression in a role assignment> <source>. uami: and
# apim: names get -<env> and are read from Azure; param: values come from the param file.
GRANTEES=(
  'identityPrincipalId uami:demi-identity'
  'apiPrincipalId uami:demi-identity'
  'jobIdentity.properties.principalId uami:demi-extract-identity'
  'workerIdentity.properties.principalId uami:demi-pdf-title-identity'
  'rotatorIdentity.properties.principalId uami:demi-rotator-identity'
  'intakeIdentity.properties.principalId uami:demi-intake'
  'mapJobIdentity.properties.principalId uami:eagle-map-build'
  'mapJobIdentity.properties.principalId uami:eagle-map-import'
  'apim.identity.principalId apim:demi-apim'
  'readerPrincipalId param:readerPrincipalId'
  'uploaderPrincipalId param:frontendUploaderPrincipalId'
  'entraSshPrincipalId param:devboxEntraSshPrincipalId'
  'indexerPrincipalId param:existingSearchIndexerPrincipalId'
)
CORE_IDENTITY="demi-identity-${ENVIRONMENT}"

TEMPLATES=("${REPO_ROOT}/azure/main.bicep")
mapfile -t -O 1 TEMPLATES < <(grep -oE "'\./modules/[a-z-]+\.bicep'" "${REPO_ROOT}/azure/main.bicep" \
  | tr -d "'" | sort -u | sed "s|^\.|${REPO_ROOT}/azure|")

# check_drift <list name> <from templates> <from list>: exits when the two differ.
check_drift() {
  [ "$2" = "$3" ] && return 0
  echo "$1 differs from azure/main.bicep and its modules (< templates, > list):" >&2
  diff <(echo "$2") <(echo "$3") | grep '^[<>]' >&2
  exit 1
}

# Every role GUID in the templates. The 00000000-... ids are Cosmos data-plane sqlRoleDefinitions,
# which ARM roleAssignments never see.
check_grantable() {
  check_drift GRANTABLE \
    "$(grep -ohE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' "${TEMPLATES[@]}" | grep -v '^00000000-' | sort -u)" \
    "$(printf '%s\n' "${GRANTABLE[@]}" | cut -d' ' -f1 | sort -u)"
}

# Every principalId expression inside an ARM role assignment resource in the templates.
check_grantees() {
  check_drift GRANTEES \
    "$(awk "/^resource [A-Za-z0-9_]+ 'Microsoft.Authorization\/roleAssignments@/{f=1} f && /^}/{f=0} f && /^ *principalId:/{print \$2}" "${TEMPLATES[@]}" | sort -u)" \
    "$(printf '%s\n' "${GRANTEES[@]}" | cut -d' ' -f1 | sort -u)"
}

fail() { echo "$*" >&2; exit 1; }

# Sets GRANTEE_IDS. A missing module identity is left out: its module is off here, or its first deploy
# stops at the role grant and this script runs again after.
resolve_grantees() {
  local source kind name id uamis='' apims='' indexer_rid live
  GRANTEE_IDS=()
  if [ "$DRY_RUN" = 0 ]; then
    uamis=$(az identity list --subscription "$SUBSCRIPTION" -g "$RESOURCE_GROUP" --query '[].[name, principalId]' -o tsv) \
      || fail "listing identities in ${RESOURCE_GROUP} failed"
    apims=$(az resource list --subscription "$SUBSCRIPTION" -g "$RESOURCE_GROUP" --resource-type Microsoft.ApiManagement/service \
      --query '[].[name, identity.principalId]' -o tsv) || fail "listing API Management in ${RESOURCE_GROUP} failed"
  fi
  for source in $(printf '%s\n' "${GRANTEES[@]}" | cut -d' ' -f2 | sort -u); do
    kind=${source%%:*} name=${source#*:}
    if [ "$kind" = param ]; then
      id=$(jq -r --arg k "$name" '.parameters[$k].value // empty' <<<"$PARAMS_JSON")
      [ -n "$id" ] && GRANTEE_IDS+=("$id") && echo "  ${name} ${id}"
      continue
    fi
    name="${name}-${ENVIRONMENT}"
    if [ "$DRY_RUN" = 1 ]; then
      id="<${name} principal-id>"
    elif [ "$kind" = uami ]; then
      id=$(awk -v n="$name" '$1 == n {print $2}' <<<"$uamis")
    else
      id=$(awk -v n="$name" '$1 == n {print $2}' <<<"$apims")
    fi
    if [ -z "$id" ] && [ "$name" = "$CORE_IDENTITY" ]; then
      fail "${name} does not exist in ${RESOURCE_GROUP}. On a new environment, create it first, then rerun:
  az deployment group create -g ${RESOURCE_GROUP} -f azure/modules/identity.bicep -p environmentName=${ENVIRONMENT} tags={}"
    fi
    if [ -z "$id" ]; then
      echo "  ! ${name} does not exist, so no role can be granted to it; rerun after a deploy creates it"
      continue
    fi
    GRANTEE_IDS+=("$id")
    echo "  ${name} ${id}"
  done

  # The cross-group search identity: the param file holds both its resource id and its principal id.
  indexer_rid=$(jq -r '.parameters.existingSearchIndexerIdentityId.value // empty' <<<"$PARAMS_JSON")
  if [ -n "$indexer_rid" ] && [ "$DRY_RUN" = 0 ]; then
    live=$(az identity show --ids "$indexer_rid" --query principalId -o tsv) || fail "cannot read ${indexer_rid}; it must exist first"
    [ "$live" = "$(jq -r '.parameters.existingSearchIndexerPrincipalId.value' <<<"$PARAMS_JSON")" ] \
      || fail "existingSearchIndexerPrincipalId in ${PARAM_FILE##*/} is not the principal of ${indexer_rid##*/} (${live})"
  fi
}

# Sets SCANNER_ID to the object id of the subscription's Defender scanner, which Defender grants
# SCANNER_ROLE on each scanned account; empty while the scanner does not exist yet.
resolve_scanner() {
  local out
  SCANNER_ID=''
  if [ "$DRY_RUN" = 1 ]; then
    SCANNER_ID='<storageDataScanner principal-id>'
  elif out=$(az rest --method get --query identity.principalId -o tsv \
    --url "https://management.azure.com${SUB_ID}/providers/Microsoft.Security/datascanners/storageDataScanner?api-version=2026-08-01" 2>&1); then
    SCANNER_ID=$out
  else
    grep -qiE 'not ?found' <<<"$out" || fail "reading storageDataScanner in ${SUB_ID} failed: ${out}"
  fi
  if [ -z "$SCANNER_ID" ]; then
    echo "  ! storageDataScanner does not exist in ${SUB_ID}, so on-upload scanning cannot be turned on yet."
    echo "    A subscription Owner turns on-upload malware scanning on for any one storage account there"
    echo "    (portal: the account, then Microsoft Defender for Cloud), which creates it; then rerun."
    return
  fi
  echo "  storageDataScanner ${SCANNER_ID}"
}

# require_rbac_write <scope>: fails unless the caller's own roles allow role definition and role
# assignment writes on <scope>. Checked before any write, so a missing right applies nothing.
require_rbac_write() {
  local scope=$1 perms
  [ "$DRY_RUN" = 1 ] && return
  perms=$(az rest --method get \
    --url "https://management.azure.com${scope}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01") \
    || fail "reading your permissions on ${scope} failed"
  jq -e '
    def m($p; $a): $a | test("^" + ($p | gsub("[.]"; "\\.") | gsub("[*]"; ".*")) + "$"; "i");
    def allowed($a): any(.value[]; any(.actions[]; m(.; $a)) and (any(.notActions[]; m(.; $a)) | not));
    allowed("Microsoft.Authorization/roleDefinitions/write") and allowed("Microsoft.Authorization/roleAssignments/write")
  ' <<<"$perms" >/dev/null || fail "You cannot create roles and role assignments on ${scope}.
The deploy identity needs a role there for Defender's malware scanner (${SCANNER_ACTIONS[*]}).
Ask a subscription Owner to run this script; nothing was changed."
}

run() {
  if [ "$DRY_RUN" = 1 ]; then printf '+'; printf ' %q' "$@"; echo; else "$@"; fi
}

uuid5() {
  python3 -c 'import sys,uuid;print(uuid.uuid5(uuid.NAMESPACE_URL,sys.argv[1]))' "$1"
}

rg_of() { cut -d/ -f1-5 <<<"$1"; }

# identity <name> <github-environment>: creates both and sets PRINCIPAL_ID.
identity() {
  local name=$1 env=$2
  echo "identity ${name} in ${RESOURCE_GROUP}, trusting environment ${env}"
  run az identity create --subscription "$SUBSCRIPTION" -g "$RESOURCE_GROUP" -n "$name" -l "$LOCATION" -o none
  run az identity federated-credential create --subscription "$SUBSCRIPTION" -g "$RESOURCE_GROUP" \
    --identity-name "$name" -n "github-${env}" \
    --issuer 'https://token.actions.githubusercontent.com' \
    --subject "${SUBJECT_PREFIX}:environment:${env}" --audiences 'api://AzureADTokenExchange' -o none
  if [ "$DRY_RUN" = 1 ]; then
    PRINCIPAL_ID="<${name} principal-id>"
  else
    PRINCIPAL_ID=$(az identity show --subscription "$SUBSCRIPTION" -g "$RESOURCE_GROUP" -n "$name" --query principalId -o tsv)
  fi
}

# assign <scope-id> <role-guid> <principal-id> [condition]. ARM directly: `az role assignment create`
# calls Graph, which needs a separate consent scope.
assign() {
  local scope=$1 role=$2 principal=$3 condition=${4:-} body url out i
  body=$(python3 -c '
import json, sys
role, principal, condition = sys.argv[1:]
p = {"roleDefinitionId": role, "principalId": principal, "principalType": "ServicePrincipal"}
if condition:
    p.update(condition=condition, conditionVersion="2.0")
print(json.dumps({"properties": p}))' \
    "$(cut -d/ -f1-3 <<<"$scope")/providers/Microsoft.Authorization/roleDefinitions/${role}" "$principal" "$condition")
  url="https://management.azure.com${scope}/providers/Microsoft.Authorization/roleAssignments/$(uuid5 "${scope}/${principal}/${role}")?api-version=2022-04-01"
  if [ "$DRY_RUN" = 1 ]; then
    run az rest --method put -o none --url "$url" --body "$body"
    return
  fi
  # A new identity or role takes a minute to become visible to ARM; retry.
  for i in 1 2 3 4 5 6; do
    out=$(az rest --method put -o none --url "$url" --body "$body" 2>&1) && return
    grep -q RoleAssignmentExists <<<"$out" && { echo "already assigned"; return; }
    [ "$i" = 6 ] && { echo "role assignment failed after retries: $out" >&2; exit 1; }
    sleep 15
  done
}

# custom_role <role-id> <name> <description> <assignable-scope> <action>... [-- <not-action>...
# [-- <data-action>...]]: creates the role or updates it in place and sets ROLE_GUID.
custom_role() {
  local name=$2 description=$3 scope=$4 body
  ROLE_GUID=$1
  shift 4
  body=$(python3 -c '
import json, sys
name, description, scope, *rest = sys.argv[1:]
groups = [[]]
for arg in rest:
    if arg == "--":
        groups.append([])
    else:
        groups[-1].append(arg)
actions, not_actions, data_actions = (groups + [[], []])[:3]
print(json.dumps({"properties": {"roleName": name, "type": "CustomRole", "description": description,
    "permissions": [{"actions": actions, "notActions": not_actions, "dataActions": data_actions}],
    "assignableScopes": [scope]}}))' \
    "$name" "$description" "$scope" "$@")
  run az rest --method put -o none --body "$body" \
    --url "https://management.azure.com${scope}/providers/Microsoft.Authorization/roleDefinitions/${ROLE_GUID}?api-version=2022-04-01"
}

check_grantable
check_grantees

# The token's subject follows the repo's OIDC settings; a credential with any other prefix fails
# with AADSTS700213, so read it rather than assume the default.
if [ "$DRY_RUN" = 0 ]; then
  command -v gh >/dev/null || fail "gh is missing; it reads the OIDC subject prefix of ${REPO}"
  SUBJECT_PREFIX=$(gh api "repos/${REPO}/actions/oidc/customization/sub" --jq .sub_claim_prefix) \
    || fail "reading the OIDC subject prefix of ${REPO} with gh failed"
  [[ $SUBJECT_PREFIX == repo:* ]] || fail "gh returned no OIDC subject prefix for ${REPO}: '${SUBJECT_PREFIX}'"
fi

# A dummy key: the param file needs one to compile, and neither subnets nor principals depend on it.
PARAM_FILE="${REPO_ROOT}/azure/main.${ENVIRONMENT}.bicepparam"
PARAMS_JSON=$(DEVBOX_SSH_PUBLIC_KEY='ssh-ed25519 AAAA' \
  az bicep build-params --file "$PARAM_FILE" --stdout --only-show-errors | jq -r .parametersJson)

# The intake identity's grant on `incoming` names this role; bicep cannot create it, the deploy role
# has no roleDefinitions/write.
TAG_READER_ROLE=$(jq -r '.parameters.intakeTagReaderRoleId.value // empty' <<<"$PARAMS_JSON")
[ -z "$TAG_READER_ROLE" ] || [[ $TAG_READER_ROLE =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] \
  || fail "intakeTagReaderRoleId in ${PARAM_FILE##*/} is not a lowercase GUID: ${TAG_READER_ROLE}"
TAG_READER_NAME="eagle-demi-intake-tag-read-${ENVIRONMENT}"

# Every subnet the deployment joins (private endpoints, VNet integration, Container Apps, devbox NIC).
mapfile -t SUBNETS < <(jq -r '.parameters | to_entries[] | select(.key | endswith("SubnetId"))
  | .value.value // empty | select(. != "")' <<<"$PARAMS_JSON" | sort -u)
[ "${#SUBNETS[@]}" -gt 0 ] || { echo "${PARAM_FILE}: no subnet ids" >&2; exit 1; }
NETWORK_RG_ID=$(rg_of "${SUBNETS[0]}")
for subnet in "${SUBNETS[@]}"; do
  case "$subnet" in /subscriptions/*/subnets/*) ;; *) echo "${PARAM_FILE}: not a subnet id: ${subnet}" >&2; exit 1 ;; esac
  [ "$(rg_of "$subnet")" = "$NETWORK_RG_ID" ] \
    || { echo "${subnet} is outside ${NETWORK_RG_ID}; the subnet join role covers one group" >&2; exit 1; }
done

ROLE_NAME="eagle-demi-infra-${ENVIRONMENT}"

echo "Deploy role ${ROLE_NAME} on ${RESOURCE_GROUP}"
printf '  action     %s\n' "${DEPLOY_ACTIONS[@]}"
printf '  notAction  %s\n' "${DEPLOY_NOT_ACTIONS[@]}"
echo "  roleAssignments write and delete only for these roles:"
printf '    %s\n' "${GRANTABLE[@]}"
[ -z "$TAG_READER_ROLE" ] || echo "    ${TAG_READER_ROLE} ${TAG_READER_NAME}"
echo "  and only to these principals:"
resolve_grantees
echo "  and ${SCANNER_ROLE} Defender Storage Malware Data Scanner, only to Defender's scanner:"
resolve_scanner
SCANNER_ROLE_NAME="eagle-demi-datascanners-${ENVIRONMENT}"
echo "Scanner role ${SCANNER_ROLE_NAME} on ${SUB_ID}"
printf '  action     %s\n' "${SCANNER_ACTIONS[@]}"
echo "Subnet join on ${NETWORK_RG_ID##*/}:"
printf '  %s\n' "${SUBNETS[@]##*/}"
echo

guid_set() { echo "{$(printf '%s\n' "$@" | sort -u | paste -sd, | sed 's/,/, /g')}"; }
ROLES=$(guid_set "${GRANTABLE[@]%% *}" ${TAG_READER_ROLE:+"$TAG_READER_ROLE"})
WHO=$(guid_set "${GRANTEE_IDS[@]}")
# grant <@Request|@Resource> <roles> <principals>: the assignment names one of the roles and one of the principals.
grant() {
  echo "(${1}[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals ${2} AND ${1}[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals ${3})"
}
# A separate clause, so the scanner gets no template role and no grantee gets the scanner role.
grants() {
  local scanner=''
  [ -z "$SCANNER_ID" ] || scanner=" OR $(grant "$1" "{${SCANNER_ROLE}}" "{${SCANNER_ID}}")"
  echo "$(grant "$1" "$ROLES" "$WHO")${scanner}"
}
CONDITION="((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR $(grants @Request)) AND ((!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})) OR $(grants @Resource))"
# Azure caps a role assignment condition at 8 KB.
[ "${#CONDITION}" -le 8192 ] || fail "the condition is ${#CONDITION} bytes, over the 8 KB limit"
echo "Condition (${#CONDITION} bytes):"
echo "  ${CONDITION}"
echo

if [ "$DRY_RUN" = 1 ]; then
  LOCATION='<location of the resource group>'
else
  LOCATION=$(az group show --subscription "$SUBSCRIPTION" -n "$RESOURCE_GROUP" --query location -o tsv)
fi
require_rbac_write "$SUB_ID"

if [ "$ENVIRONMENT" = test ]; then
  echo "[plan] ${PLAN_IDENTITY}: Reader and a what-if role on ${RESOURCE_GROUP}"
  identity "$PLAN_IDENTITY" "$PLAN_ENV"
  PLAN_PRINCIPAL_ID=$PRINCIPAL_ID
  assign "$RG_ID" "$READER" "$PRINCIPAL_ID"
  # what-if with --validation-level ProviderNoRbac needs only read access on each resource.
  custom_role "$(uuid5 "${RG_ID}/eagle-demi-infra-whatif")" "eagle-demi-infra-plan-${ENVIRONMENT}" \
    'Run a what-if of azure/main.bicep. Cannot change a resource.' "$RG_ID" 'Microsoft.Resources/deployments/*'
  assign "$RG_ID" "$ROLE_GUID" "$PRINCIPAL_ID"
fi

echo "[deploy] ${INFRA_IDENTITY}: ${ROLE_NAME} on ${RESOURCE_GROUP}, role grants limited by condition"
identity "$INFRA_IDENTITY" "$INFRA_ENV"
INFRA_PRINCIPAL_ID=$PRINCIPAL_ID
for id in "${GRANTEE_IDS[@]}"; do
  case "$id" in "$INFRA_PRINCIPAL_ID"|"${PLAN_PRINCIPAL_ID:-$INFRA_PRINCIPAL_ID}")
    fail "${id} is the deploy or plan identity; the condition must never let it grant roles to itself" ;;
  esac
done
custom_role "$(uuid5 "${RG_ID}/eagle-demi-infra")" "$ROLE_NAME" 'Deploy azure/main.bicep from GitHub Actions.' "$RG_ID" \
  "${DEPLOY_ACTIONS[@]}" -- "${DEPLOY_NOT_ACTIONS[@]}"
assign "$RG_ID" "$ROLE_GUID" "$INFRA_PRINCIPAL_ID" "$CONDITION"

echo "[scanner] ${INFRA_IDENTITY}: ${SCANNER_ROLE_NAME} on ${SUB_ID}"
custom_role "$(uuid5 "${SUB_ID}/eagle-demi-datascanners")" "$SCANNER_ROLE_NAME" \
  "Turn Defender for Storage on-upload malware scanning on from GitHub Actions." "$SUB_ID" "${SCANNER_ACTIONS[@]}"
assign "$SUB_ID" "$ROLE_GUID" "$INFRA_PRINCIPAL_ID"

if [ -n "$TAG_READER_ROLE" ]; then
  echo "[intake] ${TAG_READER_NAME}: blob tag read only, granted to demi-intake-${ENVIRONMENT} by the templates"
  custom_role "$TAG_READER_ROLE" "$TAG_READER_NAME" \
    'Read blob index tags. The intake sweep reads the malware scan result with it and can never set one.' "$RG_ID" \
    -- -- 'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/tags/read'
fi

# A custom role is defined no lower than a resource group, so it lives on the networking group and is
# assigned on each subnet only.
echo "[subnets] ${INFRA_IDENTITY}: join on each subnet"
custom_role "$(uuid5 "${NETWORK_RG_ID}/eagle-demi-subnet-join")" "eagle-demi-subnet-join-${ENVIRONMENT}" \
  'Join DEMI private endpoints, VNet integration and the devbox to a landing-zone subnet.' "$NETWORK_RG_ID" \
  'Microsoft.Network/virtualNetworks/read' 'Microsoft.Network/virtualNetworks/subnets/read' \
  'Microsoft.Network/virtualNetworks/subnets/join/action'
for subnet in "${SUBNETS[@]}"; do
  assign "$subnet" "$ROLE_GUID" "$INFRA_PRINCIPAL_ID"
done

envs=("$INFRA_ENV")
[ "$ENVIRONMENT" = test ] && envs=("$PLAN_ENV" "$INFRA_ENV")
cat <<OUT

Then in GitHub, ${REPO} (names only; read each value where it says):
OUT
for env in "${envs[@]}"; do
  case "$env" in
    test-infra-plan) policy='no deployment policy (pull requests run here)' ;;
    test-infra) policy='deployment branch policy: main only' ;;
    prod-infra) policy='deployment tag policy: v* only; required reviewers' ;;
  esac
  identity_name=$INFRA_IDENTITY
  [ "$env" = "$PLAN_ENV" ] && identity_name=$PLAN_IDENTITY
  cat <<OUT
  environment ${env}: ${policy}
    secret   AZURE_CLIENT_ID        az identity show -g ${RESOURCE_GROUP} -n ${identity_name} --query clientId -o tsv
    secret   AZURE_TENANT_ID        az account show --subscription <AZURE_SUBSCRIPTION_ID> --query tenantId -o tsv
    variable AZURE_SUBSCRIPTION_ID  as in scripts/lib/azure-env.sh
    variable AZURE_RESOURCE_GROUP   ${RESOURCE_GROUP}
    variable DEVBOX_SSH_PUBLIC_KEY  the devbox public key (OpenShift secret demi-app-secrets in 6cdc9e-${ENVIRONMENT})
OUT
done
if [ "$ENVIRONMENT" = test ]; then
  echo "    variable INFRA_APPLY            on ${INFRA_ENV}: true lets a push to main apply; unset runs what-if only"
else
  echo "  tag ruleset on v*: only the people who release may create v* tags, since any v* tag can apply prod"
fi
