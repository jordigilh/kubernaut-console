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
# Stub kubectl: three subcommands, each with its own wiring/isolation pins.
#   config view — KUBECONFIG must be the hub kubeconfig (the build reads the
#     admin kubeconfig); pins --minify --flatten -o json. KCTL_CFGVIEW
#     modes: serve (the admin kubeconfig JSON WITH client-certificate-data /
#     client-key-data — the shadowing credential the bearer build must
#     strip, served from KCTL_HUB_VIEW), fail (kubectl stderr + exit 1 —
#     pipeline error), jqfail (invalid JSON, kubectl exit 0 — the jq half
#     of the pipeline error), nocluster (valid JSON, empty clusters —
#     sanity-check failure).
#   auth can-i — pins the exact verb/resource and --token; KUBECONFIG must
#     be a file that is NOT the hub kubeconfig and carries no client
#     credential keys (JSON key syntax — "token:" can never match "token":
#     in JSON). KCTL_CANI modes: no / yes / err / empty / unauth /
#     errcapsword (stderr mentions Unauthorized without kubectl's
#     parenthesized shape).
#   auth whoami — pins --token AND -o json; the same bearer-isolation pins.
#     KCTL_WHOAMI modes: ok (username = the case's LIVE_E2E_DENY_USERNAME,
#     JSON-encoded via jq -Rrs @json), admin (kubernetes-admin + X509
#     credential-id extra — the shadowing identity), wronguser, prefixed
#     (oidc:<user>), slashed (keycloak/<user>), emptyusername, nousername,
#     fail (Unauthorized stderr + exit 1), err (non-auth tool error,
#     exit 2), errcapsword (stderr mentions Unauthorized without the
#     parenthesized shape), override (arbitrary username via
#     KCTL_WHOAMI_OVERRIDE).
# Each auth invocation appends to its KCTL_*_LOG so a case can prove which
# branch fired (an unauthenticatable token must be answered by can-i, with
# whoami never reached). No single quotes appear in this stub, so it embeds
# cleanly below.
# ---------------------------------------------------------------------------
# shellcheck disable=SC2016  # the stub body is single-quoted on purpose: it is a literal script
printf '%s' '#!/usr/bin/env bash
set -u
HUB_KC="${KCTL_EXPECT_KUBECONFIG:-}"
INV="$*"
MODE_SUB=""
case "$INV" in
  *"config view"*) MODE_SUB=cfgview ;;
  *"auth can-i create remediationrequests.kubernaut.ai"*) MODE_SUB=cani ;;
  *"auth can-i"*)
    echo "stub kubectl: unexpected can-i verb/resource: $*" >&2; exit 3 ;;
  *"auth whoami"*) MODE_SUB=whoami ;;
  *)
    echo "stub kubectl: unexpected invocation: $*" >&2; exit 3 ;;
esac
if [[ "$MODE_SUB" == "cfgview" ]]; then
  [[ -n "$HUB_KC" && "${KUBECONFIG:-}" == "$HUB_KC" ]] || {
    echo "stub kubectl: config view KUBECONFIG not wired to the hub kubeconfig: ${KUBECONFIG:-<unset>}" >&2
    exit 3
  }
  [[ "$*" == *"--minify --flatten -o json"* ]] || {
    echo "stub kubectl: config view contract violated (need --minify --flatten -o json): $*" >&2
    exit 3
  }
  printf "%s\n" "$*" >> "${KCTL_CFGVIEW_LOG:-/dev/null}"
  case "${KCTL_CFGVIEW:-serve}" in
    serve) cat "${KCTL_HUB_VIEW:-/dev/null}" ;;
    fail) echo "stub kubectl: config view failed (simulated)" >&2; exit 1 ;;
    jqfail) printf "this is not json" ;;
    nocluster)
      printf "%s" "{\"apiVersion\":\"v1\",\"kind\":\"Config\",\"clusters\":[],\"contexts\":[{\"name\":\"admin@kubernaut-hub\",\"context\":{\"cluster\":\"kubernaut-hub\",\"user\":\"kubernetes-admin\"}}],\"current-context\":\"admin@kubernaut-hub\",\"users\":[]}" ;;
    *) echo "stub kubectl: unknown KCTL_CFGVIEW" >&2; exit 3 ;;
  esac
  exit 0
fi
# Shared bearer-isolation pins for the auth probes (can-i + whoami): the
# probe must ride a real file that is not the hub kubeconfig and carries
# no client credential keys — the cert-shadowing hazard this fix closes.
[[ -n "${KUBECONFIG:-}" ]] || {
  echo "stub kubectl: bearer-only probe invoked with KUBECONFIG unset" >&2
  exit 3
}
[[ "${KUBECONFIG}" != "$HUB_KC" ]] || {
  echo "stub kubectl: bearer-only probe must not ride the hub kubeconfig (KUBECONFIG=${KUBECONFIG})" >&2
  exit 3
}
[[ -f "${KUBECONFIG}" ]] || {
  echo "stub kubectl: KUBECONFIG is not a file: ${KUBECONFIG}" >&2
  exit 3
}
grep -qE "\"(token|username|password)\"|client-certificate|client-key|\"exec\"" "${KUBECONFIG}" 2>/dev/null
_grep_st=$?
if [[ $_grep_st -eq 0 ]]; then
  echo "stub kubectl: bearer-only kubeconfig carries client credential keys: ${KUBECONFIG}" >&2
  exit 3
elif [[ $_grep_st -gt 1 ]]; then
  echo "stub kubectl: cannot inspect the bearer-only kubeconfig (grep exit ${_grep_st}): ${KUBECONFIG}" >&2
  exit 3
fi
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
  echo "stub kubectl: ${MODE_SUB} invoked without a non-empty --token" >&2
  exit 3
}
if [[ -n "${KCTL_EXPECT_TOKEN:-}" ]]; then
  [[ "$token_val" == "$KCTL_EXPECT_TOKEN" ]] || {
    echo "stub kubectl: --token mismatch (served JWT not forwarded)" >&2
    exit 3
  }
fi
if [[ "$MODE_SUB" == "cani" ]]; then
  [[ "$INV" != *"-o json"* ]] || {
    echo "stub kubectl: can-i must not carry -o json (stdout yes/no is the contract)" >&2
    exit 3
  }
  printf "%s\n" "$INV" >> "${KCTL_CANI_LOG:-/dev/null}"
  case "${KCTL_CANI:-no}" in
    no)    echo "no"; exit 1 ;;
    yes)   echo "yes"; exit 0 ;;
    err)   echo "connection refused" >&2; exit 2 ;;
    empty) exit 2 ;;
    unauth) echo "error: You must be logged in to the server (Unauthorized)" >&2; exit 1 ;;
    errcapsword) echo "Error from server (Forbidden): a webhook message mentioning Unauthorized but not an auth failure" >&2; exit 2 ;;
    *) echo "stub kubectl: unknown KCTL_CANI" >&2; exit 3 ;;
  esac
fi
[[ "$INV" == *"-o json"* ]] || {
  echo "stub kubectl: whoami contract violated (need -o json): $INV" >&2
  exit 3
}
printf "%s\n" "$INV" >> "${KCTL_WHOAMI_LOG:-/dev/null}"
WHOAMI_NAME="${LIVE_E2E_DENY_USERNAME:-reader-user}"
case "${KCTL_WHOAMI:-ok}" in
  ok) u="$WHOAMI_NAME" ;;
  admin) u="kubernetes-admin" ;;
  wronguser) u="someone-else" ;;
  prefixed) u="oidc:${WHOAMI_NAME}" ;;
  slashed) u="keycloak/${WHOAMI_NAME}" ;;
  emptyusername) u="" ;;
  override) u="${KCTL_WHOAMI_OVERRIDE:-}" ;;
esac
case "${KCTL_WHOAMI:-ok}" in
  ok|admin|wronguser|prefixed|slashed|override)
    u_json="$(printf "%s" "$u" | jq -Rrs @json)"
    if [[ "${KCTL_WHOAMI:-ok}" == "admin" ]]; then
      printf "{\"status\":{\"userInfo\":{\"username\":%s,\"extra\":{\"credential-id\":[\"X509ClientCert\"]}}}}" "$u_json"
    else
      printf "{\"status\":{\"userInfo\":{\"username\":%s}}}" "$u_json"
    fi
    exit 0 ;;
  emptyusername) printf "{\"status\":{\"userInfo\":{\"username\":\"\"}}}"; exit 0 ;;
  nousername) printf "{\"status\":{\"notUserInfo\":{}}}"; exit 0 ;;
  fail) echo "Error from server (Unauthorized): the server has asked for the client to provide credentials" >&2; exit 1 ;;
  err) echo "connection refused" >&2; exit 2 ;;
  errcapsword) echo "Error from server (Forbidden): a webhook message mentioning Unauthorized but not an auth failure" >&2; exit 2 ;;
  *) echo "stub kubectl: unknown KCTL_WHOAMI" >&2; exit 3 ;;
esac
' > "$BIN/kubectl"
chmod +x "$BIN/kubectl"

export PATH="$BIN:$PATH"
export CURL_STDIN_LOG="$STDIN_LOG"
# The exact -w value the script must pass (literal backslash-n + http_code
# placeholder); the curl stub compares its -w argument against this.
export CURL_EXPECT_W='\n%{http_code}'
# The hub kubeconfig: a real file with cert data (the admin kubeconfig the
# bearer build reads and strips). It is passed as --hub-kubeconfig AND
# served by the config-view stub (KCTL_HUB_VIEW), because kubectl config
# view --minify --flatten -o json of this file is this file's shape.
KCTL_EXPECT_KUBECONFIG="$WORK/kubeconfig"
cat > "$KCTL_EXPECT_KUBECONFIG" <<'HUB_KC_FIXTURE'
{
  "kind": "Config",
  "apiVersion": "v1",
  "clusters": [
    {
      "name": "kubernaut-hub",
      "cluster": {
        "server": "https://kubernaut-hub:6443",
        "certificate-authority-data": "TFNWUklOR0NBLUNBLURBVEE="
      }
    }
  ],
  "contexts": [
    {
      "name": "admin@kubernaut-hub",
      "context": { "cluster": "kubernaut-hub", "user": "kubernetes-admin" }
    }
  ],
  "current-context": "admin@kubernaut-hub",
  "users": [
    {
      "name": "kubernetes-admin",
      "user": {
        "client-certificate-data": "TFNWUklOR0NBLUNFUlQtREFUQQ==",
        "client-key-data": "TFNWUklOR0NBLUtFWS1EQVRBQQ=="
      }
    }
  ]
}
HUB_KC_FIXTURE
export KCTL_EXPECT_KUBECONFIG
export KCTL_HUB_VIEW="$KCTL_EXPECT_KUBECONFIG"
# Per-subcommand invocation logs: a case proves WHICH branch fired by
# asserting its own log (never adjacency with another case's output).
export KCTL_CFGVIEW_LOG="$WORK/cfgview.log"
export KCTL_CANI_LOG="$WORK/cani.log"
export KCTL_WHOAMI_LOG="$WORK/whoami.log"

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
RUN_CASE_OK=0

# stdin_log_matches <log-path> <expected-body> — the stdin-transport
# assertion. The script sends the credential body via a here-string, so the
# stub's log is the body plus the here-string's single trailing newline;
# cmp compares that byte for byte, so any extra or missing trailing bytes
# fail the case.
stdin_log_matches() {
  [[ -f "$1" ]] || return 1
  cmp -s <(printf '%s\n' "$2") "$1"
}

# run_case <name> <expected-exit> <output-fragment> [--not <forbidden-fragment>]
#   [--stdin <credential-fragment>] [--no-deny-env] -- <env assignments...> --
#   <args...>
# Credentials default to DENY_ENV; --no-deny-env drops them so a case can pin
# the unset/empty-env usage failure. --not adds a NEGATIVE assertion with its
# own pass status inside the case (e.g. a non-auth tool error must NOT claim
# the OIDC upstream-gap cause) — never adjacency with a neighboring case.
run_case() {
  local name="$1" expected="$2" fragment="$3"; shift 3
  local stdin_fragment="" not_fragment=""
  while [[ "${1:-}" == "--not" || "${1:-}" == "--stdin" ]]; do
    [[ $# -ge 2 ]] || { echo "run_case ${name}: ${1} needs a fragment" >&2; exit 2; }
    if [[ "$1" == "--not" ]]; then not_fragment="$2"; else stdin_fragment="$2"; fi
    shift 2
  done
  local -a envs=("${DENY_ENV[@]}")
  if [[ "${1:-}" == "--no-deny-env" ]]; then envs=(); shift; fi
  [[ "${1:-}" == "--" ]] && shift
  while [[ "${1:-}" != "--" ]]; do envs+=("$1"); shift; done
  shift
  rm -f "$STDIN_LOG" "$KCTL_CFGVIEW_LOG" "$KCTL_CANI_LOG" "$KCTL_WHOAMI_LOG"
  local out code
  # -u keeps the parent shell from leaking LIVE_E2E_DENY_* into cases that
  # pin the unset/empty-env failure; each case supplies them via envs.
  out="$(env -u LIVE_E2E_DENY_USERNAME -u LIVE_E2E_DENY_PASSWORD -u LIVE_E2E_DENY_CLIENT_SECRET "${envs[@]+"${envs[@]}"}" "$SCRIPT_UNDER_TEST" "$@" 2>&1)"
  code=$?
  local ok=1
  [[ "$code" -eq "$expected" ]] || ok=0
  [[ "$out" == *"$fragment"* ]] || ok=0
  if [[ -n "$not_fragment" && "$out" == *"$not_fragment"* ]]; then ok=0; fi
  if [[ -n "$stdin_fragment" ]]; then
    stdin_log_matches "$STDIN_LOG" "$stdin_fragment" || ok=0
  fi
  RUN_CASE_OK=$ok
  if [[ $ok -eq 1 ]]; then
    PASS=$((PASS+1))
    echo "PASS: $name (exit $code)"
  else
    FAIL=$((FAIL+1))
    FAILED_NAMES+=("$name")
    echo "FAIL: $name — expected exit $expected, got $code"
    echo "  expected fragment: $fragment"
    if [[ -n "$not_fragment" ]]; then
      echo "  forbidden fragment (must NOT appear): $not_fragment"
    fi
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
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=yes KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 9. can-i answers no with exit 1 → the happy refusal; preflight PASSES.
#    KCTL_EXPECT_TOKEN pins that the can-i probe forwards the exact JWT
#    the curl stub served (F3).
run_case "can-i no (refusal)" 0 "reader-only (create refused)" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 10. can-i tool error (garbage stdout, exit 2) → fail-closed; a non-auth
#     tool error must NOT claim the OIDC upstream-gap cause (its own
#     negative assertion).
run_case "can-i tool error (garbage)" 1 "errored" --not "cannot authenticate the deny persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=err KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 10b. The error branch carries the captured kubectl stderr.
run_case "can-i tool error surfaces stderr" 1 "stderr: 'connection refused'" --not "cannot authenticate the deny persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=err KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 11. can-i tool error (empty stdout, exit 2) → fail-closed.
run_case "can-i tool error (empty)" 1 "errored" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=empty KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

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

# --- #459 option B: bearer isolation + positive attribution (can-i FIRST,
# --- whoami only on a "no" — so an unauthenticatable token is answered by
# --- the can-i branch and the whoami log stays empty).

# 8b. can-i Unauthorized: the option-B upstream-gap message, from the can-i
#     branch — it fires FIRST; whoami (the attribution step) is never
#     reached for an unauthenticatable token. The empty whoami log is this
#     case's own named assertion, not adjacency.
run_case "can-i unauthorized (upstream gap)" 1 "cannot authenticate the deny persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=unauth KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
if [[ $RUN_CASE_OK -eq 1 && ! -e "$KCTL_WHOAMI_LOG" ]]; then
  PASS=$((PASS+1)); echo "PASS: can-i unauthorized: whoami never invoked"
else
  FAIL=$((FAIL+1)); FAILED_NAMES+=("can-i unauthorized: whoami never invoked")
  echo "FAIL: can-i unauthorized: whoami never invoked — case ok=${RUN_CASE_OK}, whoami log: $(cat "$KCTL_WHOAMI_LOG" 2>/dev/null)"
fi

# 8c. whoami Unauthorized: the SAME option-B message, from the whoami branch
#     — positively asserted: whoami WAS reached (cell 8b pins the negative).
run_case "whoami unauthorized (upstream gap)" 1 "cannot authenticate the deny persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_WHOAMI=fail KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
if [[ $RUN_CASE_OK -eq 1 && -e "$KCTL_WHOAMI_LOG" ]]; then
  PASS=$((PASS+1)); echo "PASS: whoami unauthorized: whoami was reached"
else
  FAIL=$((FAIL+1)); FAILED_NAMES+=("whoami unauthorized: whoami was reached")
  echo "FAIL: whoami unauthorized: whoami was reached — case ok=${RUN_CASE_OK}, whoami log absent (the can-i branch fired instead)"
fi

# 8d. whoami tool error (non-auth): fail-closed, and must NOT claim the OIDC
#     cause (the negative is this case's own assertion).
run_case "whoami tool error" 1 "whoami attribution probe errored" --not "cannot authenticate the deny persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_WHOAMI=err KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 8e. whoami kubernetes-admin + X509 credential-id: the cert-shadowing
#     identity — the refusal is NOT the deny persona's; fail-closed.
run_case "whoami admin shadow (attribution failure)" 1 "not positively attributable to the deny persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_WHOAMI=admin KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 8f. whoami someone-else: same attribution failure.
run_case "whoami wrong user (attribution failure)" 1 "not positively attributable to the deny persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_WHOAMI=wronguser KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 8g. whoami oidc:<user> and keycloak/<user>: the accepted identity shapes
#     (single colon / slash prefix, per the ruling's prescribed pattern).
run_case "whoami prefixed identity accepted" 0 "M-10 will run" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_WHOAMI=prefixed KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "whoami slashed identity accepted" 0 "M-10 will run" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_WHOAMI=slashed KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 8g2. whoami username "" (present but empty): matches no accepted shape —
#      fail-closed attribution failure, never a pass.
run_case "whoami empty username" 1 "not positively attributable to the deny persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_WHOAMI=emptyusername KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 8g3. Glob metacharacters in the persona name: the quoted case patterns
#      must match LITERALLY — an unquoted pattern would glob-match
#      'reader-XYZuser' against 'reader-*user' and wrongly accept.
run_case "metachar persona name accepted" 0 "M-10 will run" -- \
  LIVE_E2E_DENY_USERNAME="reader-*user" CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 \
  KCTL_CANI=no KCTL_WHOAMI=ok KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "metachar persona glob-near-miss rejected" 1 "not positively attributable to the deny persona" -- \
  LIVE_E2E_DENY_USERNAME="reader-*user" KCTL_WHOAMI=override KCTL_WHOAMI_OVERRIDE="reader-XYZuser" \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 \
  KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 8d2. The whoami branch's Unauthorized gate has its own near-miss:
#      stderr mentioning the word without kubectl's parenthesized shape
#      falls to the tool-error branch, NOT the OIDC upstream-gap cause.
run_case "whoami error mentioning Unauthorized (not auth-shaped)" 1 "whoami attribution probe errored" \
  --not "cannot authenticate the deny persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no \
  KCTL_WHOAMI=errcapsword KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 8g4. Multi-segment prefixes are REJECTED (owner option-B ruling
#      2026-12-26: the prefix must carry no further ':' or '/'; the
#      family's only OIDC wiring emits keycloak:<preferred_username> —
#      fleet_e2e.go:1202,1531). A serviceaccount-shaped identity whose
#      final segment equals the persona name must not pass attribution.
run_case "whoami multi-segment colon prefix rejected" 1 "not positively attributable to the deny persona" -- \
  KCTL_WHOAMI=override KCTL_WHOAMI_OVERRIDE="system:serviceaccount:kube-system:reader-user" \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 \
  KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "whoami mixed-separator prefix rejected" 1 "not positively attributable to the deny persona" -- \
  KCTL_WHOAMI=override KCTL_WHOAMI_OVERRIDE="oidc:realm/reader-user" \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 \
  KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 8g5. EMPTY prefix segments are rejected (boundary of the option-B
#      tightening): ':<user>' and '/<user>' carry no prefix at all and
#      must not pass attribution.
run_case "whoami empty colon prefix rejected" 1 "not positively attributable to the deny persona" -- \
  KCTL_WHOAMI=override KCTL_WHOAMI_OVERRIDE=":reader-user" \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 \
  KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "whoami empty slash prefix rejected" 1 "not positively attributable to the deny persona" -- \
  KCTL_WHOAMI=override KCTL_WHOAMI_OVERRIDE="/reader-user" \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 \
  KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 7c. run_case option order: --not AFTER --stdin (the discriminating
#     order — pre-fix the --not clause was silently skipped when it
#     followed --stdin; the option loop now takes both in any order).
#     Empty --stdin fragment: no stdin assert.
run_case "run_case option order (--not after --stdin)" 0 "M-10 will run" \
  --stdin "" --not "zzz-never-in-output" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no \
  KCTL_WHOAMI=ok KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 8b2. A non-auth tool error whose stderr MENTIONS the word
#      "Unauthorized" without kubectl's parenthesized shape must fall to
#      the tool-error branch, NOT the OIDC upstream-gap cause.
run_case "can-i error mentioning Unauthorized (not auth-shaped)" 1 "can-i writer probe errored" \
  --not "cannot authenticate the deny persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=errcapsword \
  KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 9d. jq-stage build failure: config view exits 0 but serves invalid
#     JSON — the jq half of the pipeline error branch, same message,
#     with jq's own parse error in the captured stderr.
run_case "bearer build jq error" 1 "cannot build the bearer-only kubeconfig" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CFGVIEW=jqfail \
  KCTL_CANI=no -- "${ARGS[@]}"
run_case "bearer build jq error surfaces parse error" 1 "parse error" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CFGVIEW=jqfail \
  KCTL_CANI=no -- "${ARGS[@]}"

# 8h. whoami payload without a username: fail-closed, never assumed.
run_case "whoami no username" 1 "carries no username" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CANI=no KCTL_WHOAMI=nousername KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 9b. Bearer build pipeline error (config view stderr + exit 1): the two
#     build-failure causes are distinguished — this one reports the
#     captured kubectl/jq stderr.
run_case "bearer build pipeline error" 1 "cannot build the bearer-only kubeconfig" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CFGVIEW=fail KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "bearer build pipeline error surfaces stderr" 1 "config view failed (simulated)" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CFGVIEW=fail KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 9c. Bearer build sanity failure: valid JSON, no cluster server, EMPTY
#     stderr — its own message, distinct from the pipeline error.
run_case "bearer build no cluster server" 1 "no cluster server" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CFGVIEW=nocluster KCTL_CANI=no KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 15. Stub self-tests: the stub's own pins bite. Each has its own name and
#     expected fragment so a stub regression names the exact pin that broke.
# bearer-ok: the shape the script's bearer build produces (no credential
# keys); bearer-leaky: every credential key the isolation grep must catch.
BEARER_OK_KC="$WORK/bearer-ok.json"
cat > "$BEARER_OK_KC" <<'BEARER_FIXTURE'
{
  "kind": "Config",
  "apiVersion": "v1",
  "clusters": [
    { "name": "kubernaut-hub", "cluster": { "server": "https://kubernaut-hub:6443", "certificate-authority-data": "TFNWUklOR0NBLUNBLURBVEE=" } }
  ],
  "contexts": [
    { "name": "admin@kubernaut-hub", "context": { "cluster": "kubernaut-hub", "user": "deny-persona" } }
  ],
  "current-context": "admin@kubernaut-hub",
  "users": [ { "name": "deny-persona", "user": {} } ]
}
BEARER_FIXTURE
BEARER_LEAKY_KC="$WORK/bearer-leaky.json"
cat > "$BEARER_LEAKY_KC" <<'LEAKY_FIXTURE'
{
  "kind": "Config",
  "apiVersion": "v1",
  "clusters": [
    { "name": "kubernaut-hub", "cluster": { "server": "https://kubernaut-hub:6443" } }
  ],
  "contexts": [
    { "name": "admin@kubernaut-hub", "context": { "cluster": "kubernaut-hub", "user": "deny-persona" } }
  ],
  "current-context": "admin@kubernaut-hub",
  "users": [ { "name": "deny-persona", "user": { "token": "leak", "username": "leak", "password": "leak", "client-certificate-data": "bGVhaw==", "client-key-data": "bGVhaw==" } } ]
}
LEAKY_FIXTURE

self_check() {
  local name="$1" expected="$2" fragment="$3"; shift 3
  local out code
  out="$("$@" 2>&1)"; code=$?
  if [[ "$code" -eq "$expected" && "$out" == *"$fragment"* ]]; then
    PASS=$((PASS+1)); echo "PASS: stub self-test: $name (exit $code)"
  else
    FAIL=$((FAIL+1)); FAILED_NAMES+=("stub self-test: $name")
    echo "FAIL: stub self-test: $name — expected exit $expected, got $code"
    echo "  expected fragment: $fragment"
    echo "  output: ${out//$'\n'/ | }"
  fi
}

CANI_ARGS=(auth can-i create remediationrequests.kubernaut.ai)
self_check "can-i without --token" 3 "without a non-empty --token" \
  env KUBECONFIG="$BEARER_OK_KC" kubectl "${CANI_ARGS[@]}"
self_check "can-i --token mismatch" 3 "--token mismatch" \
  env KUBECONFIG="$BEARER_OK_KC" KCTL_EXPECT_TOKEN="not-the-minted-jwt" kubectl "${CANI_ARGS[@]}" --token="some-other-token"
self_check "can-i riding the hub kubeconfig" 3 "must not ride the hub kubeconfig" \
  env KUBECONFIG="$KCTL_EXPECT_KUBECONFIG" kubectl "${CANI_ARGS[@]}" --token="wiring-pin-token"
self_check "can-i with KUBECONFIG unset" 3 "KUBECONFIG unset" \
  env -u KUBECONFIG kubectl "${CANI_ARGS[@]}" --token="wiring-pin-token"
self_check "can-i with KUBECONFIG not a file" 3 "is not a file" \
  env KUBECONFIG="$WORK/no-such-kubeconfig" kubectl "${CANI_ARGS[@]}" --token="wiring-pin-token"
self_check "can-i with credential-bearing kubeconfig" 3 "carries client credential keys" \
  env KUBECONFIG="$BEARER_LEAKY_KC" kubectl "${CANI_ARGS[@]}" --token="wiring-pin-token"
self_check "config view not wired to the hub kubeconfig" 3 "config view KUBECONFIG not wired" \
  env KUBECONFIG="$BEARER_OK_KC" kubectl config view --minify --flatten -o json
self_check "config view contract (minify/flatten/json)" 3 "config view contract violated" \
  env KUBECONFIG="$KCTL_EXPECT_KUBECONFIG" kubectl config view -o json
self_check "whoami without -o json" 3 "need -o json" \
  env KUBECONFIG="$BEARER_OK_KC" kubectl auth whoami --token="wiring-pin-token"
self_check "whoami without --token" 3 "without a non-empty --token" \
  env KUBECONFIG="$BEARER_OK_KC" kubectl auth whoami -o json
printf '%s' '{"users":[{"name":"deny-persona","user":{}}]}' > "$WORK/unreadable-bearer.json"
chmod 000 "$WORK/unreadable-bearer.json"
# The chmod-000 probe needs a non-root runner: root bypasses file
# permissions, so the grep would read the file and the stub would answer
# the probe instead of failing the inspection. Named skip under root.
if [[ "$(id -u)" -ne 0 ]]; then
  self_check "can-i with unreadable kubeconfig" 3 "cannot inspect the bearer-only kubeconfig" \
    env KUBECONFIG="$WORK/unreadable-bearer.json" kubectl "${CANI_ARGS[@]}" --token="wiring-pin-token"
else
  echo "SKIP (root runner): unreadable-kubeconfig self-test — root bypasses file permissions"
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
