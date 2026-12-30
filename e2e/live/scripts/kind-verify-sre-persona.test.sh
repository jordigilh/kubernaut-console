#!/usr/bin/env bash
# Execution probe for kind-verify-sre-persona.sh (#489). Runs the preflight
# WITHOUT a real cluster by stubbing curl and kubectl on PATH (real jq; no
# jq stub). Cell taxonomy inherited from kind-verify-deny-persona.test.sh
# plus the sre-specific SubjectAccessReview cells (per-tool denial, loop
# continuation, report-all, malformed responses, SAR-shape pins).
# Debug knob: PROBE_KEEP_WORK=1 keeps (and prints) the temp workdir.
set -u

SCRIPT_UNDER_TEST="$(cd "$(dirname "$0")" && pwd)/kind-verify-sre-persona.sh"

command -v jq >/dev/null 2>&1 || { echo "PROBE FATAL: real jq not on PATH"; exit 2; }

# The consumed-tool count derives from the script itself — the count-bearing
# fragments below template it, so the script and this probe cannot drift.
TOOL_COUNT="$("${SCRIPT_UNDER_TEST}" --list-tools | wc -l | tr -d ' ')"
[[ "$TOOL_COUNT" -ge 12 ]] || { echo "PROBE FATAL: --list-tools returned only ${TOOL_COUNT} tools"; exit 2; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/sre-persona-probe.XXXXXX")"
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
# credential on STDIN); serves CURL_BODY / CURL_CODE; CURL_MODE=netfail.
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
# Stub kubectl: three subcommands.
#   config view — KUBECONFIG must be the hub kubeconfig; serves KCTL_HUB_VIEW
#     (admin kubeconfig WITH cert data). KCTL_CFGVIEW modes:
#     serve/fail/jqfail/nocluster.
#   auth whoami — bearer-only pins (a real file, not the hub kubeconfig, no
#     client credential keys, hub server/CA retained, --token forwarded);
#     KCTL_WHOAMI modes as in the deny probe.
#   create -f - — the SubjectAccessReview probes: KUBECONFIG must be the HUB
#     kubeconfig (the SAR is created with admin credentials), -o json pinned,
#     stdin carries the SAR spec; every invocation appends to KCTL_SAR_LOG so
#     a case proves whether the probes were reached. KCTL_SAR modes answer
#     EVERY probe (allow/deny/err/malformed/garbage/truegarbage/falsegarbage);
#     KCTL_SAR_ONE applies its mode to the KCTL_SAR_ONE_TOOL space-separated
#     list only (others allow).
# No single quotes appear in this stub, so it embeds cleanly below.
# ---------------------------------------------------------------------------
# shellcheck disable=SC2016,SC2154,SC2086,SC1083,SC2140  # the stub body is single-quoted on purpose: it is a literal script; shellcheck parses its content as code
printf '%s' '#!/usr/bin/env bash
set -u
HUB_KC="${KCTL_EXPECT_KUBECONFIG:-}"
INV="$*"
MODE_SUB=""
case "$INV" in
  *"config view"*) MODE_SUB=cfgview ;;
  *"auth whoami"*) MODE_SUB=whoami ;;
  *"create"*"-f -"*) MODE_SUB=sar ;;
  *"create"*)
    echo "stub kubectl: unexpected create invocation (need -f -): $*" >&2; exit 3 ;;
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
if [[ "$MODE_SUB" == "sar" ]]; then
  [[ -n "$HUB_KC" && "${KUBECONFIG:-}" == "$HUB_KC" ]] || {
    echo "stub kubectl: SAR create must ride the hub kubeconfig (admin), KUBECONFIG=${KUBECONFIG:-<unset>}" >&2
    exit 3
  }
  [[ "$*" == *"-o json"* ]] || {
    echo "stub kubectl: SAR create must carry -o json (the script reads status.allowed): $*" >&2
    exit 3
  }
  sar="$(cat)"
  tool="$(jq -er ".spec.resourceAttributes.name // empty" <<<"$sar")" || {
    echo "stub kubectl: SAR spec carries no resourceAttributes.name" >&2; exit 3
  }
  # Full-shape validation: a wrong-permission query (wrong verb, group or
  # resource) must die loudly here, never be answered or logged.
  for attr in verb group resource; do
    val="$(jq -er ".spec.resourceAttributes.${attr} // empty" <<<"$sar")" || {
      echo "stub kubectl: SAR spec carries no resourceAttributes.${attr}" >&2; exit 3
    }
    case "${attr}:${val}" in
      verb:use|group:kubernaut.ai|resource:tools) ;;
      *) echo "stub kubectl: SAR resourceAttributes.${attr} is \"${val}\", expected use/kubernaut.ai/tools" >&2; exit 3 ;;
    esac
  done
  # Identity pins: the SAR must carry the JWT identity (preferred_username,
  # which the script consistency guard proves equals the login username;
  # groups ["sre"]) — a regression swapping, dropping or mis-encoding them
  # dies here, never passes silently.
  expected_user="${LIVE_E2E_KEYCLOAK_USERNAME:-}"
  sar_user="$(jq -er ".spec.user // empty" <<<"$sar")" || {
    echo "stub kubectl: SAR spec carries no user" >&2; exit 3
  }
  [[ "$sar_user" == "$expected_user" ]] || {
    echo "stub kubectl: SAR spec.user is \"${sar_user}\", expected the JWT preferred_username \"${expected_user}\"" >&2; exit 3
  }
  jq -e ".spec.groups == [\"sre\"]" <<<"$sar" >/dev/null || {
    echo "stub kubectl: SAR spec.groups is not the JWT groups claim [\"sre\"]" >&2; exit 3
  }
  printf "%s\n" "$sar" >> "${KCTL_SAR_LOG:-/dev/null}"
  mode="${KCTL_SAR:-allow}"
  if [[ -n "${KCTL_SAR_ONE_TOOL:-}" ]]; then
    mode="allow"
    for t in ${KCTL_SAR_ONE_TOOL}; do
      if jq -e --arg t "$t" ".spec.resourceAttributes.name == \$t" <<<"$sar" >/dev/null 2>&1; then
        mode="${KCTL_SAR_ONE}"
      fi
    done
  fi
  case "$mode" in
    allow)
      printf "{\"apiVersion\":\"authorization.k8s.io/v1\",\"kind\":\"SubjectAccessReview\",\"status\":{\"allowed\":true,\"reason\":\"stub: allowed\"}}" ;;
    deny)
      printf "{\"apiVersion\":\"authorization.k8s.io/v1\",\"kind\":\"SubjectAccessReview\",\"status\":{\"allowed\":false,\"reason\":\"stub: denied\"}}" ;;
    err) echo "connection refused" >&2; exit 2 ;;
    malformed) printf "{\"apiVersion\":\"authorization.k8s.io/v1\",\"kind\":\"SubjectAccessReview\",\"status\":{}}" ;;
    garbage) printf "this is not json" ;;
    truegarbage) printf "{\"status\":{\"allowed\":true}} trailing" ;;
    falsegarbage) printf "{\"status\":{\"allowed\":false}} trailing" ;;
    *) echo "stub kubectl: unknown KCTL_SAR mode" >&2; exit 3 ;;
  esac
  exit 0
fi
# whoami: bearer-isolation pins — a real file, not the hub kubeconfig, no
# client credential keys, hub server/CA retained (value-anchored).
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
grep -qE "\"(token|username|password)\"[[:space:]]*:|client-certificate|client-key|\"exec\"[[:space:]]*:" "${KUBECONFIG}" 2>/dev/null
_grep_st=$?
if [[ $_grep_st -eq 0 ]]; then
  echo "stub kubectl: bearer-only kubeconfig carries client credential keys: ${KUBECONFIG}" >&2
  exit 3
elif [[ $_grep_st -gt 1 ]]; then
  echo "stub kubectl: cannot inspect the bearer-only kubeconfig (grep exit ${_grep_st}): ${KUBECONFIG}" >&2
  exit 3
fi
grep -q "\"server\": \"https://kubernaut-hub:6443\"" "${KUBECONFIG}" 2>/dev/null || {
  echo "stub kubectl: bearer-only kubeconfig lost or changed the hub server: ${KUBECONFIG}" >&2
  exit 3
}
grep -q "\"certificate-authority-data\": \"TFNWUklOR0NBLUNBLURBVEE=\"" "${KUBECONFIG}" 2>/dev/null || {
  echo "stub kubectl: bearer-only kubeconfig lost or changed the hub CA: ${KUBECONFIG}" >&2
  exit 3
}
token_ok=0
token_val=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --token)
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
  echo "stub kubectl: whoami invoked without a non-empty --token" >&2
  exit 3
}
if [[ -n "${KCTL_EXPECT_TOKEN:-}" ]]; then
  [[ "$token_val" == "$KCTL_EXPECT_TOKEN" ]] || {
    echo "stub kubectl: --token mismatch (served JWT not forwarded)" >&2
    exit 3
  }
fi
[[ "$INV" == *"-o json"* ]] || {
  echo "stub kubectl: whoami contract violated (need -o json): $INV" >&2
  exit 3
}
printf "%s\n" "$INV" >> "${KCTL_WHOAMI_LOG:-/dev/null}"
WHOAMI_NAME="${LIVE_E2E_KEYCLOAK_USERNAME:-sre-user}"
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
export CURL_EXPECT_W='\n%{http_code}'
# The hub kubeconfig: a real file with cert data, also served by the
# config-view stub (minify --flatten -o json of this file is its own shape).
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
export KCTL_SAR_LOG="$WORK/sar.log"
export KCTL_WHOAMI_LOG="$WORK/whoami.log"

b64url() { printf '%s' "$1" | jq -Rj '@base64' | tr '+/' '-_' | tr -d '='; }
make_jwt() {
  printf '%s.%s.%s' \
    "$(b64url '{"alg":"RS256","typ":"JWT"}')" \
    "$(b64url "$1")" \
    "stub-signature"
}
JWT_HEADER="$(b64url '{"alg":"RS256","typ":"JWT"}')"
JWT_OK="$(make_jwt '{"groups":["sre"],"preferred_username":"sre-user","iss":"https://keycloak:8443/realms/kubernaut-demo","aud":["kubernaut-console","kubernaut-apifrontend","k8s-api"]}')"
JWT_NOGROUP="$(make_jwt '{"groups":["some-other-group"],"preferred_username":"sre-user","iss":"https://keycloak:8443/realms/kubernaut-demo"}')"
JWT_LEGACY_SLASHED="$(make_jwt '{"groups":["/sre"],"preferred_username":"sre-user","iss":"https://keycloak:8443/realms/kubernaut-demo"}')"
JWT_STRING_GROUP="$(make_jwt '{"groups":"sre","preferred_username":"sre-user","iss":"https://keycloak:8443/realms/kubernaut-demo"}')"
JWT_TAMPERED="${JWT_HEADER}.$(b64url 'this-is-not-json').stub-signature"
JWT_ARRAY_PAYLOAD="$(make_jwt '[1,2]')"
JWT_BAD_B64="${JWT_HEADER}.!!!!not-base64!!!!.stub-signature"

token_body() { printf '{"access_token":"%s"}' "$1"; }

BODY_401='{"error":"invalid_grant"}'
BODY_NO_TOKEN='{"token_type":"Bearer"}'

KC_URL="https://keycloak:8443/realms/kubernaut-demo"
ARGS=(--hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "$KC_URL")
# e2e dummy credentials pinned in the upstream realm fixture.
SRE_ENV=(LIVE_E2E_KEYCLOAK_USERNAME="sre-user" LIVE_E2E_KEYCLOAK_PASSWORD='sre-pass-123!' LIVE_E2E_SRE_CLIENT_SECRET='e2e-apifrontend-secret')  # pre-commit:allow-sensitive — e2e dummy pinned in the upstream realm fixture
EXPECTED_STDIN_BODY='grant_type=password&client_id=kubernaut-apifrontend&client_secret=e2e-apifrontend-secret&username=sre-user&password=sre-pass-123%21'

PASS=0
FAIL=0
FAILED_NAMES=()
RUN_CASE_OK=0

stdin_log_matches() {
  [[ -f "$1" ]] || return 1
  cmp -s <(printf '%s\n' "$2") "$1"
}

# run_case <name> <expected-exit> <output-fragment>
#   [--not <forbidden-fragment>] [--stdin <credential-fragment>] [--no-sre-env]
#   -- <env assignments...> -- <args...>
run_case() {
  local name="$1" expected="$2" fragment="$3"; shift 3
  local stdin_fragment="" not_fragment=""
  while [[ "${1:-}" == "--not" || "${1:-}" == "--stdin" ]]; do
    [[ $# -ge 2 ]] || { echo "run_case ${name}: ${1} needs a fragment" >&2; exit 2; }
    if [[ "$1" == "--not" ]]; then not_fragment="$2"; else stdin_fragment="$2"; fi
    shift 2
  done
  local -a envs=("${SRE_ENV[@]}")
  if [[ "${1:-}" == "--no-sre-env" ]]; then envs=(); shift; fi
  [[ "${1:-}" == "--" ]] && shift
  # Guard: a case omitting the closing -- would otherwise spin forever
  # appending empties under set -u.
  while [[ "${1:-}" != "--" ]]; do
    envs+=("$1")
    shift
    [[ $# -ge 1 ]] || { echo "run_case ${name}: missing closing --" >&2; exit 2; }
  done
  shift
  rm -f "$STDIN_LOG" "$KCTL_CFGVIEW_LOG" "$KCTL_SAR_LOG" "$KCTL_WHOAMI_LOG"
  local out code
  # -u keeps the parent shell from leaking per-case env into cases that pin
  # the unset/empty-env failure or rely on a stub default.
  out="$(env -u LIVE_E2E_KEYCLOAK_USERNAME -u LIVE_E2E_KEYCLOAK_PASSWORD -u LIVE_E2E_SRE_CLIENT_SECRET -u KCTL_SAR -u KCTL_SAR_ONE -u KCTL_SAR_ONE_TOOL -u KCTL_WHOAMI -u KCTL_WHOAMI_OVERRIDE -u KCTL_CFGVIEW -u KCTL_EXPECT_TOKEN "${envs[@]+"${envs[@]}"}" "$SCRIPT_UNDER_TEST" "$@" 2>&1)"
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

echo "=== sre-persona preflight probe: $(basename "$SCRIPT_UNDER_TEST") ==="

# 1. Usage and env failures (never reach the credential transport).
run_case "missing-arg usage" 2 "tool-grant" -- --
run_case "usage covers env invocation (env line)" 2 "LIVE_E2E_KEYCLOAK_USERNAME=<user>" -- --
run_case "usage covers env invocation (script+flags line)" 2 "kind-verify-sre-persona.sh --hub-kubeconfig <kc> --keycloak-url <url>" -- --
run_case "unset sre env vars" 2 "tool-grant" --no-sre-env -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_SAR=allow -- "${ARGS[@]}"
run_case "empty sre env vars" 2 "tool-grant" --no-sre-env -- \
  LIVE_E2E_KEYCLOAK_USERNAME="" LIVE_E2E_KEYCLOAK_PASSWORD="" LIVE_E2E_SRE_CLIENT_SECRET="" \
  CURL_MODE=serve CURL_CODE=200 KCTL_SAR=allow -- "${ARGS[@]}"
run_case "--sre-password rejected (unknown arg)" 2 "unknown arg: --sre-password" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_SAR=allow -- \
  "${ARGS[@]}" --sre-password 'sre-pass-123!'
run_case "--sre-username rejected (unknown arg)" 2 "unknown arg: --sre-username" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_SAR=allow -- \
  "${ARGS[@]}" --sre-username "sre-user"
run_case "flag without a value" 2 "needs a value" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_SAR=allow -- \
  "${ARGS[@]}" --hub-kubeconfig

# 2. Keycloak URL shapes.
run_case "no port in keycloak URL" 1 "carries no port" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_SAR=allow -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "https://keycloak/realms/kubernaut-demo"
run_case "http scheme in keycloak URL" 1 "not https" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_SAR=allow -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "http://keycloak:8443/realms/kubernaut-demo"
run_case "empty port in keycloak URL" 1 "non-numeric or empty port" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_SAR=allow -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "https://keycloak:/realms/kubernaut-demo"
run_case "non-numeric port in keycloak URL" 1 "non-numeric or empty port" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_SAR=allow -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "https://keycloak:not-a-port/realms/kubernaut-demo"
run_case "bracketed host in keycloak URL" 1 "bracketed host" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_SAR=allow -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "https://[::1]:8443/realms/kubernaut-demo"
run_case "userinfo in keycloak URL" 1 "carries userinfo (@)" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=allow -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "https://user:secret@keycloak:8443/realms/kubernaut-demo"
run_case "no host in keycloak URL" 1 "carries no host" -- \
  CURL_MODE=serve CURL_CODE=200 KCTL_SAR=allow -- \
  --hub-kubeconfig "$WORK/kubeconfig" --keycloak-url "https://:8443/realms/kubernaut-demo"

# 3. Token endpoint failures.
run_case "curl network failure" 1 "failed (network)" -- \
  CURL_MODE=netfail KCTL_SAR=allow -- "${ARGS[@]}"
run_case "HTTP 401 realm drift" 1 "realm drift removed the persona" \
  --stdin "$EXPECTED_STDIN_BODY" -- \
  CURL_MODE=serve CURL_BODY="$BODY_401" CURL_CODE=401 KCTL_SAR=allow -- "${ARGS[@]}"
run_case "missing access_token" 1 "missing access_token" -- \
  CURL_MODE=serve CURL_BODY="$BODY_NO_TOKEN" CURL_CODE=200 KCTL_SAR=allow -- "${ARGS[@]}"

# 6. JWT decode failures — all NOT realm drift.
run_case "JWT decode error" 1 "not realm drift" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_TAMPERED")" CURL_CODE=200 KCTL_SAR=allow -- "${ARGS[@]}"
run_case "JWT payload is not an object" 1 "not realm drift" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_ARRAY_PAYLOAD")" CURL_CODE=200 KCTL_SAR=allow -- "${ARGS[@]}"
run_case "JWT payload is not base64url" 1 "not realm drift" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_BAD_B64")" CURL_CODE=200 KCTL_SAR=allow -- "${ARGS[@]}"

# 7. Group-claim failures.
run_case "missing sre group" 1 "no sre group" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_NOGROUP")" CURL_CODE=200 KCTL_SAR=allow -- "${ARGS[@]}"
run_case "legacy slashed group spelling" 1 "no sre group" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_LEGACY_SLASHED")" CURL_CODE=200 KCTL_SAR=allow -- "${ARGS[@]}"
run_case "string-typed groups claim" 1 "no sre group" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_STRING_GROUP")" CURL_CODE=200 KCTL_SAR=allow -- "${ARGS[@]}"
run_case "empty preferred_username" 1 "preferred_username claim is empty" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$(make_jwt '{"groups":["sre"],"preferred_username":"","iss":"x"}')")" CURL_CODE=200 KCTL_WHOAMI=ok KCTL_SAR=allow -- "${ARGS[@]}"
run_case "preferred_username diverges from login" 1 "does not match the login username" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$(make_jwt '{"groups":["sre"],"preferred_username":"other-user","iss":"x"}')")" CURL_CODE=200 KCTL_WHOAMI=ok KCTL_SAR=allow -- "${ARGS[@]}"

# 8. Bearer-build failure taxonomy (the build feeds whoami).
run_case "bearer build pipeline error" 1 "cannot build the bearer-only kubeconfig" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CFGVIEW=fail KCTL_SAR=allow -- "${ARGS[@]}"
run_case "bearer build pipeline error surfaces stderr" 1 "config view failed (simulated)" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CFGVIEW=fail KCTL_SAR=allow -- "${ARGS[@]}"
run_case "bearer build jq error" 1 "cannot build the bearer-only kubeconfig" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CFGVIEW=jqfail \
  KCTL_SAR=allow -- "${ARGS[@]}"
run_case "bearer build jq error surfaces parse error" 1 "parse error" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CFGVIEW=jqfail \
  KCTL_SAR=allow -- "${ARGS[@]}"
run_case "bearer build no cluster server" 1 "no cluster server" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_CFGVIEW=nocluster KCTL_SAR=allow -- "${ARGS[@]}"

# 9. Attribution (whoami) shapes and failures — whoami runs BEFORE the SAR
#    probes, so every attribution failure must leave the SAR log empty.
run_case "whoami unauthorized (upstream gap)" 1 "cannot authenticate the sre persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_WHOAMI=fail KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
if [[ $RUN_CASE_OK -eq 1 && ! -e "$KCTL_SAR_LOG" ]]; then
  PASS=$((PASS+1)); echo "PASS: whoami unauthorized: SAR probes never reached"
else
  FAIL=$((FAIL+1)); FAILED_NAMES+=("whoami unauthorized: SAR probes never reached")
  echo "FAIL: whoami unauthorized: SAR probes never reached — case ok=${RUN_CASE_OK}, sar log: $(cat "$KCTL_SAR_LOG" 2>/dev/null)"
fi
run_case "whoami tool error" 1 "whoami attribution probe errored" --not "cannot authenticate the sre persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_WHOAMI=err KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "whoami error mentioning Unauthorized (not auth-shaped)" 1 "whoami attribution probe errored" \
  --not "cannot authenticate the sre persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_WHOAMI=errcapsword KCTL_SAR=allow \
  KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "whoami admin shadow (attribution failure)" 1 "not positively attributable to the sre persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_WHOAMI=admin KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
if [[ $RUN_CASE_OK -eq 1 && ! -e "$KCTL_SAR_LOG" ]]; then
  PASS=$((PASS+1)); echo "PASS: attribution failure: SAR probes never reached"
else
  FAIL=$((FAIL+1)); FAILED_NAMES+=("attribution failure: SAR probes never reached")
  echo "FAIL: attribution failure: SAR probes never reached — case ok=${RUN_CASE_OK}, sar log: $(cat "$KCTL_SAR_LOG" 2>/dev/null)"
fi
run_case "whoami wrong user (attribution failure)" 1 "not positively attributable to the sre persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_WHOAMI=wronguser KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "whoami empty username" 1 "not positively attributable to the sre persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_WHOAMI=emptyusername KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "whoami no username" 1 "carries no username" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_WHOAMI=nousername KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "whoami multi-segment colon prefix rejected" 1 "not positively attributable to the sre persona" -- \
  KCTL_WHOAMI=override KCTL_WHOAMI_OVERRIDE="system:serviceaccount:kube-system:sre-user" \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 \
  KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "whoami mixed-separator prefix rejected" 1 "not positively attributable to the sre persona" -- \
  KCTL_WHOAMI=override KCTL_WHOAMI_OVERRIDE="oidc:realm/sre-user" \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 \
  KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "whoami empty colon prefix rejected" 1 "not positively attributable to the sre persona" -- \
  KCTL_WHOAMI=override KCTL_WHOAMI_OVERRIDE=":sre-user" \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 \
  KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "whoami empty slash prefix rejected" 1 "not positively attributable to the sre persona" -- \
  KCTL_WHOAMI=override KCTL_WHOAMI_OVERRIDE="/sre-user" \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 \
  KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "whoami prefixed identity accepted" 0 "holds all ${TOOL_COUNT} consumed tool grants" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_WHOAMI=prefixed KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "whoami slashed identity accepted" 0 "holds all ${TOOL_COUNT} consumed tool grants" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_WHOAMI=slashed KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "metachar persona name accepted" 0 "holds all ${TOOL_COUNT} consumed tool grants" -- \
  LIVE_E2E_KEYCLOAK_USERNAME="sre-*user" KCTL_WHOAMI=ok CURL_MODE=serve CURL_BODY="$(token_body "$(make_jwt '{"groups":["sre"],"preferred_username":"sre-*user","iss":"x"}')")" CURL_CODE=200 \
  KCTL_SAR=allow KCTL_EXPECT_TOKEN="$(make_jwt '{"groups":["sre"],"preferred_username":"sre-*user","iss":"x"}')" -- "${ARGS[@]}"
run_case "metachar persona glob-near-miss rejected" 1 "not positively attributable to the sre persona" -- \
  LIVE_E2E_KEYCLOAK_USERNAME="sre-*user" KCTL_WHOAMI=override KCTL_WHOAMI_OVERRIDE="sre-XYZuser" \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 \
  KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "metachar prefix-arm near-miss rejected" 1 "not positively attributable to the sre persona" -- \
  LIVE_E2E_KEYCLOAK_USERNAME="sre-*user" KCTL_WHOAMI=override KCTL_WHOAMI_OVERRIDE="keycloak:sre-XYZuser" \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 \
  KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 10. The SAR tool-loop cells.
run_case "all granted (happy path)" 0 "holds all ${TOOL_COUNT} consumed tool grants — attributed as sre-user" \
  --stdin "$EXPECTED_STDIN_BODY" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "one tool denied (named)" 1 "denied 1 of ${TOOL_COUNT} consumed tools: kubernaut_get_approval_request" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=allow \
  KCTL_SAR_ONE=deny KCTL_SAR_ONE_TOOL=kubernaut_get_approval_request KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "denial carries the upstream re-file pointer" 1 "re-filing against kubernaut#1869 / kubernaut-operator#278" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=allow \
  KCTL_SAR_ONE=deny KCTL_SAR_ONE_TOOL=kubernaut_get_approval_request KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "two tools denied (report-all)" 1 "denied 2 of ${TOOL_COUNT} consumed tools: kubernaut_investigate kubernaut_get_approval_request" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=allow \
  KCTL_SAR_ONE=deny KCTL_SAR_ONE_TOOL="kubernaut_investigate kubernaut_get_approval_request" KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "loop continues past a denial" 1 "denied 1 of ${TOOL_COUNT} consumed tools" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=allow \
  KCTL_SAR_ONE=deny KCTL_SAR_ONE_TOOL=kubernaut_investigate KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
SAR_INVOCATIONS="$(grep -c '"kind":"SubjectAccessReview"' "$KCTL_SAR_LOG" 2>/dev/null)" || true
SAR_INVOCATIONS="${SAR_INVOCATIONS:-0}"
if [[ $RUN_CASE_OK -eq 1 && "$SAR_INVOCATIONS" -eq "$TOOL_COUNT" ]]; then
  PASS=$((PASS+1)); echo "PASS: all ${TOOL_COUNT} tools probed despite the early denial"
else
  FAIL=$((FAIL+1)); FAILED_NAMES+=("all ${TOOL_COUNT} tools probed despite the early denial")
  echo "FAIL: all ${TOOL_COUNT} tools probed despite the early denial — case ok=${RUN_CASE_OK}, SAR invocations: ${SAR_INVOCATIONS}"
fi
run_case "SAR tool error" 1 "SubjectAccessReview create for kubernaut_investigate errored" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=err KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "SAR error surfaces stderr" 1 "stderr: 'connection refused'" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=err KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "SAR malformed response" 1 "carries no boolean status.allowed" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=malformed KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "SAR non-JSON response" 1 "carries no boolean status.allowed" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=garbage KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
# CodeRabbit's exact input: partial output + trailing garbage must be
# rejected on jq's exit status, never accepted as the emitted value.
run_case "SAR true-with-trailing-garbage rejected" 1 "or failed to parse" --not "granted for the sre persona" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=truegarbage KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
run_case "SAR false-with-trailing-garbage rejected as malformed" 1 "or failed to parse" --not "denied 1 of" -- \
  CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=falsegarbage KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"

# 11. Encoding survival: newlines and special characters (jq -Rsr slurps).
{
  SRE_ENV=(LIVE_E2E_KEYCLOAK_USERNAME="sre-user" LIVE_E2E_KEYCLOAK_PASSWORD=$'sre-pass\nsecond-line\n' LIVE_E2E_SRE_CLIENT_SECRET='e2e-apifrontend-secret')  # pre-commit:allow-sensitive — e2e dummy pinned in the upstream realm fixture
  EXPECTED_STDIN_BODY='grant_type=password&client_id=kubernaut-apifrontend&client_secret=e2e-apifrontend-secret&username=sre-user&password=sre-pass%0Asecond-line%0A'
  run_case "newline-bearing password (embedded + trailing)" 0 "holds all ${TOOL_COUNT} consumed tool grants" \
    --stdin "$EXPECTED_STDIN_BODY" -- \
    CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
  SRE_ENV=(LIVE_E2E_KEYCLOAK_USERNAME="sre-user" LIVE_E2E_KEYCLOAK_PASSWORD='sre-pass-123!' LIVE_E2E_SRE_CLIENT_SECRET='e2e+secret&')  # pre-commit:allow-sensitive — encode probe, not a real secret
  EXPECTED_STDIN_BODY='grant_type=password&client_id=kubernaut-apifrontend&client_secret=e2e%2Bsecret%26&username=sre-user&password=sre-pass-123%21'
  run_case "special-char client secret (stdin encode)" 0 "holds all ${TOOL_COUNT} consumed tool grants" \
    --stdin "$EXPECTED_STDIN_BODY" -- \
    CURL_MODE=serve CURL_BODY="$(token_body "$JWT_OK")" CURL_CODE=200 KCTL_SAR=allow KCTL_EXPECT_TOKEN="$JWT_OK" -- "${ARGS[@]}"
  SRE_ENV=(LIVE_E2E_KEYCLOAK_USERNAME="sre-user" LIVE_E2E_KEYCLOAK_PASSWORD='sre-pass-123!' LIVE_E2E_SRE_CLIENT_SECRET='e2e-apifrontend-secret')  # pre-commit:allow-sensitive — e2e dummy pinned in the upstream realm fixture
  EXPECTED_STDIN_BODY='grant_type=password&client_id=kubernaut-apifrontend&client_secret=e2e-apifrontend-secret&username=sre-user&password=sre-pass-123%21'
}

# 12. Harness self-tests: the stdin matcher is byte-exact (rejects trailing
#     garbage and extra trailing newlines).
printf '%s' "${EXPECTED_STDIN_BODY}&extra=trailing-garbage" > "$STDIN_LOG"
if stdin_log_matches "$STDIN_LOG" "$EXPECTED_STDIN_BODY"; then
  FAIL=$((FAIL+1)); FAILED_NAMES+=("stdin exact-match self-test")
  echo "FAIL: stdin exact-match self-test — garbage-bearing log was ACCEPTED (match is not exact)"
else
  PASS=$((PASS+1)); echo "PASS: stdin exact-match self-test: garbage-bearing log rejected"
fi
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
