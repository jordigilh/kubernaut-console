#!/usr/bin/env bash
# #339 M-10 deny-persona preflight (owner disposition 2026-12-22).
#
# The lane's Keycloak realm (staged by setup-demo-infra from upstream
# test/infrastructure/keycloak-realm-demo.json) provisions reader-user with
# the /console-remediation-reader group ONLY. The AC-6 refusal is enforced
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
#   2. The token's groups claim carries console-remediation-reader (the
#      group's leaf name — the realm path is /console-remediation-reader,
#      but the fixture's mapper emits full.path:false).
#   3. The persona's token cannot create remediation requests (writer
#      posture refused; can-i stdout `no` = refused, `yes` = writer leak;
#      anything else = error).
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

# 2. The token's groups claim carries the reader group (the persona's
#    identity is its group, not any direct grant). The claim carries the
#    group's LEAF NAME (console-remediation-reader), not its realm path
#    (/console-remediation-reader) — the fixture's groups-mapper is
#    full.path:false (probe run 51958170802: the path-shaped assert failed
#    on a token carrying the name form).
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
if ! jq -e --arg g "console-remediation-reader" 'type == "array" and (index($g) != null)' <<<"${GROUPS_CLAIM}" >/dev/null; then
  echo "::error::deny persona preflight: the deny persona's token carries no console-remediation-reader group (groups: ${GROUPS_CLAIM}) — realm drift changed the persona's group membership" >&2
  exit 1
fi
echo "✅ token carries console-remediation-reader"

# 3. Writer posture refused: can-i exits 0 for yes, 1 for no; anything
#    else is an error and fails the preflight. can-i's stdout text is the
# contract: exit 1 IS the refusal ("no"), so the substitution runs under
# set +e and its stdout is not clobbered — an empty/unexpected stdout
# falls to the error branch, which reports kubectl's captured stderr.
CAN_I_STDERR_FILE="$(mktemp "${TMPDIR:-/tmp}/deny-persona-cani-stderr.XXXXXX")"
set +e
WRITE_ANSWER="$(KUBECONFIG="${HUB_KUBECONFIG}" kubectl auth can-i create remediationrequests.kubernaut.ai \
  --token="${ACCESS_TOKEN}" 2>"${CAN_I_STDERR_FILE}")"
set -e
WRITE_STDERR="$(cat "${CAN_I_STDERR_FILE}")"
rm -f "${CAN_I_STDERR_FILE}"
case "${WRITE_ANSWER}" in
  yes)
    echo "::error::deny persona preflight: the deny persona can create remediation requests — the persona must be reader-ONLY" >&2
    exit 1
    ;;
  no)
    echo "✅ deny persona is reader-only (create refused) — M-10 will run"
    ;;
  *)
    echo "::error::deny persona preflight: can-i writer probe errored (answer: '${WRITE_ANSWER}', stderr: '${WRITE_STDERR}') — a tool failure is a preflight failure, never a silent pass" >&2
    exit 1
    ;;
esac
