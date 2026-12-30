#!/usr/bin/env bash
# #489 sre-persona tool-grant preflight. Fails the live lane BEFORE any
# fixture or journey step if the sre persona cannot use any consumed tool,
# naming every denied tool in seconds instead of hours of suite timeouts
# (run 52269367342: 29+29 cascade failures, 2h3m, from one silent denial).
# Scope: the sre persona's tools only — the deny persona is gated by
# kind-verify-deny-persona.sh; the approver persona's own grants are a
# known residual, tracked on #489 (approvals-review.spec.ts consumes
# kubernaut_approve, kubernaut_list_approval_requests and
# kubernaut_get_approval_request as approver-user; this script probes only
# the first and last of those, as the sre persona — no sre spec consumes
# list_approval_requests).
#
# Verifications (any tool error fails the preflight rather than passing):
#   1. sre-user obtains a token from the realm's direct-grant client
#      kubernaut-apifrontend (the console client has directAccessGrants
#      disabled — #459).
#   2. The token's groups claim carries sre (whole-element bare name, #465).
#   3. whoami authenticates the token on a bearer-only kubeconfig (#459)
#      and attributes it to the sre persona; Unauthorized = upstream OIDC
#      gap, fail-closed.
#   4. Every consumed tool is probed via SubjectAccessReview — the same
#      object the backend's SAR checker creates (pkg/apifrontend/auth/sar.go),
#      with user/groups from the JWT: the real enforcement path, immune to
#      the local lane's apiserver OIDC group mapping (#489 live receipt;
#      the wiring gap is fixed upstream as kubernaut#2965). All probes
#      run; the complete denied set is reported.
#
# Usage:
#   LIVE_E2E_KEYCLOAK_USERNAME=<user> LIVE_E2E_KEYCLOAK_PASSWORD=<pass> \
#     LIVE_E2E_SRE_CLIENT_SECRET=<secret> \
#     kind-verify-sre-persona.sh --hub-kubeconfig <kc> --keycloak-url <url>
set -euo pipefail

usage() { awk 'NR>1 { if ($0 ~ /^set -/) exit; sub(/^# ?/, ""); print }' "$0"; exit 2; }
[[ $# -ge 1 ]] || usage

need_value() { [[ $# -ge 2 ]] || { echo "$1 needs a value" >&2; usage; }; }

# Every tool the live suite consumes as the sre persona; a spec consuming a
# NEW sre-session tool must add it here. Harness-setup SAR-verifies the
# cluster-reader / remediation-case-reader / execution-reader tools, so they
# stay out (run 52269367342 setup receipts).
REQUIRED_TOOLS=(
  kubernaut_investigate
  kubernaut_investigate_alert
  kubernaut_discover_workflows
  kubernaut_select_workflow
  kubernaut_present_decision
  kubernaut_get_approval_request
  kubernaut_approve
  kubernaut_complete_no_action
  kubernaut_list_workflows
  kubernaut_get_workflow
  kubernaut_remediate
  kubernaut_watch
  kubernaut_get_audit_trail
)

# --list-tools prints the consumed-tool list one per line (the harnesses
# derive their seeding and counts from this — no duplicated list to drift).
if [[ "${1:-}" == "--list-tools" ]]; then
  printf '%s\n' "${REQUIRED_TOOLS[@]}"
  exit 0
fi


HUB_KUBECONFIG="" KEYCLOAK_URL=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub-kubeconfig) need_value "$@"; HUB_KUBECONFIG="$2"; shift 2 ;;
    --keycloak-url) need_value "$@"; KEYCLOAK_URL="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; usage ;;
  esac
done
[[ -n "${HUB_KUBECONFIG}" && -n "${KEYCLOAK_URL}" ]] || usage

# Credentials are env-borne; missing or empty is a usage failure.
SRE_USERNAME="${LIVE_E2E_KEYCLOAK_USERNAME:-}"  # pre-commit:allow-sensitive — env var name only, no secret value
SRE_PASSWORD="${LIVE_E2E_KEYCLOAK_PASSWORD:-}"  # pre-commit:allow-sensitive — env var name only, no secret value
SRE_CLIENT_SECRET="${LIVE_E2E_SRE_CLIENT_SECRET:-}"  # pre-commit:allow-sensitive — env var name only, no secret value
[[ -n "${SRE_USERNAME}" && -n "${SRE_PASSWORD}" && -n "${SRE_CLIENT_SECRET}" ]] || usage

# 1. Token from the realm's token endpoint, pinned to the loopback mapping.
REALM_URL="${KEYCLOAK_URL%/}"
[[ "${REALM_URL}" == https://* ]] || { echo "::error::sre persona preflight: keycloak URL is not https:// — bad URL shape: ${REALM_URL}" >&2; exit 1; }
KC_HOSTPORT="$(awk -F/ '{print $3}' <<<"${REALM_URL}")"
[[ "${KC_HOSTPORT}" == *:* ]] || { echo "::error::sre persona preflight: keycloak URL carries no port: ${REALM_URL}" >&2; exit 1; }
# Bracketed (IPv6-literal) hosts split wrongly on ':' — reject as a bad
# shape rather than build a malformed --resolve pin; the lane's manifest
# always emits a plain hostname.
[[ "${KC_HOSTPORT}" != "["* ]] || { echo "::error::sre persona preflight: keycloak URL carries a bracketed host — bad URL shape: ${REALM_URL}" >&2; exit 1; }
[[ "${KC_HOSTPORT}" != *"@"* ]] || { echo "::error::sre persona preflight: keycloak URL carries userinfo (@) — bad URL shape: ${REALM_URL}" >&2; exit 1; }
[[ -n "${KC_HOSTPORT%%:*}" ]] || { echo "::error::sre persona preflight: keycloak URL carries no host — bad URL shape: ${REALM_URL}" >&2; exit 1; }
KC_HOST="${KC_HOSTPORT%%:*}"; KC_PORT="${KC_HOSTPORT##*:}"
[[ "${KC_PORT}" =~ ^[0-9]+$ ]] || { echo "::error::sre persona preflight: keycloak URL carries a non-numeric or empty port: ${REALM_URL}" >&2; exit 1; }
# Credentials ride stdin through the jq encode and curl (--data @-); only the
# short-lived token rides kubectl's argv (#437).
TOKEN_JSON="$(curl -ksS --max-time 20 -o - -w '\n%{http_code}' \
  --resolve "${KC_HOST}:${KC_PORT}:127.0.0.1" \
  --data @- \
  "${REALM_URL}/protocol/openid-connect/token" \
  <<<"grant_type=password&client_id=kubernaut-apifrontend&client_secret=$(printf '%s' "${SRE_CLIENT_SECRET}" | jq -Rsr '@uri')&username=$(printf '%s' "${SRE_USERNAME}" | jq -Rsr '@uri')&password=$(printf '%s' "${SRE_PASSWORD}" | jq -Rsr '@uri')")" || {
  echo "::error::sre persona preflight: token request to ${REALM_URL} failed (network)" >&2
  exit 1
}
TOKEN_BODY="$(echo "${TOKEN_JSON}" | sed '$d')"
TOKEN_CODE="$(echo "${TOKEN_JSON}" | tail -1)"
if [[ "${TOKEN_CODE}" != "200" ]]; then
  # Squeeze newlines so the body renders on one line (multi-line bodies
  # from the endpoint would otherwise split the ::error:: annotation).
  echo "::error::sre persona preflight: the sre persona could not authenticate (HTTP ${TOKEN_CODE}, body: ${TOKEN_BODY//$'\n'/}) — realm drift removed the persona or changed its credentials" >&2
  exit 1
fi
ACCESS_TOKEN="$(jq -er '.access_token' <<<"${TOKEN_BODY}")" || {
  echo "::error::sre persona preflight: token response missing access_token" >&2
  exit 1
}
echo "✅ sre persona authenticated against the lane's realm"

# 2. Groups claim carries sre (fixture group /sre; mapper emits the bare name).
JWT_PAYLOAD_B64="$(cut -d. -f2 <<<"${ACCESS_TOKEN}")"
JWT_PAYLOAD_B64="$(tr '_-' '/+' <<<"${JWT_PAYLOAD_B64}")"
PAD=$(( (4 - ${#JWT_PAYLOAD_B64} % 4) % 4 ))
JWT_PAYLOAD_B64="${JWT_PAYLOAD_B64}$(printf '%*s' "${PAD}" '' | tr ' ' '=')"
JWT_PAYLOAD="$(jq -R '@base64d | fromjson | if type == "object" then . else error("payload is not an object") end' <<<"${JWT_PAYLOAD_B64}" 2>/dev/null)" || {
  echo "::error::sre persona preflight: cannot decode the token's JWT payload (base64url or JSON decode error) — a tool failure, not realm drift" >&2
  exit 1
}
GROUPS_CLAIM="$(jq '.groups // []' <<<"${JWT_PAYLOAD}")"
if ! jq -e --arg g "sre" 'type == "array" and (index($g) != null)' <<<"${GROUPS_CLAIM}" >/dev/null; then
  echo "::error::sre persona preflight: the sre persona's token carries no sre group (groups: ${GROUPS_CLAIM}) — realm drift changed the persona's group membership" >&2
  exit 1
fi
echo "✅ token carries sre"

# 3. Token authenticity + attribution on a bearer-only kubeconfig: a
#    cert-bearing config shadows --token and authenticates as its client
#    cert (#459). Runs BEFORE the SAR probes — SAR carries the JWT-parsed
#    identity, so only this check proves the token itself authenticates.
BEARER_KUBECONFIG="$(mktemp "${TMPDIR:-/tmp}/sre-persona-bearer-kubeconfig.XXXXXX")"
BUILD_STDERR_FILE="$(mktemp "${TMPDIR:-/tmp}/sre-persona-build-stderr.XXXXXX")"
SAR_STDERR_FILE="$(mktemp "${TMPDIR:-/tmp}/sre-persona-sar-stderr.XXXXXX")"
WHOAMI_STDERR_FILE="$(mktemp "${TMPDIR:-/tmp}/sre-persona-whoami-stderr.XXXXXX")"
trap 'rm -f "${BEARER_KUBECONFIG}" "${BUILD_STDERR_FILE}" "${SAR_STDERR_FILE}" "${WHOAMI_STDERR_FILE}"' EXIT

upstream_gap_error() {
  echo "::error::sre persona preflight: the hub cannot authenticate the sre persona's token (Unauthorized) — most likely the demo lane's kind apiserver carries no OIDC authenticator or the token's aud lost the apiserver client (upstream kubernaut demo-lane OIDC + audience wiring); any authentication rejection fails closed here" >&2
  exit 1
}

# kubectl wraps auth failures as "(Unauthorized)"; the parenthesized shape is
# the discriminator — an error merely containing the word is not an auth failure.
is_unauthorized_shaped() { grep -q '(Unauthorized)' <<<"$1"; }

build_bearer_kubeconfig() {
  set +e
  # 30s request timeout (the lane's KIND_KUBECTL_REQUEST_TIMEOUT): a wedged
  # apiserver fails the preflight fast instead of hanging it.
  KUBECONFIG="${HUB_KUBECONFIG}" kubectl --request-timeout=30s config view --minify --flatten -o json 2>"${BUILD_STDERR_FILE}" \
    | jq '.contexts[0].context.user = "sre-persona" | .users = [{"name": "sre-persona", "user": {}}] | ."current-context" = .contexts[0].name' \
      2>>"${BUILD_STDERR_FILE}" >"${BEARER_KUBECONFIG}"
  local view_status="${PIPESTATUS[0]}" jq_status="${PIPESTATUS[1]}"
  set -e
  local build_stderr; build_stderr="$(cat "${BUILD_STDERR_FILE}")"
  if [[ "${view_status}" -ne 0 || "${jq_status}" -ne 0 ]]; then
    echo "::error::sre persona preflight: cannot build the bearer-only kubeconfig from the hub kubeconfig (kubectl config view / jq pipeline error, stderr: '${build_stderr}') — a tool failure is a preflight failure, never a silent pass" >&2
    exit 1
  fi
  : > "${BUILD_STDERR_FILE}"
  if ! jq -er '.clusters[0].cluster.server // empty' "${BEARER_KUBECONFIG}" >/dev/null 2>>"${BUILD_STDERR_FILE}"; then
    echo "::error::sre persona preflight: the built bearer-only kubeconfig carries no cluster server (sanity check; stderr: '$(cat "${BUILD_STDERR_FILE}")') — cannot authenticate the persona" >&2
    exit 1
  fi
}
build_bearer_kubeconfig

# Positive attribution: bare username, or one prefix segment with no
# further ':' or '/' (the family's OIDC wiring emits keycloak:<user>).
set +e
WHOAMI_OUT="$(KUBECONFIG="${BEARER_KUBECONFIG}" kubectl --request-timeout=30s auth whoami --token="${ACCESS_TOKEN}" -o json 2>"${WHOAMI_STDERR_FILE}")"
WHOAMI_CODE=$?
set -e
WHOAMI_STDERR="$(cat "${WHOAMI_STDERR_FILE}")"
if [[ "${WHOAMI_CODE}" -ne 0 ]]; then
  is_unauthorized_shaped "${WHOAMI_STDERR}" && upstream_gap_error
  echo "::error::sre persona preflight: whoami attribution probe errored (exit ${WHOAMI_CODE}, stderr: '${WHOAMI_STDERR}') — a tool failure is a preflight failure, never a silent pass" >&2
  exit 1
fi
: > "${WHOAMI_STDERR_FILE}"
WHOAMI_USER="$(jq -er '.status.userInfo.username // empty' <<<"${WHOAMI_OUT}" 2>>"${WHOAMI_STDERR_FILE}")" || {
  echo "::error::sre persona preflight: whoami payload carries no username (payload: '${WHOAMI_OUT}', stderr: '$(cat "${WHOAMI_STDERR_FILE}")') — the persona cannot be attributed, never assumed" >&2
  exit 1
}
is_attributed() {
  local u="$1" e="$2" pre
  [[ "$u" == "$e" ]] && return 0
  case "$u" in
    *:"$e") pre="${u%:"$e"}" ;;
    */"$e") pre="${u%/"$e"}" ;;
    *) return 1 ;;
  esac
  [[ -n "$pre" && "$pre" != *:* && "$pre" != */* ]]
}
if ! is_attributed "${WHOAMI_USER}" "${SRE_USERNAME}"; then
  echo "::error::sre persona preflight: the token is not positively attributable to the sre persona (whoami username: '${WHOAMI_USER}', expected: '${SRE_USERNAME}' bare or under a single prefix segment with no further ':' or '/') — a token from any other identity must not pass the preflight" >&2
  exit 1
fi

# 4. Tool grants via SubjectAccessReview — the same object the backend's
#    SAR checker creates (pkg/apifrontend/auth/sar.go): user and groups come
#    from the JWT, so the probe measures the real enforcement path and is
#    immune to the local lane's apiserver OIDC group mapping (kubernaut#2965
#    live receipt: the wiring omitted --oidc-groups-claim, fixed upstream;
#    the SAR design stays either way — it probes the backend's actual path).
JWT_USERNAME="$(jq -er '.preferred_username // empty' <<<"${JWT_PAYLOAD}")" || {
  echo "::error::sre persona preflight: token carries no preferred_username claim — cannot build the SAR identity" >&2
  exit 1
}
# jq's `//` does not fire on an empty string — assert non-empty separately.
[[ -n "${JWT_USERNAME}" ]] || {
  echo "::error::sre persona preflight: token's preferred_username claim is empty — cannot build the SAR identity" >&2
  exit 1
}
# Identity consistency: the SAR identity (preferred_username) must equal the
# login identity the attribution check accepted; a realm mapping them apart
# would probe a different persona than the one whoami attributed.
[[ "${JWT_USERNAME}" == "${SRE_USERNAME}" ]] || {
  echo "::error::sre persona preflight: token's preferred_username ('${JWT_USERNAME}') does not match the login username ('${SRE_USERNAME}') — realm drift split the persona identity; refusing to probe a persona other than the one attributed" >&2
  exit 1
}
JWT_GROUPS_JSON="$(jq -c '.groups // []' <<<"${JWT_PAYLOAD}")"

check_tool_grant() {
  local tool="$1" sar_json verdict allowed
  # Reset per probe: `2>` already truncates at each redirect, but the
  # explicit reset matches the sibling temp files' discipline.
  : > "${SAR_STDERR_FILE}"
  sar_json="$(jq -nc --arg user "${JWT_USERNAME}" --argjson groups "${JWT_GROUPS_JSON}" --arg name "${tool}" \
    '{apiVersion:"authorization.k8s.io/v1",kind:"SubjectAccessReview",
      spec:{user:$user,groups:$groups,
        resourceAttributes:{verb:"use",group:"kubernaut.ai",resource:"tools",name:$name}}}')"
  set +e
  verdict="$(KUBECONFIG="${HUB_KUBECONFIG}" kubectl --request-timeout=30s create -o json -f - <<<"${sar_json}" 2>"${SAR_STDERR_FILE}")"
  local create_status=$?
  set -e
  if [[ "${create_status}" -ne 0 ]]; then
    echo "::error::sre persona preflight: SubjectAccessReview create for ${tool} errored (exit ${create_status}, stderr: '$(cat "${SAR_STDERR_FILE}")') — a tool failure is a preflight failure, never a silent pass" >&2
    exit 1
  fi
  # Extraction under set +e: a jq PARSE FAILURE (partial output, trailing
  # garbage) must fall to the named error branch, never be accepted —
  # jq's exit status is checked alongside the emptiness of the output.
  set +e
  allowed="$(jq -r 'if (.status.allowed | type) == "boolean" then .status.allowed else empty end' <<<"${verdict}" 2>/dev/null)"
  local jq_status=$?
  set -e
  if [[ "${jq_status}" -ne 0 || -z "${allowed}" ]]; then
    # Newlines squeezed: kubectl -o json pretty-prints, and a multi-line
    # interpolation splits the ::error:: annotation.
    echo "::error::sre persona preflight: SubjectAccessReview response for ${tool} carries no boolean status.allowed or failed to parse (response: '${verdict//$'\n'/ }')" >&2
    exit 1
  fi
  [[ "${allowed}" == "true" ]]
}

# Probe ALL tools and report the complete DENIED set before failing (the
# kind-preflight complete-failure-set precedent); a tool ERROR fails fast
# instead — fail-closed immediately, never a silent pass — so a denials
# report can be truncated by an erroring probe.
DENIED_TOOLS=()
for tool in "${REQUIRED_TOOLS[@]}"; do
  if check_tool_grant "${tool}"; then
    echo "✅ ${tool} granted for the sre persona"
  else
    DENIED_TOOLS+=("${tool}")
  fi
done
if [[ "${#DENIED_TOOLS[@]}" -gt 0 ]]; then
  echo "::error::sre persona preflight: the sre persona is denied ${#DENIED_TOOLS[@]} of ${#REQUIRED_TOOLS[@]} consumed tools: ${DENIED_TOOLS[*]} — SAR denied the use of these tools.kubernaut.ai resourceNames; re-verify live RBAC (kubectl get clusterrole kubernaut-tool-sre -o jsonpath='{.rules[*].resourceNames}') before re-filing against kubernaut#1869 / kubernaut-operator#278 (#489)" >&2
  exit 1
fi
echo "✅ sre persona holds all ${#REQUIRED_TOOLS[@]} consumed tool grants — attributed as ${WHOAMI_USER} — the journey can run"
