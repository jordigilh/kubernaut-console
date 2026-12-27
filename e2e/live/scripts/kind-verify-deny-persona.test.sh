#!/usr/bin/env bash
# Execution probe for kind-verify-deny-persona.sh (#339 M-10 preflight).
#
# Exercises the preflight WITHOUT a real cluster by stubbing curl and kubectl
# on PATH in a temp dir. The real jq must be present (no jq stub is allowed:
# the script's JWT decode path must run against real jq semantics).
#
# Stub payloads (canned HTTP bodies) are passed to the stubs via
# environment variables so the stub files themselves stay free of nested
# quoting. Each case asserts the exit code and the ::error::/success message
# fragment. Cases 1, 1b-1d, and 2 (usage/credential-env/no-port) never reach
# the credential transport; every other case rides the token-endpoint path,
# with credentials supplied via LIVE_E2E_DENY_USERNAME / LIVE_E2E_DENY_PASSWORD
# and the direct-grant client's secret via LIVE_E2E_DENY_CLIENT_SECRET
# (env-borne per owner disposition 2026-12-23), so the stdin-transport
# contract (credential body on STDIN, --data @-, --resolve host:port:127.0.0.1)
# is asserted through the curl stub's stdin log.
#
# The former binding-fixture cases (BINDINGS_OK / BINDINGS_MISSING /
# BINDINGS_NAMELESS / BINDINGS_NAMELESS_MISSING and the check-3 cases they
# pinned) were removed per owner ruling 2026-12-24 (superseding ruling D
# of the same date): the preflight's binding check is gone — the persona's
# refusal is deny-by-default SAR and rides on no binding; the console UI
# login itself is proven on this lane by the #214 deny cell.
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
# shellcheck disable=SC2016  # the stub body is single-quoted on purpose: it is a literal script
printf '%s' '#!/usr/bin/env bash
set -u
MODE="${CURL_MODE:-serve}"
STDIN_LOG="${CURL_STDIN_LOG:-/dev/null}"
cat > "$STDIN_LOG"
resolve_ok=0
data_at_dash=0
o_dash=0
w_code=0
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --resolve)
      [[ "${2:-}" == *:127.0.0.1 ]] || { echo "stub curl: bad --resolve: ${2:-}" >&2; exit 3; }
      resolve_ok=1; shift 2 ;;
    --data)
      [[ "${2:-}" == "@-" ]] || { echo "stub curl: credential not on stdin: ${2:-}" >&2; exit 3; }
      data_at_dash=1; shift 2 ;;
    --data-binary)
      echo "stub curl: --data-binary rejected (--data-binary is byte-preserving; the pin locks the --data @- convention, which strips the trailing newline of the here-string)" >&2
      exit 3 ;;
    -o)
      [[ "${2:-}" == "-" ]] || { echo "stub curl: -o must be -: ${2:-}" >&2; exit 3; }
      o_dash=1; shift 2 ;;
    -w)
      [[ -n "${CURL_EXPECT_W:-}" && "${2:-}" == "${CURL_EXPECT_W}" ]] || { echo "stub curl: -w contract violated: ${2:-}" >&2; exit 3; }
      w_code=1; shift 2 ;;
    -sk|-ksS|-s|-k|-S) shift ;;
    --max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
[[ $resolve_ok -eq 1 && $data_at_dash -eq 1 && $o_dash -eq 1 && $w_code -eq 1 ]] || {
  echo "stub curl: transport contract violated (resolve=${resolve_ok} data=${data_at_dash} o=${o_dash} w=${w_code})" >&2
  exit 3
}
[[ "$url" == */protocol/openid-connect/token ]] || {
  echo "stub curl: token endpoint URL wrong: $url" >&2
  exit 3
}
[[ "$MODE" == "netfail" ]] && exit 7
printf "%s\n%s" "${CURL_BODY}" "${CURL_CODE:-200}"
' > "$BIN/curl"
chmod +x "$BIN/curl"

# ---------------------------------------------------------------------------
# Stub kubectl: serves the can-i tri-state. No single quotes appear in this
# stub, so it embeds cleanly below.
# ---------------------------------------------------------------------------
# shellcheck disable=SC2016  # the stub body is single-quoted on purpose: it is a literal script
printf '%s' '#!/usr/bin/env bash
set -u
if [[ -n "${KCTL_EXPECT_KUBECONFIG:-}" && "${KUBECONFIG:-}" != "${KCTL_EXPECT_KUBECONFIG}" ]]; then
  echo "stub kubectl: KUBECONFIG not wired to ${KCTL_EXPECT_KUBECONFIG}: ${KUBECONFIG:-<unset>}" >&2
  exit 3
fi
if [[ "$*" == *"auth can-i"* ]]; then
  # #437 CodeRabbit round: pin the exact verb/resource the writer probe
  # must use — a drifted can-i invocation fails loudly here instead of
  # being served by the tri-state below.
  [[ "$*" == *"auth can-i create remediationrequests.kubernaut.ai"* ]] || {
    echo "stub kubectl: unexpected can-i verb/resource: $*" >&2
    exit 3
  }
  token_ok=0
  token_val=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --token)
        # Guard the positional before reading it: if --token is the FINAL
        # argument there is no $2, and shift 2 would fail under set -u
        # leaving the loop stuck on the same token.
        if [[ $# -ge 2 ]]; then
          [[ -n "$2" ]] && { token_ok=1; token_val="$2"; }
          shift 2
        else
          shift
        fi ;;
      --token=*)
        [[ -n "${1#--token=}" ]] && { token_ok=1; token_val="${1#--token=}"; }
        shift ;;
      *) shift ;;
    esac
  done
  [[ $token_ok -eq 1 ]] || {
    echo "stub kubectl: can-i invoked without a non-empty --token" >&2
    exit 3
  }
  if [[ -n "${KCTL_EXPECT_TOKEN:-}" ]]; then
    [[ "$token_val" == "$KCTL_EXPECT_TOKEN" ]] || {
      echo "stub kubectl: --token mismatch (served JWT not forwarded)" >&2
      exit 3
    }
  fi
  case "${KCTL_CANI:-no}" in
    no)    echo "no"; exit 1 ;;
    yes)   echo "yes"; exit 0 ;;
    err)   echo "connection refused" >&2; exit 2 ;;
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
# The exact -w value the script must pass (literal backslash-n + http_code
# placeholder); the curl stub compares its -w argument against this.
export CURL_EXPECT_W='\n%{http_code}'
# The kubectl call must arrive with KUBECONFIG pointing at the hub
# kubeconfig the harness passes as --hub-kubeconfig.
export KCTL_EXPECT_KUBECONFIG="$WORK/kubeconfig"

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
JWT_OK="$(make_jwt '{"groups":["console-remediation-reader"],"iss":"https://keycloak:8443/realms/kubernaut-demo"}')"
# #465: bare-name matching — the near-miss is a bare different group; the
# legacy slashed spelling is a distinct explicit-reject shape (a partial
# revert of #465 keeping either spelling must fail this cell).
JWT_NOGROUP="$(make_jwt '{"groups":["some-other-group"],"iss":"https://keycloak:8443/realms/kubernaut-demo"}')"
JWT_LEGACY_SLASHED="$(make_jwt '{"groups":["/console-remediation-reader"],"iss":"https://keycloak:8443/realms/kubernaut-demo"}')"
JWT_STRING_GROUP="$(make_jwt '{"groups":"console-remediation-reader","iss":"https://keycloak:8443/realms/kubernaut-demo"}')"
JWT_TAMPERED="${JWT_HEADER}.$(b64url 'this-is-not-json').stub-signature"
# Valid base64url of valid JSON that is NOT an object — hits the decode
# branch's error("payload is not an object") path, distinct from garbage.
JWT_ARRAY_PAYLOAD="$(make_jwt '[1,2]')"
# Invalid base64url characters in the payload — hits the @base64d failure
# path, distinct from the fromjson error.
JWT_BAD_B64="${JWT_HEADER}.!!!!not-base64!!!!.stub-signature"

token_body() { printf '{"access_token":"%s"}' "$1"; }

BODY_401='{"error":"invalid_grant"}'
BODY_NO_TOKEN='{"token_type":"Bearer"}'

KC_URL="https://keycloak:8443/realms/kubernaut-demo"
ARGS=(--hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "$KC_URL")
# Credentials ride the environment (owner disposition 2026-12-23), never argv.
DENY_ENV=(LIVE_E2E_DENY_USERNAME="reader-user" LIVE_E2E_DENY_PASSWORD='reader-pass-123!' LIVE_E2E_DENY_CLIENT_SECRET='e2e-apifrontend-secret')  # pre-commit:allow-sensitive — e2e dummy pinned in the upstream realm fixture
# The exact credential body the script must put on curl's stdin: jq @uri
# percent-encodes the password's `!` as %21. The --stdin assertions compare
# the stub's stdin log against this byte for byte. The grant rides the
# realm's direct-grant client with its secret (#459 — the console client
# has directAccessGrants disabled, a 401 on every run).
EXPECTED_STDIN_BODY='grant_type=password&client_id=kubernaut-apifrontend&client_secret=e2e-apifrontend-secret&username=reader-user&password=reader-pass-123%21'

PASS=0
FAIL=0
FAILED_NAMES=()

# stdin_log_matches <log-path> <expected-body> — the stdin-transport
# assertion. The script sends the credential body via a here-string, so the
# stub's log is the body plus the here-string's single trailing newline;
# cmp compares that byte for byte, so any extra or missing trailing bytes
# fail the case.
stdin_log_matches() {
  [[ -f "$1" ]] || return 1
  cmp -s <(printf '%s\n' "$2") "$1"
}

# run_case <name> <expected-exit> <output-fragment> [--stdin <credential-fragment>]
#   [--no-deny-env] -- <env assignments...> -- <args...>
# Credentials default to DENY_ENV; --no-deny-env drops them so a case can pin
# the unset/empty-env usage failure.
run_case() {
  local name="$1" expected="$2" fragment="$3"; shift 3
  local stdin_fragment=""
  if [[ "${1:-}" == "--stdin" ]]; then stdin_fragment="$2"; shift 2; fi
  local -a envs=("${DENY_ENV[@]}")
  if [[ "${1:-}" == "--no-deny-env" ]]; then envs=(); shift; fi
  [[ "${1:-}" == "--" ]] && shift
  while [[ "${1:-}" != "--" ]]; do envs+=("$1"); shift; done
  shift
  rm -f "$STDIN_LOG"
  local out code
  # -u keeps the parent shell from leaking LIVE_E2E_DENY_* into cases that
  # pin the unset/empty-env failure; each case supplies them via envs.
  out="$(env -u LIVE_E2E_DENY_USERNAME -u LIVE_E2E_DENY_PASSWORD -u LIVE_E2E_DENY_CLIENT_SECRET "${envs[@]+"${envs[@]}"}" "$SCRIPT_UNDER_TEST" "$@" 2>&1)"
  code=$?
  local ok=1
  [[ "$code" -eq "$expected" ]] || ok=0
  [[ "$out" == *"$fragment"* ]] || ok=0
  if [[ -n "$stdin_fragment" ]]; then
    stdin_log_matches "$STDIN_LOG" "$stdin_fragment" || ok=0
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

# 1e/1f. The usage window must cover the WHOLE header comment block: the
#     env-borne invocation (the last lines of the Usage block) must appear
#     in usage output, not be truncated before it.
run_case "usage covers env invocation (env line)" 2 "LIVE_E2E_DENY_USERNAME=<user>" -- --
run_case "usage covers env invocation (script+flags line)" 2 "kind-verify-deny-persona.sh --hub-kubeconfig <kc> --keycloak-url <url>" -- --


# 1b. Credentials ride the environment (owner disposition 2026-12-23):
#     LIVE_E2E_DENY_USERNAME / LIVE_E2E_DENY_PASSWORD /
#     LIVE_E2E_DENY_CLIENT_SECRET unset → usage exit 2,
#     never the credential transport.
run_case "unset deny env vars" 2 "M-10" --no-deny-env -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_CANI=no -- "${ARGS[@]}"

# 1c. Empty deny env vars → usage exit 2 (missing and empty are the same
#     failure).
run_case "empty deny env vars" 2 "M-10" --no-deny-env -- \
  LIVE_E2E_DENY_USERNAME="" LIVE_E2E_DENY_PASSWORD="" LIVE_E2E_DENY_CLIENT_SECRET="" \
  CURL_MODE=serve CURL_CODE=200 KCTL_CANI=no -- "${ARGS[@]}"

# 1d. --deny-password is never accepted: the flags are gone, so it must hit
#     the unknown-arg usage exit 2 (credentials are env-borne only).
run_case "--deny-password rejected (unknown arg)" 2 "unknown arg: --deny-password" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_CANI=no -- \
  "${ARGS[@]}" --deny-password 'reader-pass-123!'

# 1e. Symmetric pin: --deny-username is equally gone.
run_case "--deny-username rejected (unknown arg)" 2 "unknown arg: --deny-username" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_CANI=no -- \
  "${ARGS[@]}" --deny-username "reader-user"

# 1f. A value-bearing flag without its value hits the need_value usage
#     exit 2 (never a silent empty value).
run_case "flag without a value" 2 "needs a value" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_CANI=no -- \
  "${ARGS[@]}" --hub-kubeconfig

# 2. Keycloak URL without a port fails loudly (not as "network").
run_case "no port in keycloak URL" 1 "carries no port" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_CANI=no -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "https://keycloak/realms/kubernaut-demo"

# 2b. Non-https scheme → rejected before the token request, as a bad URL
#     shape (a plain-http or garbage-scheme URL changes what curl does).
run_case "http scheme in keycloak URL" 1 "not https" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_CANI=no -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "http://keycloak:8443/realms/kubernaut-demo"

# 2c. EMPTY port (https://keycloak:/...) → its own fragment. The *:* shape
#     check alone passes it and curl would dial without the loopback pin
#     (--resolve "keycloak::127.0.0.1").
run_case "empty port in keycloak URL" 1 "non-numeric or empty port" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_CANI=no -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "https://keycloak:/realms/kubernaut-demo"

# 2d. NON-NUMERIC port → the same numeric-port assert (the *:* shape check
#     alone passes it too; curl would treat the garbage as part of the pin).
run_case "non-numeric port in keycloak URL" 1 "non-numeric or empty port" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_CANI=no -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "https://keycloak:not-a-port/realms/kubernaut-demo"

# 3. curl network failure fails the preflight.
run_case "curl network failure" 1 "failed (network)" -- \
  CURL_MODE=netfail KCTL_CANI=no -- "${ARGS[@]}"

# 4. HTTP 401 → the realm-drift message, with the credential still on stdin.
run_case "HTTP 401 realm drift" 1 "realm drift removed the persona" \
  --stdin "$EXPECTED_STDIN_BODY" -- \
  CURL_MODE=serve CURL_BODY="$BODY_401" CURL_CODE=401 KCTL_CANI=no -- "${ARGS[@]}"

# 5. 200 without access_token fails.
run_case "missing access_token" 1 "missing access_token" -- \
  CURL_MODE=serve CURL_BODY="$BODY_NO_TOKEN" CURL_CODE=200 KCTL_CANI=no -- "${ARGS[@]}"

# 6. Tampered JWT payload → decode error, explicitly NOT realm drift.
run_case "JWT decode error" 1 "not realm drift" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_TAMPERED")" CURL_CODE=200 KCTL_CANI=no -- "${ARGS[@]}"

# 6b. Valid JSON, non-object payload → the same decode-error branch
#      (error("payload is not an object")), still NOT realm drift.
run_case "JWT payload is not an object" 1 "not realm drift" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_ARRAY_PAYLOAD")" CURL_CODE=200 KCTL_CANI=no -- "${ARGS[@]}"

# 6c. Invalid base64url in the payload segment → @base64d failure, still
#      NOT realm drift.
run_case "JWT payload is not base64url" 1 "not realm drift" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_BAD_B64")" CURL_CODE=200 KCTL_CANI=no -- "${ARGS[@]}"

# 7. Token without the reader group → missing-group failure (distinct message).
run_case "missing reader group" 1 "no console-remediation-reader group" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_NOGROUP")" CURL_CODE=200 KCTL_CANI=no -- "${ARGS[@]}"

# 7b. Legacy slashed spelling → same missing-group failure (whole-element
# match: "/console-remediation-reader" !== "console-remediation-reader").
run_case "legacy slashed group spelling" 1 "no console-remediation-reader group" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_LEGACY_SLASHED")" CURL_CODE=200 KCTL_CANI=no -- "${ARGS[@]}"

# 8. can-i answers yes → the persona must be reader-ONLY; preflight fails.
run_case "can-i yes (writer leak)" 1 "reader-ONLY" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=yes -- "${ARGS[@]}"

# 9. can-i answers no with exit 1 → the happy refusal; preflight PASSES.
#    KCTL_EXPECT_TOKEN pins that the can-i probe forwards the exact JWT
#    the curl stub served (F3).
run_case "can-i no (refusal)" 0 "reader-only (create refused)" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 10. can-i tool error (garbage stdout, exit 2) → fail-closed.
run_case "can-i tool error (garbage)" 1 "errored" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=err -- "${ARGS[@]}"

# 10b. The error branch carries the captured kubectl stderr.
run_case "can-i tool error surfaces stderr" 1 "stderr: 'connection refused'" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=err -- "${ARGS[@]}"

# 11. can-i tool error (empty stdout, exit 2) → fail-closed.
run_case "can-i tool error (empty)" 1 "errored" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=empty -- "${ARGS[@]}"

# 12. Happy path end-to-end: full success chain + stdin transport contract +
#     the can-i token-forwarding pin (F3). The stdin log must equal the
#     expected body EXACTLY.
run_case "happy path end-to-end" 0 "M-10 will run" \
  --stdin "$EXPECTED_STDIN_BODY" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 12b. Newline-bearing credentials must survive encoding (CodeRabbit
#      follow-up): jq -Rr processed each line separately, DROPPING embedded
#      and trailing newlines; jq -Rsr slurps the whole input so they encode
#      as %0A. The exact stdin match pins the preserved bytes.
{
  DENY_ENV=(LIVE_E2E_DENY_USERNAME="reader-user" LIVE_E2E_DENY_PASSWORD=$'reader-pass\nsecond-line\n' LIVE_E2E_DENY_CLIENT_SECRET='e2e-apifrontend-secret')  # pre-commit:allow-sensitive — e2e dummy pinned in the upstream realm fixture
  EXPECTED_STDIN_BODY='grant_type=password&client_id=kubernaut-apifrontend&client_secret=e2e-apifrontend-secret&username=reader-user&password=reader-pass%0Asecond-line%0A'
  run_case "newline-bearing password (embedded + trailing)" 0 "M-10 will run" \
    --stdin "$EXPECTED_STDIN_BODY" -- \
    CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
  DENY_ENV=(LIVE_E2E_DENY_USERNAME="reader-user" LIVE_E2E_DENY_PASSWORD='reader-pass-123!' LIVE_E2E_DENY_CLIENT_SECRET='e2e+secret&')  # pre-commit:allow-sensitive — encode probe, not a real secret
  EXPECTED_STDIN_BODY='grant_type=password&client_id=kubernaut-apifrontend&client_secret=e2e%2Bsecret%26&username=reader-user&password=reader-pass-123%21'
  run_case "special-char client secret (stdin encode)" 0 "M-10 will run" \
    --stdin "$EXPECTED_STDIN_BODY" -- \
    CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
  DENY_ENV=(LIVE_E2E_DENY_USERNAME="reader-user" LIVE_E2E_DENY_PASSWORD='reader-pass-123!' LIVE_E2E_DENY_CLIENT_SECRET='e2e-apifrontend-secret')  # pre-commit:allow-sensitive — e2e dummy pinned in the upstream realm fixture
  EXPECTED_STDIN_BODY='grant_type=password&client_id=kubernaut-apifrontend&client_secret=e2e-apifrontend-secret&username=reader-user&password=reader-pass-123%21'
}
{
  DENY_ENV=(LIVE_E2E_DENY_USERNAME=$'reader\nuser' LIVE_E2E_DENY_PASSWORD="reader-pass-123!" LIVE_E2E_DENY_CLIENT_SECRET='e2e-apifrontend-secret')  # pre-commit:allow-sensitive — e2e dummy pinned in the upstream realm fixture
  EXPECTED_STDIN_BODY='grant_type=password&client_id=kubernaut-apifrontend&client_secret=e2e-apifrontend-secret&username=reader%0Auser&password=reader-pass-123%21'
  run_case "newline-bearing username (embedded)" 0 "M-10 will run" \
    --stdin "$EXPECTED_STDIN_BODY" -- \
    CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
  DENY_ENV=(LIVE_E2E_DENY_USERNAME="reader-user" LIVE_E2E_DENY_PASSWORD='reader-pass-123!' LIVE_E2E_DENY_CLIENT_SECRET='e2e-apifrontend-secret')  # pre-commit:allow-sensitive — e2e dummy pinned in the upstream realm fixture
  EXPECTED_STDIN_BODY='grant_type=password&client_id=kubernaut-apifrontend&client_secret=e2e-apifrontend-secret&username=reader-user&password=reader-pass-123%21'
}

# 13. Userinfo (@) in the keycloak URL → its own bad-URL-shape fragment
#     (a userinfo-bearing URL would bypass the host assert).
run_case "userinfo in keycloak URL" 1 "carries userinfo (@)" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "https://user:secret@keycloak:8443/realms/kubernaut-demo"

# 13b. No host (empty host before the port) → its own fragment, so each
#      URL-shape failure mode is distinguishable in the harness.
run_case "no host in keycloak URL" 1 "carries no host" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_CANI=no -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "https://:8443/realms/kubernaut-demo"

# 14. String-typed groups claim (not an array) fails the group check —
# a scalar claim must never satisfy the array contract.
run_case "string-typed groups claim" 1 "no console-remediation-reader group" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_STRING_GROUP")" CURL_CODE=200 KCTL_CANI=no -- "${ARGS[@]}"

# 15. Stub self-test (F3/F11): can-i invoked without a non-empty --token must
# exit 3 from the stub — proving the token-transport pin bites (what would
# otherwise surface through the script's `*` error branch).
self_out="$(KUBECONFIG="${KCTL_EXPECT_KUBECONFIG}" kubectl auth can-i create remediationrequests.kubernaut.ai 2>&1)"; self_code=$?
if [[ "$self_code" -eq 3 && "$self_out" == *"without a non-empty --token"* ]]; then
  PASS=$((PASS+1)); echo "PASS: stub self-test: can-i without --token exits 3 (exit $self_code)"
else
  FAIL=$((FAIL+1)); FAILED_NAMES+=("stub self-test: can-i without --token")
  echo "FAIL: stub self-test: can-i without --token — expected exit 3, got $self_code"
  echo "  output: ${self_out//$'\n'/ | }"
fi

# 16. Stub self-test: --token present but mismatching KCTL_EXPECT_TOKEN exits 3.
self_out="$(KUBECONFIG="${KCTL_EXPECT_KUBECONFIG}" KCTL_EXPECT_TOKEN="not-the-minted-jwt" kubectl auth can-i create remediationrequests.kubernaut.ai --token="some-other-token" 2>&1)"; self_code=$?
if [[ "$self_code" -eq 3 && "$self_out" == *"--token mismatch"* ]]; then
  PASS=$((PASS+1)); echo "PASS: stub self-test: --token mismatch exits 3 (exit $self_code)"
else
  FAIL=$((FAIL+1)); FAILED_NAMES+=("stub self-test: --token mismatch")
  echo "FAIL: stub self-test: --token mismatch — expected exit 3, got $self_code"
  echo "  output: ${self_out//$'\n'/ | }"
fi

# 17. Stub self-test: a kubectl call without KUBECONFIG wired to the expected
# hub kubeconfig exits 3 — the wiring pin bites for the stub invocation.
self_out="$(env -u KUBECONFIG kubectl auth can-i create remediationrequests.kubernaut.ai --token="wiring-pin-token" 2>&1)"; self_code=$?
if [[ "$self_code" -eq 3 && "$self_out" == *"KUBECONFIG not wired"* ]]; then
  PASS=$((PASS+1)); echo "PASS: stub self-test: unwired KUBECONFIG exits 3 (exit $self_code)"
else
  FAIL=$((FAIL+1)); FAILED_NAMES+=("stub self-test: unwired KUBECONFIG")
  echo "FAIL: stub self-test: unwired KUBECONFIG — expected exit 3, got $self_code"
  echo "  output: ${self_out//$'\n'/ | }"
fi

# 18. Harness self-test (F2): the stdin-transport assertion compares byte for
# byte — a stdin log carrying the expected body PLUS trailing garbage fails
# the case (a substring match would pass it).
printf '%s' "${EXPECTED_STDIN_BODY}&extra=trailing-garbage" > "$STDIN_LOG"
if stdin_log_matches "$STDIN_LOG" "$EXPECTED_STDIN_BODY"; then
  FAIL=$((FAIL+1)); FAILED_NAMES+=("stdin exact-match self-test")
  echo "FAIL: stdin exact-match self-test — garbage-bearing log was ACCEPTED (match is not exact)"
else
  PASS=$((PASS+1)); echo "PASS: stdin exact-match self-test: garbage-bearing log rejected"
fi

# 18b. Harness self-test: trailing newlines beyond the single here-string
# newline also fail the match (command substitution strips them, so the old
# comparison tolerated any number of trailing newlines).
printf '%s\n\n\n' "$EXPECTED_STDIN_BODY" > "$STDIN_LOG"
if stdin_log_matches "$STDIN_LOG" "$EXPECTED_STDIN_BODY"; then
  FAIL=$((FAIL+1)); FAILED_NAMES+=("stdin trailing-newline exactness self-test")
  echo "FAIL: stdin trailing-newline exactness self-test — extra trailing newlines were ACCEPTED"
else
  PASS=$((PASS+1)); echo "PASS: stdin trailing-newline exactness self-test: extra trailing newlines rejected"
fi

echo "=== summary: $PASS passed, $FAIL failed ==="
if [[ $FAIL -gt 0 ]]; then
  printf 'failing cases: %s\n' "${FAILED_NAMES[*]}"
  exit 1
fi
exit 0
