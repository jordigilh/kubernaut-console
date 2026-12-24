#!/usr/bin/env bash
# Execution probe for kind-verify-deny-persona.sh (#339 M-10 preflight).
#
# Exercises the preflight WITHOUT a real cluster by stubbing curl and kubectl
# on PATH in a temp dir. The real jq must be present (no jq stub is allowed:
# the script's JWT decode path must run against real jq semantics).
#
# Stub payloads (canned HTTP bodies, bindings JSON) are passed to the stubs
# via environment variables so the stub files themselves stay free of nested
# quoting. Each case asserts the exit code and the ::error::/success message
# fragment. Cases 1-2 (usage/no-port) never reach the credential transport;
# every other case rides the token-endpoint path, so the stdin-transport
# contract (credential body on STDIN, --data @-, --resolve host:port:127.0.0.1)
# is asserted through the curl stub's stdin log.
#
# Debug knob: PROBE_KEEP_WORK=1 keeps (and prints) the temp workdir.
set -u

SCRIPT_UNDER_TEST="$(cd "$(dirname "$0")" && pwd)/kind-verify-deny-persona.sh"

command -v jq >/dev/null 2>&1 || { echo "PROBE FATAL: real jq not on PATH"; exit 2; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/deny-persona-probe.XXXXXX")"
if [[ "${PROBE_KEEP_WORK:-}" == "1" ]]; then
  echo "probe workdir kept at: $WORK"
else
  trap 'rm -rf "$WORK"' EXIT
fi
BIN="$WORK/bin"
STDIN_LOG="$WORK/credential-stdin.log"
mkdir -p "$BIN"

# ---------------------------------------------------------------------------
# Stub curl: pins the transport contract (--resolve loopback pin, --data @-,
# credential on STDIN) and serves the canned token-endpoint response from
# CURL_BODY / CURL_CODE. CURL_MODE=netfail simulates a network failure.
# No single quotes appear in this stub, so it embeds cleanly below.
# ---------------------------------------------------------------------------
printf '%s' '#!/usr/bin/env bash
set -u
MODE="${CURL_MODE:-serve}"
STDIN_LOG="${CURL_STDIN_LOG:-/dev/null}"
cat > "$STDIN_LOG"
resolve_ok=0
data_at_dash=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --resolve)
      [[ "${2:-}" == *:127.0.0.1 ]] || { echo "stub curl: bad --resolve: ${2:-}" >&2; exit 3; }
      resolve_ok=1; shift 2 ;;
    --data)
      [[ "${2:-}" == "@-" ]] || { echo "stub curl: credential not on stdin: ${2:-}" >&2; exit 3; }
      data_at_dash=1; shift 2 ;;
    -sk|-s|-k) shift ;;
    --max-time|-o|-w) shift 2 ;;
    -*) shift ;;
    *) shift ;;
  esac
done
[[ $resolve_ok -eq 1 && $data_at_dash -eq 1 ]] || {
  echo "stub curl: transport contract violated (resolve=${resolve_ok} data=${data_at_dash})" >&2
  exit 3
}
[[ "$MODE" == "netfail" ]] && exit 7
printf "%s\n%s" "${CURL_BODY}" "${CURL_CODE:-200}"
' > "$BIN/curl"
chmod +x "$BIN/curl"

# ---------------------------------------------------------------------------
# Stub kubectl: serves the binding lookup from KCTL_BINDINGS_JSON
# (KCTL_BINDINGS=fail simulates a kubectl error) and the can-i tri-state.
# No single quotes appear in this stub, so it embeds cleanly below.
# ---------------------------------------------------------------------------
printf '%s' '#!/usr/bin/env bash
set -u
if [[ "$*" == *clusterrolebindings* ]]; then
  [[ "${KCTL_BINDINGS:-ok}" == "fail" ]] && exit 1
  printf "%s" "${KCTL_BINDINGS_JSON}"
  exit 0
fi
if [[ "$*" == *"auth can-i"* ]]; then
  case "${KCTL_CANI:-no}" in
    no)    echo "no"; exit 1 ;;
    yes)   echo "yes"; exit 0 ;;
    err)   echo "connection refused"; exit 2 ;;
    empty) exit 2 ;;
    *) echo "stub kubectl: unknown KCTL_CANI" >&2; exit 3 ;;
  esac
fi
echo "stub kubectl: unexpected invocation: $*" >&2
exit 3
' > "$BIN/kubectl"
chmod +x "$BIN/kubectl"

export PATH="$BIN:$PATH"
export CURL_STDIN_LOG="$STDIN_LOG"

# ---------------------------------------------------------------------------
# Mint real JWTs (base64url, unpadded) with jq.
# ---------------------------------------------------------------------------
b64url() { printf '%s' "$1" | jq -Rj '@base64' | tr '+/' '-_' | tr -d '='; }
make_jwt() {
  printf '%s.%s.%s' \
    "$(b64url '{"alg":"RS256","typ":"JWT"}')" \
    "$(b64url "$1")" \
    "stub-signature"
}
JWT_HEADER="$(b64url '{"alg":"RS256","typ":"JWT"}')"
JWT_OK="$(make_jwt '{"groups":["/console-remediation-reader"],"iss":"https://keycloak:8443/realms/kubernaut-demo"}')"
JWT_NOGROUP="$(make_jwt '{"groups":["/some-other-group"],"iss":"https://keycloak:8443/realms/kubernaut-demo"}')"
JWT_STRING_GROUP="$(make_jwt '{"groups":"/console-remediation-reader","iss":"https://keycloak:8443/realms/kubernaut-demo"}')"
JWT_TAMPERED="${JWT_HEADER}.$(b64url 'this-is-not-json').stub-signature"

token_body() { printf '{"access_token":"%s"}' "$1"; }

BODY_401='{"error":"invalid_grant"}'
BODY_NO_TOKEN='{"token_type":"Bearer"}'
BINDINGS_OK='{"items":[{"metadata":{"name":"demo-console-reader-rbac"},"subjects":[{"kind":"Group","name":"console-remediation-reader"}],"roleRef":{"name":"demo-console-reader"}}]}'
BINDINGS_MISSING='{"items":[{"metadata":{"name":"demo-console-reader-rbac"},"subjects":[{"kind":"ServiceAccount","name":"other"}],"roleRef":{"name":"demo-console-reader"}}]}'

KC_URL="https://keycloak:8443/realms/kubernaut-demo"
ARGS=(--hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "$KC_URL"
      --deny-username "reader-user" --deny-password 'reader-pass-123!')

PASS=0
FAIL=0
FAILED_NAMES=()

# run_case <name> <expected-exit> <output-fragment> [--stdin <credential-fragment>] -- <env assignments...> -- <args...>
run_case() {
  local name="$1" expected="$2" fragment="$3"; shift 3
  local stdin_fragment=""
  if [[ "${1:-}" == "--stdin" ]]; then stdin_fragment="$2"; shift 2; fi
  [[ "${1:-}" == "--" ]] && shift
  local -a envs=()
  while [[ "$1" != "--" ]]; do envs+=("$1"); shift; done
  shift
  rm -f "$STDIN_LOG"
  local out code
  out="$(env "${envs[@]+"${envs[@]}"}" "$SCRIPT_UNDER_TEST" "$@" 2>&1)"
  code=$?
  local ok=1
  [[ "$code" -eq "$expected" ]] || ok=0
  [[ "$out" == *"$fragment"* ]] || ok=0
  if [[ -n "$stdin_fragment" ]]; then
    [[ -f "$STDIN_LOG" && "$(cat "$STDIN_LOG" 2>/dev/null)" == *"$stdin_fragment"* ]] || ok=0
  fi
  if [[ $ok -eq 1 ]]; then
    PASS=$((PASS+1))
    echo "PASS: $name (exit $code)"
  else
    FAIL=$((FAIL+1))
    FAILED_NAMES+=("$name")
    echo "FAIL: $name — expected exit $expected, got $code"
    echo "  expected fragment: $fragment"
    if [[ -n "$stdin_fragment" ]]; then
      echo "  expected stdin fragment: $stdin_fragment"
      echo "  stdin log: $(cat "$STDIN_LOG" 2>/dev/null || echo '<absent>')"
    fi
    echo "  output: ${out//$'\n'/ | }"
  fi
}

echo "=== deny-persona preflight probe: $(basename "$SCRIPT_UNDER_TEST") ==="

# 1. No args → usage, exit 2 (never reaches the credential transport).
run_case "missing-arg usage" 2 "M-10" -- --

# 2. Keycloak URL without a port fails loudly (not as "network").
run_case "no port in keycloak URL" 1 "carries no port" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_BINDINGS_JSON="$BINDINGS_OK" KCTL_CANI=no -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "https://keycloak/realms/kubernaut-demo" \
  --deny-username "reader-user" --deny-password 'reader-pass-123!'

# 3. curl network failure fails the preflight.
run_case "curl network failure" 1 "failed (network)" -- \
  CURL_MODE=netfail KCTL_BINDINGS_JSON="$BINDINGS_OK" KCTL_CANI=no -- "${ARGS[@]}"

# 4. HTTP 401 → the realm-drift message, with the credential still on stdin.
run_case "HTTP 401 realm drift" 1 "realm drift removed the persona" \
  --stdin "grant_type=password&client_id=kubernaut-console&username=reader-user&password=" -- \
  CURL_MODE=serve CURL_BODY="$BODY_401" CURL_CODE=401 KCTL_BINDINGS_JSON="$BINDINGS_OK" KCTL_CANI=no -- "${ARGS[@]}"

# 5. 200 without access_token fails.
run_case "missing access_token" 1 "missing access_token" -- \
  CURL_MODE=serve CURL_BODY="$BODY_NO_TOKEN" CURL_CODE=200 KCTL_BINDINGS_JSON="$BINDINGS_OK" KCTL_CANI=no -- "${ARGS[@]}"

# 6. Tampered JWT payload → decode error, explicitly NOT realm drift.
run_case "JWT decode error" 1 "not realm drift" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_TAMPERED")" CURL_CODE=200 KCTL_BINDINGS_JSON="$BINDINGS_OK" KCTL_CANI=no -- "${ARGS[@]}"

# 7. Token without the reader group → missing-group failure (distinct message).
run_case "missing reader group" 1 "no /console-remediation-reader group" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_NOGROUP")" CURL_CODE=200 KCTL_BINDINGS_JSON="$BINDINGS_OK" KCTL_CANI=no -- "${ARGS[@]}"

# 8. Binding missing the group → operator-binding failure.
run_case "binding missing group" 1 "did not run or drifted" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_BINDINGS_JSON="$BINDINGS_MISSING" KCTL_CANI=no -- "${ARGS[@]}"

# 9. kubectl binding read itself fails → fail-closed.
run_case "kubectl bindings read error" 1 "cannot read clusterrolebindings" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_BINDINGS=fail KCTL_CANI=no -- "${ARGS[@]}"

# 10. can-i answers yes → the persona must be reader-ONLY; preflight fails.
run_case "can-i yes (writer leak)" 1 "reader-ONLY" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_BINDINGS_JSON="$BINDINGS_OK" KCTL_CANI=yes -- "${ARGS[@]}"

# 11. can-i answers no with exit 1 → the happy refusal; preflight PASSES.
run_case "can-i no (refusal)" 0 "reader-only (create refused)" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_BINDINGS_JSON="$BINDINGS_OK" KCTL_CANI=no -- "${ARGS[@]}"

# 12. can-i tool error (garbage stdout, exit 2) → fail-closed.
run_case "can-i tool error (garbage)" 1 "errored" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_BINDINGS_JSON="$BINDINGS_OK" KCTL_CANI=err -- "${ARGS[@]}"

# 13. can-i tool error (empty stdout, exit 2) → fail-closed.
run_case "can-i tool error (empty)" 1 "errored" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_BINDINGS_JSON="$BINDINGS_OK" KCTL_CANI=empty -- "${ARGS[@]}"

# 14. Happy path end-to-end: full success chain + stdin transport contract.
run_case "happy path end-to-end" 0 "M-10 will run" \
  --stdin "grant_type=password&client_id=kubernaut-console&username=reader-user&password=reader-pass-123" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_BINDINGS_JSON="$BINDINGS_OK" KCTL_CANI=no -- "${ARGS[@]}"

# 15. Userinfo (@) in the keycloak URL → rejected as a bad URL shape, not a
# network failure (a userinfo-bearing URL would bypass the host assert).
run_case "userinfo in keycloak URL" 1 "bad URL shape" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_BINDINGS_JSON="$BINDINGS_OK" KCTL_CANI=no -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "https://user:secret@keycloak:8443/realms/kubernaut-demo" \
  --deny-username "reader-user" --deny-password 'reader-pass-123!'

# 16. Bindings JSON without an .items array (tool emitted garbage, exit 0) →
# parse failure, explicitly NOT binding drift.
run_case "bindings JSON not parseable" 1 "cannot parse clusterrolebindings" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_BINDINGS_JSON='{"not":"items"}' KCTL_CANI=no -- "${ARGS[@]}"

# 17. String-typed groups claim (not an array) fails the group check —
# a scalar claim must never satisfy the array contract.
run_case "string-typed groups claim" 1 "no /console-remediation-reader group" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_STRING_GROUP")" CURL_CODE=200 KCTL_BINDINGS_JSON="$BINDINGS_OK" KCTL_CANI=no -- "${ARGS[@]}"

echo "=== summary: $PASS passed, $FAIL failed ==="
if [[ $FAIL -gt 0 ]]; then
  printf 'failing cases: %s\n' "${FAILED_NAMES[*]}"
  exit 1
fi
exit 0
