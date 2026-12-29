#!/usr/bin/env bash
# #489 sre-persona preflight smoke harness: direct-grant client, stdin body,
# all-tools loop, fail-closed on denial and tool error. The deep failure
# taxonomy lives in kind-verify-sre-persona.test.sh; this keeps the main
# flow green. Runs cluster-free against stubbed curl/kubectl (real jq).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

jwt_payload='{"groups":["sre"],"aud":["kubernaut-console","kubernaut-apifrontend"]}'
b64() { printf '%s' "$1" | jq -Rj @base64 | tr '/+' '_-' | tr -d '='; }
ACCESS_TOKEN="$(b64 '{"alg":"none"}').$(b64 "${jwt_payload}").sig"

mkdir -p "${WORK}/bin"

cat >"${WORK}/bin/curl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >"${WORK}/curl-argv.txt"
cat >"${WORK}/curl-stdin.txt"
printf '%s\n{"access_token":"${ACCESS_TOKEN}"}\n200' ''
exit 0
EOF

# can-i answers come from a per-tool answer directory; yes/exit 0, no/exit 1.
# The exit-code-parsing discrimination lives in the sibling probe suite.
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
mkdir -p "${WORK}/can-i-answers"
for t in kubernaut_investigate kubernaut_investigate_alert kubernaut_discover_workflows \
         kubernaut_select_workflow kubernaut_present_decision kubernaut_get_approval_request \
         kubernaut_approve kubernaut_complete_no_action kubernaut_list_workflows kubernaut_get_workflow kubernaut_remediate kubernaut_watch; do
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

run_script 'e2e-apifrontend-secret' || fail "preflight failed on the happy path:
$(cat "${WORK}/stderr.txt")"

BODY="$(cat "${WORK}/curl-stdin.txt")"
ARGV="$(cat "${WORK}/curl-argv.txt")"

grep -q 'client_id=kubernaut-apifrontend' <<<"$BODY" || fail "token request does not use the direct-grant client: ${BODY}"
grep -q 'client_secret=e2e-apifrontend-secret' <<<"$BODY" || fail "token request carries no client_secret: ${BODY}"

# No credential on curl's argv, in either spelling (encoded or raw).
grep -q -- '--data @-' <<<"$ARGV" || fail "curl does not read the body from stdin: ${ARGV}"
grep -q 'e2e-apifrontend-secret' <<<"$ARGV" && fail "client secret leaked to curl's argv"
grep -q 'sre%20user' <<<"$ARGV" && fail "username leaked to curl's argv (encoded)"
grep -q 'pass%20word' <<<"$ARGV" && fail "password leaked to curl's argv (encoded)"
grep -q -- 'sre user+&' <<<"$ARGV" && fail "username leaked to curl's argv (raw)"
grep -q -- 'pass word+&' <<<"$ARGV" && fail "password leaked to curl's argv (raw)"

grep -q 'username=sre%20user%2B%26' <<<"$BODY" || fail "username not URL-encoded in the body: ${BODY}"
grep -q 'password=pass%20word%2B%26' <<<"$BODY" || fail "password not URL-encoded in the body: ${BODY}"

# --token on every invocation (11 can-i + whoami), resourceName-scoped SAR form.
KUBECTL_ARGV="$(cat "${WORK}/kubectl-argv.txt")"
CANI_INVOCATIONS="$(grep -c -- '--token=' <<<"$KUBECTL_ARGV")"
[[ "$CANI_INVOCATIONS" -ge 13 ]] || fail "invocations without --token (12 can-i + whoami = 13+ must all carry it): ${KUBECTL_ARGV}"
grep -q 'auth can-i use tools.kubernaut.ai/kubernaut_get_approval_request' <<<"$KUBECTL_ARGV" \
  || fail "can-i probe is not the resourceName-scoped tool check: ${KUBECTL_ARGV}"
grep -q 'auth can-i use tools.kubernaut.ai/kubernaut_investigate_alert' <<<"$KUBECTL_ARGV" \
  || fail "can-i probe missed a consumed tool (kubernaut_investigate_alert): ${KUBECTL_ARGV}"
grep -q "holds all 12 consumed tool grants — attributed as sre user+&" "${WORK}/stdout.txt" \
  || fail "happy path did not reach the attributed all-granted verdict: $(cat "${WORK}/stdout.txt")"

echo no >"${WORK}/can-i-answers/kubernaut_get_approval_request"
if run_script 'e2e-apifrontend-secret'; then fail "a denied tool passed the preflight"; fi
grep -q 'denied 1 of 12 consumed tools: kubernaut_get_approval_request' "${WORK}/stderr.txt" \
  || fail "tool denial reported the wrong failure: $(cat "${WORK}/stderr.txt")"

echo no >"${WORK}/can-i-answers/kubernaut_approve"
if run_script 'e2e-apifrontend-secret'; then fail "a denied tool passed the preflight"; fi
grep -q 'denied 2 of 12 consumed tools: kubernaut_get_approval_request kubernaut_approve' "${WORK}/stderr.txt" \
  || fail "the report-all loop did not collect both denials: $(cat "${WORK}/stderr.txt")"
grep -q 'kubernaut_complete_no_action granted' "${WORK}/stdout.txt" \
  || fail "the loop stopped before the tool after the denial: $(cat "${WORK}/stdout.txt")"
echo yes >"${WORK}/can-i-answers/kubernaut_get_approval_request"
echo yes >"${WORK}/can-i-answers/kubernaut_approve"

rm -f "${WORK}/can-i-answers/kubernaut_investigate"
if run_script 'e2e-apifrontend-secret'; then fail "can-i error passed the preflight"; fi
grep -q 'can-i probe for kubernaut_investigate errored' "${WORK}/stderr.txt" \
  || fail "can-i error reported the wrong failure: $(cat "${WORK}/stderr.txt")"
echo yes >"${WORK}/can-i-answers/kubernaut_investigate"

cat >"${WORK}/bin/curl" <<EOF
#!/usr/bin/env bash
cat >/dev/null
printf '%s\n{"error":"unauthorized_client"}\n401' ''
exit 0
EOF
chmod +x "${WORK}/bin/curl"
if run_script 'e2e-apifrontend-secret'; then fail "a 401 passed the preflight"; fi
grep -q 'could not authenticate (HTTP 401, body: {"error":"unauthorized_client"})' "${WORK}/stderr.txt" || fail "401 reported the wrong failure: $(cat "${WORK}/stderr.txt")"

if run_script ''; then fail "a missing client secret passed the preflight"; fi
grep -q 'Usage:' "${WORK}/stdout.txt" || fail "missing secret did not fail with usage: $(cat "${WORK}/stdout.txt")"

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
