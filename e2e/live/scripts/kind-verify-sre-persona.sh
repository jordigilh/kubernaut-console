#!/usr/bin/env bash
# #489 sre-persona tool-grant preflight.
#
# The lane's Keycloak realm (staged by setup-demo-infra from upstream
# test/infrastructure/keycloak-realm-demo.json) provisions sre-user with the
# /sre group (the realm mapper's full.path:false emits the bare name "sre").
# The live suite consumes eleven MCP tools as the sre persona, granted by
# operator-rendered and harness-owned ClusterRoles and enforced server-side
# by SAR. Run 52269367342 showed those grants can drift for the whole run
# (rules reconciled only at teardown) while the setup-time SAR checks pass:
# 29+29 cascading suite timeouts from one silent denial, 2h3m burned. This
# preflight fails the run BEFORE any fixture or journey step if the sre
# persona cannot use any consumed tool — the denial is named in seconds,
# not discovered as opaque suite timeouts.
#
# Verifications (a tool error fails the preflight rather than passing):
#   1. The sre persona can obtain a token from the SAME realm (credential +
#      user existence). The grant rides the realm's direct-grant client
#      kubernaut-apifrontend (directAccessGrantsEnabled in the fixture; the
#      console client has directAccessGrants disabled by design — #459).
#   2. The token's groups claim carries sre (whole-element bare name — #465).
#   3. `kubectl auth can-i use tools.kubernaut.ai/<tool>` answers yes for
#      every consumed tool, probed on a BEARER-ONLY kubeconfig so the hub
#      kubeconfig's client cert cannot shadow --token (#459). The loop probes
#      ALL tools and reports the complete denied set before failing (the
#      kind-preflight complete-failure-set precedent). SAR aggregates across
#      every bound role, so a yes asserts "some role grants this persona the
#      tool" — it does not pin which role. can-i stdout is the contract
#      ("no" exits 1); an Unauthorized-shaped failure from either probe is
#      the demo lane's missing OIDC authenticator — fail-closed, never a
#      silent pass. The token's aud keeps kubernaut-console (the fixture's
#      apifrontend-audience scope), which the hub apiserver's OIDC
#      authenticator validates — an audience-scope change in the fixture
#      surfaces as Unauthorized here, named by the upstream-gap message.
#   4. The probe identity is positively attributed via `kubectl auth whoami`
#      AFTER the tool loop, so a yes from any other identity cannot pass the
#      gate and an unauthenticatable token is answered by the first can-i
#      probe with whoami never reached.
#
# Usage:
#   LIVE_E2E_KEYCLOAK_USERNAME=<user> LIVE_E2E_KEYCLOAK_PASSWORD=<pass> \
#     LIVE_E2E_SRE_CLIENT_SECRET=<secret> \
#     kind-verify-sre-persona.sh --hub-kubeconfig <kc> --keycloak-url <url>
#   (the persona pair is exported at the job level; the direct-grant
#   client's secret is scoped to the preflight step, same env-borne
#   pattern as the deny-persona preflight's #459 scoping)
set -euo pipefail

# The usage window is anchored, not line-numbered: it spans the whole
# header comment block (from line 2 to just before `set -euo pipefail`),
# so a longer header does not truncate the Usage block.
usage() { awk 'NR>1 { if ($0 ~ /^set -/) exit; sub(/^# ?/, ""); print }' "$0"; exit 2; }
[[ $# -ge 1 ]] || usage

need_value() { [[ $# -ge 2 ]] || { echo "$1 needs a value" >&2; usage; }; }

HUB_KUBECONFIG="" KEYCLOAK_URL=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub-kubeconfig) need_value "$@"; HUB_KUBECONFIG="$2"; shift 2 ;;
    --keycloak-url) need_value "$@"; KEYCLOAK_URL="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; usage ;;
  esac
done
[[ -n "${HUB_KUBECONFIG}" && -n "${KEYCLOAK_URL}" ]] || usage
# Credentials are env-borne (the deny-persona preflight's owner-disposition
# pattern): missing or empty is a usage failure, same as a missing flag value.
SRE_USERNAME="${LIVE_E2E_KEYCLOAK_USERNAME:-}"  # pre-commit:allow-sensitive — env var name only, no secret value
SRE_PASSWORD="${LIVE_E2E_KEYCLOAK_PASSWORD:-}"  # pre-commit:allow-sensitive — env var name only, no secret value
# Same realm direct-grant client as the deny preflight (kubernaut-apifrontend),
# under a persona-correctly-named step env — not a reuse of the deny-named var.
SRE_CLIENT_SECRET="${LIVE_E2E_SRE_CLIENT_SECRET:-}"  # pre-commit:allow-sensitive — env var name only, no secret value
[[ -n "${SRE_USERNAME}" && -n "${SRE_PASSWORD}" && -n "${SRE_CLIENT_SECRET}" ]] || usage

# The eleven tools the live suite consumes as the sre persona (#489 R5; a
# spec consuming a NEW sre-session tool must add it here). kubernaut_remediate
# is the autonomous-fix.spec.ts fire-and-forget path, same logged-in sre
# persona. Excluded with the setup SAR receipts from run 52269367342's log:
# the cluster-reader, remediation-case-reader and execution-reader tools are
# each SAR-verified by the harness setup with their own ✅ line.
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
)

# 1. The persona authenticates against the same realm (token endpoint).
#    The realm URL arrives as https://keycloak:8443/realms/kubernaut-demo.
REALM_URL="${KEYCLOAK_URL%/}"
[[ "${REALM_URL}" == https://* ]] || { echo "::error::sre persona preflight: keycloak URL is not https:// — bad URL shape: ${REALM_URL}" >&2; exit 1; }
# Pin the hostname to the loopback node mapping the way kind-preflight.sh
# does, DERIVED from the manifest URL so a different host/port mismatches
# loudly at the assert below instead of silently failing as "network".
KC_HOSTPORT="$(awk -F/ '{print $3}' <<<"${REALM_URL}")"
[[ "${KC_HOSTPORT}" == *:* ]] || { echo "::error::sre persona preflight: keycloak URL carries no port: ${REALM_URL}" >&2; exit 1; }
[[ "${KC_HOSTPORT}" != *"@"* ]] || { echo "::error::sre persona preflight: keycloak URL carries userinfo (@) — bad URL shape: ${REALM_URL}" >&2; exit 1; }
[[ -n "${KC_HOSTPORT%%:*}" ]] || { echo "::error::sre persona preflight: keycloak URL carries no host — bad URL shape: ${REALM_URL}" >&2; exit 1; }
KC_HOST="${KC_HOSTPORT%%:*}"; KC_PORT="${KC_HOSTPORT##*:}"
# The *:* shape check above passes an EMPTY port (https://keycloak:/...)
# and a non-numeric one: both would flow into --resolve as a broken pin
# ("keycloak::127.0.0.1") instead of failing loudly. Pin the port
# numerically so a bad URL shape dies at the assert, not as "network".
[[ "${KC_PORT}" =~ ^[0-9]+$ ]] || { echo "::error::sre persona preflight: keycloak URL carries a non-numeric or empty port: ${REALM_URL}" >&2; exit 1; }
# The persona credentials AND the direct-grant client's secret ride stdin
# through BOTH the jq URL-encoding and the curl request (#437 discipline:
# no credential on any process's argv). `printf '%s'` feeds jq an
# unterminated final line; `jq -R` still encodes it, and command
# substitution strips jq's trailing newline. The final body then rides
# curl's stdin (--data @-). The short-lived ACCESS_TOKEN does ride
# kubectl's argv (--token) on the single-tenant ephemeral runner — that is
# the only credential on any argv (the script's contract: the persona's
# credentials are not recorded or exposed).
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
  echo "::error::sre persona preflight: the sre persona could not authenticate (HTTP ${TOKEN_CODE}) — realm drift removed the persona or changed its credentials" >&2
  exit 1
fi
ACCESS_TOKEN="$(jq -er '.access_token' <<<"${TOKEN_BODY}")" || {
  echo "::error::sre persona preflight: token response missing access_token" >&2
  exit 1
}
echo "✅ sre persona authenticated against the lane's realm"

# 2. The token's groups claim carries sre (the persona's identity is its
#    group, not any direct grant; the fixture group is /sre and the realm
#    mapper's full.path:false emits the bare name).
# JWT payload segments are unpadded base64url; jq's @base64d needs padded
# standard base64. Convert, decode ONCE into a variable, and report a
# decode error separately from a missing group.
JWT_PAYLOAD_B64="$(cut -d. -f2 <<<"${ACCESS_TOKEN}")"
JWT_PAYLOAD_B64="$(tr '_-' '/+' <<<"${JWT_PAYLOAD_B64}")"
PAD=$(( (4 - ${#JWT_PAYLOAD_B64} % 4) % 4 ))
JWT_PAYLOAD_B64="${JWT_PAYLOAD_B64}$(printf '%*s' "${PAD}" '' | tr ' ' '=')"
JWT_PAYLOAD="$(jq -R '@base64d | fromjson | if type == "object" then . else error("payload is not an object") end' <<<"${JWT_PAYLOAD_B64}" 2>/dev/null)" || {
  echo "::error::sre persona preflight: cannot decode the token's JWT payload (base64url or JSON decode error) — a tool failure, not realm drift" >&2
  exit 1
}
GROUPS_CLAIM="$(jq '.groups // []' <<<"${JWT_PAYLOAD}")"
# #465: full.path:false emits the bare name; index() matches whole elements.
if ! jq -e --arg g "sre" 'type == "array" and (index($g) != null)' <<<"${GROUPS_CLAIM}" >/dev/null; then
  echo "::error::sre persona preflight: the sre persona's token carries no sre group (groups: ${GROUPS_CLAIM}) — realm drift changed the persona's group membership" >&2
  exit 1
fi
echo "✅ token carries sre"

# 3. Tool grants probed on a BEARER-ONLY kubeconfig: a cert-bearing
#    kubeconfig shadows --token and authenticates as its client cert
#    (kubernetes-admin, X509 credential-id — #459 probe receipt), so the
#    admin credentials are stripped from the view output before the token
#    ever reaches kubectl.
BEARER_KUBECONFIG="$(mktemp "${TMPDIR:-/tmp}/sre-persona-bearer-kubeconfig.XXXXXX")"
BUILD_STDERR_FILE="$(mktemp "${TMPDIR:-/tmp}/sre-persona-build-stderr.XXXXXX")"
CAN_I_STDERR_FILE="$(mktemp "${TMPDIR:-/tmp}/sre-persona-cani-stderr.XXXXXX")"
WHOAMI_STDERR_FILE="$(mktemp "${TMPDIR:-/tmp}/sre-persona-whoami-stderr.XXXXXX")"
trap 'rm -f "${BEARER_KUBECONFIG}" "${BUILD_STDERR_FILE}" "${CAN_I_STDERR_FILE}" "${WHOAMI_STDERR_FILE}"' EXIT

# The option-B message for ANY Unauthorized-shaped failure (can-i or
# whoami): the hub cannot authenticate the persona's token — the demo
# lane's kind apiserver carries no OIDC authenticator, or the token's aud
# lost kubernaut-console (the fixture's apifrontend-audience scope).
upstream_gap_error() {
  echo "::error::sre persona preflight: the hub cannot authenticate the sre persona's token (Unauthorized) — most likely the demo lane's kind apiserver carries no OIDC authenticator or the token's aud lost kubernaut-console (upstream kubernaut demo-lane OIDC + audience wiring); any authentication rejection fails closed here" >&2
  exit 1
}

# kubectl wraps authentication failures as "(Unauthorized)" (v1.36.1:
# 'error: You must be logged in to the server (Unauthorized)' /
# 'Error from server (Unauthorized): ...' — #459 probe receipts). The
# parenthesized shape is the discriminator: an unrelated error merely
# CONTAINING the word must not claim the OIDC upstream-gap cause.
is_unauthorized_shaped() { grep -q '(Unauthorized)' <<<"$1"; }

# Build the bearer-only kubeconfig from the hub kubeconfig: keep server +
# CA, drop every user credential. ."current-context" is quoted — jq lexes
# the unquoted form as subtraction. BOTH pipeline stages write their
# stderr to the capture file so the error message reports whichever
# stage failed.
build_bearer_kubeconfig() {
  set +e
  KUBECONFIG="${HUB_KUBECONFIG}" kubectl config view --minify --flatten -o json 2>"${BUILD_STDERR_FILE}" \
    | jq '.contexts[0].context.user = "sre-persona" | .users = [{"name": "sre-persona", "user": {}}] | ."current-context" = .contexts[0].name' \
      2>>"${BUILD_STDERR_FILE}" >"${BEARER_KUBECONFIG}"
  local view_status="${PIPESTATUS[0]}" jq_status="${PIPESTATUS[1]}"
  set -e
  local build_stderr; build_stderr="$(cat "${BUILD_STDERR_FILE}")"
  if [[ "${view_status}" -ne 0 || "${jq_status}" -ne 0 ]]; then
    echo "::error::sre persona preflight: cannot build the bearer-only kubeconfig from the hub kubeconfig (kubectl config view / jq pipeline error, stderr: '${build_stderr}') — a tool failure is a preflight failure, never a silent pass" >&2
    exit 1
  fi
  # Sanity check the BUILT kubeconfig: a view that served no cluster
  # leaves nothing to probe. Its own message, distinct from the pipeline
  # error above; the file is truncated first so a non-fatal pipeline
  # warning cannot leak into the sanity message; the sanity jq's own
  # diagnostics are captured too.
  : > "${BUILD_STDERR_FILE}"
  if ! jq -er '.clusters[0].cluster.server // empty' "${BEARER_KUBECONFIG}" >/dev/null 2>>"${BUILD_STDERR_FILE}"; then
    echo "::error::sre persona preflight: the built bearer-only kubeconfig carries no cluster server (sanity check; stderr: '$(cat "${BUILD_STDERR_FILE}")') — cannot probe the tool grants" >&2
    exit 1
  fi
}
build_bearer_kubeconfig

# Probe every consumed tool and report the complete denied set before
# failing (the kind-preflight complete-failure-set precedent): one run
# names every drifted grant, not just the first. can-i prints "no" with
# exit 1, so each probe runs under set +e with stdout as the contract; a
# tool error fails the preflight immediately, never a silent pass.
DENIED_TOOLS=()
for tool in "${REQUIRED_TOOLS[@]}"; do
  set +e
  ANSWER="$(KUBECONFIG="${BEARER_KUBECONFIG}" kubectl auth can-i "use" "tools.kubernaut.ai/${tool}" \
    --token="${ACCESS_TOKEN}" 2>"${CAN_I_STDERR_FILE}")"
  set -e
  case "${ANSWER}" in
    yes)
      echo "✅ ${tool} granted for the sre persona"
      ;;
    no)
      DENIED_TOOLS+=("${tool}")
      ;;
    *)
      # This branch fires FIRST for an unauthenticatable token: whoami is
      # never reached, so the upstream-gap message is not silently killed.
      is_unauthorized_shaped "$(cat "${CAN_I_STDERR_FILE}")" && upstream_gap_error
      echo "::error::sre persona preflight: can-i probe for ${tool} errored (answer: '${ANSWER}', stderr: '$(cat "${CAN_I_STDERR_FILE}")') — a tool failure is a preflight failure, never a silent pass" >&2
      exit 1
      ;;
  esac
done
if [[ "${#DENIED_TOOLS[@]}" -gt 0 ]]; then
  echo "::error::sre persona preflight: the sre persona is denied ${#DENIED_TOOLS[@]} of ${#REQUIRED_TOOLS[@]} consumed tools: ${DENIED_TOOLS[*]} — SAR denied the use of these tools.kubernaut.ai resourceNames; re-verify live RBAC (kubectl get clusterrole kubernaut-system-tool-sre -o jsonpath='{.rules[*].resourceNames}') before re-filing against kubernaut#1869 / kubernaut-operator#278 (#489)" >&2
  exit 1
fi

# 4. Positive attribution: whoami must report the sre persona — bare, or
#    under exactly ONE prefix segment carrying no further ':' or '/'. The
#    kubernaut family's only OIDC wiring sets UsernamePrefix "keycloak:" on
#    claim preferred_username, so real shapes are 'sre-user' or
#    'keycloak:sre-user'; multi-segment shapes (serviceaccount names) are
#    rejected per the deny-persona preflight's owner option-B ruling
#    2026-12-26. Quoted patterns throughout — glob metacharacters in the
#    persona name must match literally.
set +e
WHOAMI_OUT="$(KUBECONFIG="${BEARER_KUBECONFIG}" kubectl auth whoami --token="${ACCESS_TOKEN}" -o json 2>"${WHOAMI_STDERR_FILE}")"
WHOAMI_CODE=$?
set -e
WHOAMI_STDERR="$(cat "${WHOAMI_STDERR_FILE}")"
if [[ "${WHOAMI_CODE}" -ne 0 ]]; then
  is_unauthorized_shaped "${WHOAMI_STDERR}" && upstream_gap_error
  echo "::error::sre persona preflight: whoami attribution probe errored (exit ${WHOAMI_CODE}, stderr: '${WHOAMI_STDERR}') — a tool failure is a preflight failure, never a silent pass" >&2
  exit 1
fi
# Truncate the stderr file before the jq read: kubectl already left its
# (empty-on-success) stderr there, and the no-username branch's message
# must carry only the jq diagnostics, not stale kubectl output.
: > "${WHOAMI_STDERR_FILE}"
WHOAMI_USER="$(jq -er '.status.userInfo.username // empty' <<<"${WHOAMI_OUT}" 2>>"${WHOAMI_STDERR_FILE}")" || {
  echo "::error::sre persona preflight: whoami payload carries no username (payload: '${WHOAMI_OUT}', stderr: '$(cat "${WHOAMI_STDERR_FILE}")') — the grants cannot be attributed, never assumed" >&2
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
  # A prefix segment must be non-empty (':<user>' carries no prefix) and
  # contain no further ':' or '/'.
  [[ -n "$pre" && "$pre" != *:* && "$pre" != */* ]]
}
if is_attributed "${WHOAMI_USER}" "${SRE_USERNAME}"; then
  echo "✅ sre persona holds all ${#REQUIRED_TOOLS[@]} consumed tool grants — attributed as ${WHOAMI_USER} — the journey can run"
else
  echo "::error::sre persona preflight: the tool grants are not positively attributable to the sre persona (whoami username: '${WHOAMI_USER}', expected: '${SRE_USERNAME}' bare or under a single prefix segment with no further ':' or '/') — a grant set from any other identity must not pass the preflight" >&2
  exit 1
fi
