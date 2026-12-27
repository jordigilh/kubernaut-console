#!/usr/bin/env bash
# #339 M-10 deny-persona preflight (owner disposition 2026-12-22).
#
# The lane's Keycloak realm (staged by setup-demo-infra from upstream
# test/infrastructure/keycloak-realm-demo.json) provisions reader-user with
# the console-remediation-reader group ONLY. The AC-6 refusal is enforced
# server-side by SAR, deny-by-default (the persona holds no cancellation
# capability, so the refusal needs no binding to ride on). This preflight
# fails the run BEFORE the journey if realm drift removes the persona or
# its group — the deny-by-default surface: persona auth, the reader group
# claim, and the can-i writer refusal — so the M-10 cell runs rather than
# degrading mid-suite. Grant-surface drift detection is out of scope
# until kubernaut#2934 binds reader console access in the demo lane.
#
# Verifications (a tool error fails the preflight rather than passing):
#   1. The deny persona can obtain a token from the SAME realm (credential
#      + user existence). The grant rides the realm's direct-grant client
#      kubernaut-apifrontend (the console client has directAccessGrants
#      disabled by design — #459: a password grant as kubernaut-console is
#      a 401 on every run; the fixture's apifrontend-audience scope keeps
#      kubernaut-console in the token's aud).
#   2. The token's groups claim carries console-remediation-reader.
#   3. The persona's token cannot create remediation requests (writer
#      posture refused), probed on a BEARER-ONLY kubeconfig so the hub
#      kubeconfig's client cert cannot shadow --token, and the "no" is
#      positively attributed to the persona via `kubectl auth whoami`
#      (can-i stdout `no` = refused pending attribution, `yes` = writer
#      leak; anything else = error; Unauthorized from either probe = the
#      demo lane's missing OIDC authenticator, fail-closed).
#
# The former binding check (the demo-console-reader ClusterRoleBinding
# lookup) was removed per owner ruling 2026-12-24 (superseding ruling D of
# the same date): the persona's refusal is deny-by-default SAR — it holds
# no cancellation capability, so the refusal rides on no binding; the
# console UI login itself is proven on this lane by the #214 deny cell
# (e2e/live/audit-lifecycle.spec.ts:669-770). An upstream kubernaut
# test/infrastructure follow-up will bind reader console access in the
# demo lane.
#
# Usage:
#   LIVE_E2E_DENY_USERNAME=<user> LIVE_E2E_DENY_PASSWORD=<pass> \
#     LIVE_E2E_DENY_CLIENT_SECRET=<secret> \
#     kind-verify-deny-persona.sh --hub-kubeconfig <kc> --keycloak-url <url>
#   (the persona pair is exported at the job level; the direct-grant
#   secret is scoped to the preflight step — owner disposition
#   2026-12-23 for the env-borne pattern, CodeRabbit review for the split)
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
# Credentials are env-borne (owner disposition 2026-12-23): missing or empty
# is a usage failure, same as a missing flag value.
DENY_USERNAME="${LIVE_E2E_DENY_USERNAME:-}"  # pre-commit:allow-sensitive — env var name only, no secret value
DENY_PASSWORD="${LIVE_E2E_DENY_PASSWORD:-}"  # pre-commit:allow-sensitive — env var name only, no secret value
# The direct-grant client's secret is env-borne like the persona
# credentials (#459; same #437 stdin discipline, fail-closed when unset).
DENY_CLIENT_SECRET="${LIVE_E2E_DENY_CLIENT_SECRET:-}"  # pre-commit:allow-sensitive — env var name only, no secret value
[[ -n "${DENY_USERNAME}" && -n "${DENY_PASSWORD}" && -n "${DENY_CLIENT_SECRET}" ]] || usage

# 1. The persona authenticates against the same realm (token endpoint).
#    The realm URL arrives as https://keycloak:8443/realms/kubernaut-demo.
REALM_URL="${KEYCLOAK_URL%/}"
[[ "${REALM_URL}" == https://* ]] || { echo "::error::deny persona preflight: keycloak URL is not https:// — bad URL shape: ${REALM_URL}" >&2; exit 1; }
# Pin the hostname to the loopback node mapping the way kind-preflight.sh
# does, DERIVED from the manifest URL so a different host/port mismatches
# loudly at the assert below instead of silently failing as "network".
KC_HOSTPORT="$(awk -F/ '{print $3}' <<<"${REALM_URL}")"
[[ "${KC_HOSTPORT}" == *:* ]] || { echo "::error::deny persona preflight: keycloak URL carries no port: ${REALM_URL}" >&2; exit 1; }
[[ "${KC_HOSTPORT}" != *"@"* ]] || { echo "::error::deny persona preflight: keycloak URL carries userinfo (@) — bad URL shape: ${REALM_URL}" >&2; exit 1; }
[[ -n "${KC_HOSTPORT%%:*}" ]] || { echo "::error::deny persona preflight: keycloak URL carries no host — bad URL shape: ${REALM_URL}" >&2; exit 1; }
KC_HOST="${KC_HOSTPORT%%:*}"; KC_PORT="${KC_HOSTPORT##*:}"
# The *:* shape check above passes an EMPTY port (https://keycloak:/...)
# and a non-numeric one: both would flow into --resolve as a broken pin
# ("keycloak::127.0.0.1") instead of failing loudly. Pin the port
# numerically so a bad URL shape dies at the assert, not as "network".
[[ "${KC_PORT}" =~ ^[0-9]+$ ]] || { echo "::error::deny persona preflight: keycloak URL carries a non-numeric or empty port: ${REALM_URL}" >&2; exit 1; }
# The persona credentials AND the direct-grant client's secret ride stdin
# through BOTH the jq URL-encoding and the curl request (#437 CodeRabbit
# round: `jq --arg` put them on jq's argv, visible in the process list).
# `printf '%s'` feeds jq an unterminated final line; `jq -R` still encodes
# it (probed: no %0A, no truncation), and command substitution strips jq's
# trailing newline. The final body then rides curl's stdin (--data @-),
# never curl's argv, so no credential appears on ANY process's argv. The
# grant rides the realm's direct-grant client kubernaut-apifrontend
# (#459): the console client has directAccessGrants disabled by design,
# so a password grant as kubernaut-console is a 401 on every run; the
# fixture's apifrontend-audience scope (default on the apifrontend client)
# keeps kubernaut-console in the token's aud. The short-lived
# ACCESS_TOKEN does ride kubectl's argv (--token) on the single-tenant
# ephemeral runner — that is the only credential on any argv (the script's
# contract: the persona's credentials are not recorded or exposed).
TOKEN_JSON="$(curl -ksS --max-time 20 -o - -w '\n%{http_code}' \
  --resolve "${KC_HOST}:${KC_PORT}:127.0.0.1" \
  --data @- \
  "${REALM_URL}/protocol/openid-connect/token" \
  <<<"grant_type=password&client_id=kubernaut-apifrontend&client_secret=$(printf '%s' "${DENY_CLIENT_SECRET}" | jq -Rsr '@uri')&username=$(printf '%s' "${DENY_USERNAME}" | jq -Rsr '@uri')&password=$(printf '%s' "${DENY_PASSWORD}" | jq -Rsr '@uri')")" || {
  echo "::error::deny persona preflight: token request to ${REALM_URL} failed (network)" >&2
  exit 1
}
TOKEN_BODY="$(echo "${TOKEN_JSON}" | sed '$d')"
TOKEN_CODE="$(echo "${TOKEN_JSON}" | tail -1)"
if [[ "${TOKEN_CODE}" != "200" ]]; then
  echo "::error::deny persona preflight: the deny persona could not authenticate (HTTP ${TOKEN_CODE}) — realm drift removed the persona or changed its credentials" >&2
  exit 1
fi
ACCESS_TOKEN="$(jq -er '.access_token' <<<"${TOKEN_BODY}")" || {
  echo "::error::deny persona preflight: token response missing access_token" >&2
  exit 1
}
echo "✅ deny persona authenticated against the lane's realm"

# 2. The token's groups claim carries console-remediation-reader (the
#    persona's identity is its group, not any direct grant).
# JWT payload segments are unpadded base64url; jq's @base64d needs padded
# standard base64 (the #339 wiring review caught this: every run would have
# failed with a misleading realm-drift message). Convert, decode ONCE into
# a variable, and report a decode error separately from a missing group.
JWT_PAYLOAD_B64="$(cut -d. -f2 <<<"${ACCESS_TOKEN}")"
JWT_PAYLOAD_B64="$(tr '_-' '/+' <<<"${JWT_PAYLOAD_B64}")"
PAD=$(( (4 - ${#JWT_PAYLOAD_B64} % 4) % 4 ))
JWT_PAYLOAD_B64="${JWT_PAYLOAD_B64}$(printf '%*s' "${PAD}" '' | tr ' ' '=')"
JWT_PAYLOAD="$(jq -R '@base64d | fromjson | if type == "object" then . else error("payload is not an object") end' <<<"${JWT_PAYLOAD_B64}" 2>/dev/null)" || {
  echo "::error::deny persona preflight: cannot decode the token's JWT payload (base64url or JSON decode error) — a tool failure, not realm drift" >&2
  exit 1
}
GROUPS_CLAIM="$(jq '.groups // []' <<<"${JWT_PAYLOAD}")"
# #465: full.path:false emits the bare name; index() matches whole elements.
if ! jq -e --arg g "console-remediation-reader" 'type == "array" and (index($g) != null)' <<<"${GROUPS_CLAIM}" >/dev/null; then
  echo "::error::deny persona preflight: the deny persona's token carries no console-remediation-reader group (groups: ${GROUPS_CLAIM}) — realm drift changed the persona's group membership" >&2
  exit 1
fi
echo "✅ token carries console-remediation-reader"

# 3. Writer posture refused, fail-closed everywhere (owner option-B ruling
#    2026-12-26 on #459: no skip-with-receipt). can-i's stdout is the
#    contract: exit 1 IS the refusal ("no"), so the substitution runs under
#    set +e and its stdout is not clobbered — an empty/unexpected stdout
#    falls to the error branch, which reports kubectl's captured stderr.
#    The probes ride a BEARER-ONLY kubeconfig: a cert-bearing kubeconfig
#    shadows --token and authenticates as its client cert (kubernetes-admin,
#    X509 credential-id — #459 probe receipt), so the admin credentials are
#    stripped from the view output before the token ever reaches kubectl.
#    can-i fires FIRST; a "no" is then positively attributed via
#    `kubectl auth whoami -o json` (bare username or under a single
#    prefix segment — the family's OIDC wiring emits keycloak:<user>).
#    An Unauthorized-shaped failure from EITHER probe is the demo lane's
#    missing OIDC authenticator (upstream kubernaut demo-lane OIDC +
#    audience wiring) — fail-closed, never a silent pass.
BEARER_KUBECONFIG="$(mktemp "${TMPDIR:-/tmp}/deny-persona-bearer-kubeconfig.XXXXXX")"
BUILD_STDERR_FILE="$(mktemp "${TMPDIR:-/tmp}/deny-persona-build-stderr.XXXXXX")"
CAN_I_STDERR_FILE="$(mktemp "${TMPDIR:-/tmp}/deny-persona-cani-stderr.XXXXXX")"
WHOAMI_STDERR_FILE="$(mktemp "${TMPDIR:-/tmp}/deny-persona-whoami-stderr.XXXXXX")"
trap 'rm -f "${BEARER_KUBECONFIG}" "${BUILD_STDERR_FILE}" "${CAN_I_STDERR_FILE}" "${WHOAMI_STDERR_FILE}"' EXIT

# The option-B message for ANY Unauthorized-shaped failure (whoami or
# can-i): the hub cannot authenticate the persona's token — the demo
# lane's kind apiserver has no OIDC authenticator yet.
upstream_gap_error() {
  echo "::error::deny persona preflight: the hub cannot authenticate the deny persona's token (Unauthorized) — most likely the demo lane's kind apiserver carries no OIDC authenticator yet (upstream kubernaut demo-lane OIDC + audience wiring); any authentication rejection fails closed here (#459 option B: no skip-with-receipt)" >&2
  exit 1
}

# kubectl wraps authentication failures as "(Unauthorized)" (v1.36.1:
# 'error: You must be logged in to the server (Unauthorized)' /
# 'Error from server (Unauthorized): ...' — #459 probe receipts). The
# parenthesized shape is the discriminator: an unrelated error merely
# CONTAINING the word must not claim the OIDC upstream-gap cause.
is_unauthorized_shaped() { grep -q '(Unauthorized)' <<<"$1"; }

# Build the bearer-only kubeconfig from the hub kubeconfig: keep
# server + CA, drop every user credential. ."current-context" is quoted —
# jq lexes the unquoted form as subtraction. BOTH pipeline stages write
# their stderr to the capture file so the error message reports whichever
# stage failed.
build_bearer_kubeconfig() {
  set +e
  KUBECONFIG="${HUB_KUBECONFIG}" kubectl config view --minify --flatten -o json 2>"${BUILD_STDERR_FILE}" \
    | jq '.contexts[0].context.user = "deny-persona" | .users = [{"name": "deny-persona", "user": {}}] | ."current-context" = .contexts[0].name' \
      2>>"${BUILD_STDERR_FILE}" >"${BEARER_KUBECONFIG}"
  local view_status="${PIPESTATUS[0]}" jq_status="${PIPESTATUS[1]}"
  set -e
  local build_stderr; build_stderr="$(cat "${BUILD_STDERR_FILE}")"
  if [[ "${view_status}" -ne 0 || "${jq_status}" -ne 0 ]]; then
    echo "::error::deny persona preflight: cannot build the bearer-only kubeconfig from the hub kubeconfig (kubectl config view / jq pipeline error, stderr: '${build_stderr}') — a tool failure is a preflight failure, never a silent pass" >&2
    exit 1
  fi
  # Sanity check the BUILT kubeconfig: a view that served no cluster
  # leaves nothing to probe. Its own message, distinct from the pipeline
  # error above; the file is truncated first so a non-fatal pipeline
  # warning cannot leak into the sanity message; the sanity jq's own
  # diagnostics are captured too (an unparseable build reports jq's
  # parse error, not a bare label).
  : > "${BUILD_STDERR_FILE}"
  if ! jq -er '.clusters[0].cluster.server // empty' "${BEARER_KUBECONFIG}" >/dev/null 2>>"${BUILD_STDERR_FILE}"; then
    echo "::error::deny persona preflight: the built bearer-only kubeconfig carries no cluster server (sanity check; stderr: '$(cat "${BUILD_STDERR_FILE}")') — cannot probe the writer posture" >&2
    exit 1
  fi
}
build_bearer_kubeconfig

set +e
WRITE_ANSWER="$(KUBECONFIG="${BEARER_KUBECONFIG}" kubectl auth can-i create remediationrequests.kubernaut.ai \
  --token="${ACCESS_TOKEN}" 2>"${CAN_I_STDERR_FILE}")"
set -e
WRITE_STDERR="$(cat "${CAN_I_STDERR_FILE}")"
case "${WRITE_ANSWER}" in
  yes)
    echo "::error::deny persona preflight: the deny persona can create remediation requests — the persona must be reader-ONLY" >&2
    exit 1
    ;;
  no)
    # The refusal still needs positive attribution (below) — a "no" from
    # any other identity (e.g. the kubeconfig's client cert) is not this
    # persona's refusal.
    ;;
  *)
    # This branch fires FIRST for an unauthenticatable token: whoami is
    # never reached, so the option-B message is not silently killed.
    is_unauthorized_shaped "${WRITE_STDERR}" && upstream_gap_error
    echo "::error::deny persona preflight: can-i writer probe errored (answer: '${WRITE_ANSWER}', stderr: '${WRITE_STDERR}') — a tool failure is a preflight failure, never a silent pass" >&2
    exit 1
    ;;
esac

# Positive attribution: whoami must report the deny persona (bare, or
# under a single oidc:/keycloak prefix). Quoted case patterns — unquoted
# glob patterns break on metacharacters in the persona name.
set +e
WHOAMI_OUT="$(KUBECONFIG="${BEARER_KUBECONFIG}" kubectl auth whoami --token="${ACCESS_TOKEN}" -o json 2>"${WHOAMI_STDERR_FILE}")"
WHOAMI_CODE=$?
set -e
WHOAMI_STDERR="$(cat "${WHOAMI_STDERR_FILE}")"
if [[ "${WHOAMI_CODE}" -ne 0 ]]; then
  is_unauthorized_shaped "${WHOAMI_STDERR}" && upstream_gap_error
  echo "::error::deny persona preflight: whoami attribution probe errored (exit ${WHOAMI_CODE}, stderr: '${WHOAMI_STDERR}') — a tool failure is a preflight failure, never a silent pass" >&2
  exit 1
fi
# Truncate the stderr file before the jq read: kubectl already left its
# (empty-on-success) stderr there, and the no-username branch's message
# must carry only the jq diagnostics, not stale kubectl output.
: > "${WHOAMI_STDERR_FILE}"
WHOAMI_USER="$(jq -er '.status.userInfo.username // empty' <<<"${WHOAMI_OUT}" 2>>"${WHOAMI_STDERR_FILE}")" || {
  echo "::error::deny persona preflight: whoami payload carries no username (payload: '${WHOAMI_OUT}', stderr: '$(cat "${WHOAMI_STDERR_FILE}")') — the refusal cannot be attributed, never assumed" >&2
  exit 1
}
# Positive attribution: whoami must report the deny persona — bare, or
# under exactly ONE prefix segment carrying no further ':' or '/'. The
# kubernaut family's only OIDC wiring sets UsernamePrefix "keycloak:" on
# claim preferred_username (upstream test/infrastructure/fleet_e2e.go:1202
# and :1531), so real shapes are 'reader-user' or 'keycloak:reader-user';
# multi-segment shapes (serviceaccount names) are rejected per the owner
# option-B ruling 2026-12-26 — lens 6: the widening has no convention
# support. Quoted patterns throughout — glob metacharacters in the persona
# name must match literally.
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
if is_attributed "${WHOAMI_USER}" "${DENY_USERNAME}"; then
  echo "✅ deny persona is reader-only (create refused) — attributed as ${WHOAMI_USER} — M-10 will run"
else
  echo "::error::deny persona preflight: the can-i refusal is not positively attributable to the deny persona (whoami username: '${WHOAMI_USER}', expected: '${DENY_USERNAME}' bare or under a single prefix segment with no further ':' or '/') — a refusal from any other identity must not pass the preflight" >&2
  exit 1
fi
