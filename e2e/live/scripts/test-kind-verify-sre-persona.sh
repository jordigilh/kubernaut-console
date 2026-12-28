#!/usr/bin/env bash
# Regression test for kind-verify-sre-persona.sh's token grant + tool-grant
# assertions, run cluster-free against stubbed curl/kubectl (real jq) per
# the test-deploy-mock-llm.sh convention; wired into ci.yml's
# live-lane-scripts job.
#
# #489: the preflight must password-grant as the realm's direct-grant
# client kubernaut-apifrontend with the secret in the #437 stdin body,
# probe every consumed tool via can-i (stdout yes/no is the contract), and
# stay fail-closed on every tool error and on any partial denial.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# A JWT whose payload carries the sre group and the fixture's audience
# shape (aud: kubernaut-console + kubernaut-apifrontend — the
# apifrontend-audience scope keeps both in aud after the client switch).
jwt_payload='{"groups":["sre"],"aud":["kubernaut-console","kubernaut-apifrontend"]}'
b64() { printf '%s' "$1" | jq -Rj @base64 | tr '/+' '_-' | tr -d '='; }
ACCESS_TOKEN="$(b64 '{"alg":"none"}').$(b64 "${jwt_payload}").sig"

mkdir -p "${WORK}/bin"

# curl stub: captures its argv AND stdin body, then answers like the real
# invocation (-o - -w '\n%{http_code}').
cat >"${WORK}/bin/curl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >"${WORK}/curl-argv.txt"
cat >"${WORK}/curl-stdin.txt"
printf '%s\n{"access_token":"${ACCESS_TOKEN}"}\n200' ''
exit 0
EOF

# kubectl stub: serves the build (config view: hub admin kubeconfig JSON
# with cert data — the credential the script must strip), the whoami
# attribution (persona JSON), and the can-i answers from a per-tool
# answer DIRECTORY keyed by tool name, mimicking the real contract —
# stdout "yes"/exit 0, stdout "no"/exit 1. NOTE: the yes/no exit codes
# intentionally coincide with the stdout answers here; the discrimination
# against exit-code-dependent parsing lives in the sibling probe suite
# (kind-verify-sre-persona.test.sh: --token forwarding, bearer isolation,
# empty/err stub modes whose stdout and exit code diverge). This smoke
# harness only keeps the main flow green.
cat >"${WORK}/bin/kubectl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"${WORK}/kubectl-argv.txt"
if [[ "\$*" == *"config view"* ]]; then
  printf '%s\n' '{"apiVersion":"v1","kind":"Config","clusters":[{"name":"hub","cluster":{"server":"https://127.0.0.1:6443","certificate-authority-data":"WFla"}}],"contexts":[{"name":"hub","context":{"cluster":"hub","user":"kubernetes-admin"}}],"current-context":"hub","users":[{"name":"kubernetes-admin","user":{"client-certificate-data":"WFla","client-key-data":"WFla"}}]}'
  exit 0
fi
if [[ "\$*" == *"auth whoami"* ]]; then
  printf '%s\n' '{"status":{"userInfo":{"username":"sre user+&","groups":["system:authenticated","sre"]}}}'
  exit 0
fi
if [[ "\$*" == *"auth can-i"* ]]; then
  tool_name=""
  prev=""
  for a in "\$@"; do
    if [[ "\$prev" == "use" ]]; then tool_name="\${a##*/}"; fi
    prev="\$a"
  done
  if [[ -n "\$tool_name" && -f "${WORK}/can-i-answers/\${tool_name}" ]]; then
    answer="\$(cat "${WORK}/can-i-answers/\${tool_name}")"
    printf '%s\n' "\$answer"
    [[ "\$answer" == yes ]] && exit 0
    exit 1
  fi
fi
echo "stub kubectl: no answer file" >&2
exit 1
EOF
chmod +x "${WORK}/bin/curl" "${WORK}/bin/kubectl"
# Default: every consumed tool granted.
mkdir -p "${WORK}/can-i-answers"
for t in kubernaut_investigate kubernaut_investigate_alert kubernaut_discover_workflows \
         kubernaut_select_workflow kubernaut_present_decision kubernaut_get_approval_request \
         kubernaut_approve kubernaut_complete_no_action kubernaut_list_workflows kubernaut_get_workflow kubernaut_remediate; do
  echo yes >"${WORK}/can-i-answers/${t}"
done

run_script() {
  PATH="${WORK}/bin:$PATH" \
  LIVE_E2E_KEYCLOAK_USERNAME='sre user+&' \
  LIVE_E2E_KEYCLOAK_PASSWORD='pass word+&' \
  LIVE_E2E_SRE_CLIENT_SECRET="$1" \
    bash "${SCRIPT_DIR}/kind-verify-sre-persona.sh" \
      --hub-kubeconfig /dev/null \
      --keycloak-url https://keycloak:8443/realms/kubernaut-demo \
      >"${WORK}/stdout.txt" 2>"${WORK}/stderr.txt"
}

echo "==> happy path: direct-grant client, stdin body, all tools granted"
run_script 'e2e-apifrontend-secret' || fail "preflight failed on the happy path:
$(cat "${WORK}/stderr.txt")"

BODY="$(cat "${WORK}/curl-stdin.txt")"
ARGV="$(cat "${WORK}/curl-argv.txt")"

# #459 guard: the grant rides the direct-grant client with its secret in
# the stdin body.
grep -q 'client_id=kubernaut-apifrontend' <<<"$BODY" || fail "token request does not use the direct-grant client: ${BODY}"
grep -q 'client_secret=e2e-apifrontend-secret' <<<"$BODY" || fail "token request carries no client_secret: ${BODY}"

# #437 stdin guard: credentials and secret never appear on curl's argv —
# in BOTH spellings: the URL-encoded forms (a --data argv regression) and
# the RAW forms (a --user or unencoded --data leak would carry them
# verbatim; the client secret's raw and encoded spellings coincide, so it
# carries a single check).
grep -q -- '--data @-' <<<"$ARGV" || fail "curl does not read the body from stdin: ${ARGV}"
grep -q 'e2e-apifrontend-secret' <<<"$ARGV" && fail "client secret leaked to curl's argv"
grep -q 'sre%20user' <<<"$ARGV" && fail "username leaked to curl's argv (encoded)"
grep -q 'pass%20word' <<<"$ARGV" && fail "password leaked to curl's argv (encoded)"
grep -q -- 'sre user+&' <<<"$ARGV" && fail "username leaked to curl's argv (raw)"
grep -q -- 'pass word+&' <<<"$ARGV" && fail "password leaked to curl's argv (raw)"

# URI-encoding guard: special characters in the credentials survive the
# stdin jq encode (sre user+& -> sre%20user%2B%26).
grep -q 'username=sre%20user%2B%26' <<<"$BODY" || fail "username not URL-encoded in the body: ${BODY}"
grep -q 'password=pass%20word%2B%26' <<<"$BODY" || fail "password not URL-encoded in the body: ${BODY}"

# kubectl guard: the short-lived token rides --token on every can-i and
# whoami invocation (a regression dropping --token would silently ride the
# kubeconfig credential path instead), every consumed tool is probed with
# the resourceName-scoped SAR form, and the attributed verdict ends the
# preflight successfully.
KUBECTL_ARGV="$(cat "${WORK}/kubectl-argv.txt")"
CANI_INVOCATIONS="$(grep -c -- '--token=' <<<"$KUBECTL_ARGV")"
[[ "$CANI_INVOCATIONS" -ge 12 ]] || fail "invocations without --token (11 can-i + whoami = 12+ must all carry it): ${KUBECTL_ARGV}"
grep -q 'auth can-i use tools.kubernaut.ai/kubernaut_get_approval_request' <<<"$KUBECTL_ARGV" \
  || fail "can-i probe is not the resourceName-scoped tool check: ${KUBECTL_ARGV}"
grep -q 'auth can-i use tools.kubernaut.ai/kubernaut_investigate_alert' <<<"$KUBECTL_ARGV" \
  || fail "can-i probe missed a consumed tool (kubernaut_investigate_alert): ${KUBECTL_ARGV}"
grep -q "holds all 11 consumed tool grants — attributed as sre user+&" "${WORK}/stdout.txt" \
  || fail "happy path did not reach the attributed all-granted verdict: $(cat "${WORK}/stdout.txt")"

echo "==> tool denial: one tool answers no -> preflight fails naming the tool"
echo no >"${WORK}/can-i-answers/kubernaut_get_approval_request"
if run_script 'e2e-apifrontend-secret'; then fail "a denied tool passed the preflight"; fi
grep -q 'denied 1 of 11 consumed tools: kubernaut_get_approval_request' "${WORK}/stderr.txt" \
  || fail "tool denial reported the wrong failure: $(cat "${WORK}/stderr.txt")"

echo "==> loop continuation: tool N denied, tool N+1 still probed"
echo no >"${WORK}/can-i-answers/kubernaut_approve"
if run_script 'e2e-apifrontend-secret'; then fail "a denied tool passed the preflight"; fi
grep -q 'denied 2 of 11 consumed tools: kubernaut_get_approval_request kubernaut_approve' "${WORK}/stderr.txt" \
  || fail "the report-all loop did not collect both denials: $(cat "${WORK}/stderr.txt")"
grep -q 'kubernaut_complete_no_action granted' "${WORK}/stdout.txt" \
  || fail "the loop stopped before the tool after the denial: $(cat "${WORK}/stdout.txt")"
# Restore the granted answer for later cases.
echo yes >"${WORK}/can-i-answers/kubernaut_get_approval_request"
echo yes >"${WORK}/can-i-answers/kubernaut_approve"

echo "==> can-i tool error: missing answer file -> preflight fails, never a silent pass"
rm -f "${WORK}/can-i-answers/kubernaut_investigate"
if run_script 'e2e-apifrontend-secret'; then fail "can-i error passed the preflight"; fi
grep -q 'can-i probe for kubernaut_investigate errored' "${WORK}/stderr.txt" \
  || fail "can-i error reported the wrong failure: $(cat "${WORK}/stderr.txt")"
echo yes >"${WORK}/can-i-answers/kubernaut_investigate"

echo "==> 401 from the token endpoint -> fail-closed, reported as auth failure"
cat >"${WORK}/bin/curl" <<EOF
#!/usr/bin/env bash
cat >/dev/null
printf '%s\n{"error":"unauthorized_client"}\n401' ''
exit 0
EOF
chmod +x "${WORK}/bin/curl"
if run_script 'e2e-apifrontend-secret'; then fail "a 401 passed the preflight"; fi
grep -q 'could not authenticate (HTTP 401)' "${WORK}/stderr.txt" || fail "401 reported the wrong failure: $(cat "${WORK}/stderr.txt")"

echo "==> missing client secret env -> usage failure (fail-closed)"
if run_script ''; then fail "a missing client secret passed the preflight"; fi
grep -q 'Usage:' "${WORK}/stdout.txt" || fail "missing secret did not fail with usage: $(cat "${WORK}/stdout.txt")"

echo "==> token without the sre group -> fail-closed realm-drift message"
cat >"${WORK}/bin/curl" <<EOF
#!/usr/bin/env bash
cat >/dev/null
printf '%s\n{"access_token":"$(b64 '{"alg":"none"}').$(b64 '{"groups":["/sre"]}').sig"}\n200' ''
exit 0
EOF
chmod +x "${WORK}/bin/curl"
if run_script 'e2e-apifrontend-secret'; then fail "a groupless token passed the preflight"; fi
grep -q 'no sre group' "${WORK}/stderr.txt" || fail "missing group reported the wrong failure: $(cat "${WORK}/stderr.txt")"

echo "PASS: kind-verify-sre-persona.sh grant + tool-assertion smoke"
