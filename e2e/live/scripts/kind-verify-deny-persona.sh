#!/usr/bin/env bash
# #339 M-10 deny-persona preflight (owner disposition 2026-12-22).
#
# The lane's Keycloak realm (staged by setup-demo-infra from upstream
# test/infrastructure/keycloak-realm-demo.json) provisions reader-user with
# the /console-remediation-reader group ONLY. The AC-6 refusal is enforced
# server-side by SAR against the operator-rendered reader binding
# (demo-console-reader family). This preflight fails the run BEFORE the
# journey if realm drift removes the persona, its group, or the binding,
# so the M-10 cell runs rather than degrading mid-suite.
#
# Verifications (a tool error fails the preflight rather than passing):
#   1. The deny persona can obtain a token from the SAME realm (credential
#      + user existence).
#   2. The token's groups claim carries /console-remediation-reader.
#   3. The operator-rendered reader ClusterRoleBinding exists with that
#      group among its subjects (the SAR surface the refusal rides on).
#   4. The persona's token cannot create remediation requests (writer
#      posture refused; can-i stdout `no` = refused, `yes` = writer leak;
#      anything else = error).
#
# Usage:
#   LIVE_E2E_DENY_USERNAME=<user> LIVE_E2E_DENY_PASSWORD=<pass> \
#     kind-verify-deny-persona.sh --hub-kubeconfig <kc> --keycloak-url <url>
#   (the credentials are env-borne, never argv — owner disposition
#   2026-12-23; the workflow exports them at the job level)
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
[[ -n "${DENY_USERNAME}" && -n "${DENY_PASSWORD}" ]] || usage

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
# The persona credentials ride stdin through BOTH the jq URL-encoding and
# the curl request (#437 CodeRabbit round: `jq --arg` put them on jq's
# argv, visible in the process list). `printf '%s'` feeds jq an
# unterminated final line; `jq -R` still encodes it (probed: no %0A, no
# truncation), and command substitution strips jq's trailing newline. The
# final body then rides curl's stdin (--data @-), never curl's argv,
# so no credential appears on ANY process's argv. The short-lived
# ACCESS_TOKEN does ride kubectl's argv (--token) on the single-tenant
# ephemeral runner — that is the only credential on any argv (the script's
# contract: the persona's credentials are not recorded or exposed).
TOKEN_JSON="$(curl -ksS --max-time 20 -o - -w '\n%{http_code}' \
  --resolve "${KC_HOST}:${KC_PORT}:127.0.0.1" \
  --data @- \
  "${REALM_URL}/protocol/openid-connect/token" \
  <<<"grant_type=password&client_id=kubernaut-console&username=$(printf '%s' "${DENY_USERNAME}" | jq -Rr '@uri')&password=$(printf '%s' "${DENY_PASSWORD}" | jq -Rr '@uri')")" || {
  echo "::error::deny persona preflight: token request to ${REALM_URL} failed (network)" >&2
  exit 1
}
TOKEN_BODY="$(echo "${TOKEN_JSON}" | sed '$d')"
TOKEN_CODE="$(echo "${TOKEN_JSON}" | tail -1)"
if [[ "${TOKEN_CODE}" != "200" ]]; then
  echo "::error::deny persona preflight: ${DENY_USERNAME} could not authenticate (HTTP ${TOKEN_CODE}) — realm drift removed the persona or changed its credentials" >&2
  exit 1
fi
ACCESS_TOKEN="$(jq -er '.access_token' <<<"${TOKEN_BODY}")" || {
  echo "::error::deny persona preflight: token response missing access_token" >&2
  exit 1
}
echo "✅ deny persona ${DENY_USERNAME} authenticated against the lane's realm"

# 2. The token's groups claim carries /console-remediation-reader (the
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
  echo "::error::deny persona preflight: cannot decode the token's JWT payload (base64url decode error) — a tool failure, not realm drift" >&2
  exit 1
}
GROUPS_CLAIM="$(jq '.groups // []' <<<"${JWT_PAYLOAD}")"
if ! jq -e --arg g "/console-remediation-reader" 'type == "array" and (index($g) != null)' <<<"${GROUPS_CLAIM}" >/dev/null; then
  echo "::error::deny persona preflight: ${DENY_USERNAME}'s token carries no /console-remediation-reader group (groups: ${GROUPS_CLAIM}) — realm drift changed the persona's group membership" >&2
  exit 1
fi
echo "✅ token carries /console-remediation-reader"

# 3. The operator-rendered reader binding exists with the reader group in
#    its subjects — the SAR surface the AC-6 refusal rides on.
BINDINGS_JSON="$(KUBECONFIG="${HUB_KUBECONFIG}" kubectl get clusterrolebindings -o json 2>/dev/null)" || {
  echo "::error::deny persona preflight: cannot read clusterrolebindings (kubectl error)" >&2
  exit 1
}
if ! jq -e 'type == "object" and (.items | type == "array")' <<<"${BINDINGS_JSON}" >/dev/null 2>&1; then
  echo "::error::deny persona preflight: cannot parse clusterrolebindings — a tool failure, not binding drift" >&2
  exit 1
fi
if ! jq -e --arg g "console-remediation-reader" \
  '[.items[] | select((.metadata.name // "") | startswith("demo-console-reader")) | .subjects[]? | select(.kind == "Group" and .name == $g)] | length > 0' \
  <<<"${BINDINGS_JSON}" >/dev/null; then
  echo "::error::deny persona preflight: no demo-console-reader binding carries the console-remediation-reader group — the operator binding step did not run or drifted" >&2
  exit 1
fi
echo "✅ demo-console-reader binding carries the reader group"

# 4. Writer posture refused: can-i exits 0 for yes, 1 for no; anything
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
    echo "::error::deny persona preflight: ${DENY_USERNAME} can create remediation requests — the persona must be reader-ONLY" >&2
    exit 1
    ;;
  no)
    echo "✅ deny persona ${DENY_USERNAME} is reader-only (create refused) — M-10 will run"
    ;;
  *)
    echo "::error::deny persona preflight: can-i writer probe errored (answer: '${WRITE_ANSWER}', stderr: '${WRITE_STDERR}') — a tool failure is a preflight failure, never a silent pass" >&2
    exit 1
    ;;
esac
