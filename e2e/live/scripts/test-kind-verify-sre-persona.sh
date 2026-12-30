#!/usr/bin/env bash
# #489 sre-persona preflight smoke harness: direct-grant client, stdin body,
# SAR-based tool loop, fail-closed on denial and tool error. The deep failure
# taxonomy lives in kind-verify-sre-persona.test.sh; this keeps the main flow
# green. Runs cluster-free against stubbed curl/kubectl (real jq).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# The consumed-tool list and every count derive from the script itself —
# no duplicated list to drift.
mapfile -t REQUIRED_TOOLS < <("${SCRIPT_DIR}"/kind-verify-sre-persona.sh --list-tools)
TOOL_COUNT="${#REQUIRED_TOOLS[@]}"
[[ "$TOOL_COUNT" -ge 12 ]] || fail "--list-tools returned only ${TOOL_COUNT} tools"

jwt_payload='{"groups":["sre"],"preferred_username":"sre user+&","aud":["kubernaut-console","kubernaut-apifrontend","k8s-api"]}'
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

# kubectl stub: whoami answers the persona; tool grants answer via
# SubjectAccessReview creation — stdin carries the SAR spec, the per-tool
# answer directory decides allowed true/false, a missing answer is a tool
# error. The deep failure taxonomy lives in the sibling probe suite.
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
if [[ "\$*" == *"create"* && "\$*" == *"-f -"* ]]; then
  sar="\$(cat)"
  tool="\$(jq -er '.spec.resourceAttributes.name // empty' <<<"\$sar")" || exit 2
  printf '%s\n' "\$sar" >>"${WORK}/sar-log.jsonl"
  if [[ -f "${WORK}/sar-answers/\${tool}" ]]; then
    allowed="\$(cat "${WORK}/sar-answers/\${tool}")"
    printf '{"apiVersion":"authorization.k8s.io/v1","kind":"SubjectAccessReview","spec":%s,"status":{"allowed":%s,"reason":"stub"}}' "\$sar" "\$allowed"
    exit 0
  fi
  echo "stub kubectl: no SAR answer for \${tool}" >&2
  exit 1
fi
echo "stub kubectl: unexpected invocation" >&2
exit 1
EOF
chmod +x "${WORK}/bin/curl" "${WORK}/bin/kubectl"
mkdir -p "${WORK}/sar-answers"
for t in "${REQUIRED_TOOLS[@]}"; do
  echo true >"${WORK}/sar-answers/${t}"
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

# whoami carries --token and the SAR shape is the backend's contract:
# user/groups from the JWT, use kubernaut.ai/tools/<name>, -o json on the
# create. Every logged SAR line is shape-checked and every tool probed.
KUBECTL_ARGV="$(cat "${WORK}/kubectl-argv.txt")"
grep -q -- '--token=' <<<"$KUBECTL_ARGV" || fail "whoami invoked without --token: ${KUBECTL_ARGV}"
SAR_COUNT="$(grep -c 'create -o json -f -' <<<"$KUBECTL_ARGV")"
[[ "$SAR_COUNT" -eq "$TOOL_COUNT" ]] || fail "expected ${TOOL_COUNT} SubjectAccessReview creates, got ${SAR_COUNT}"
SHAPE_ERRORS="$(jq -r 'select(.spec.resourceAttributes.verb != "use" or .spec.resourceAttributes.group != "kubernaut.ai" or .spec.resourceAttributes.resource != "tools") | .spec.resourceAttributes.name' "${WORK}/sar-log.jsonl" 2>/dev/null)"
[[ -z "$SHAPE_ERRORS" ]] || fail "SAR probes with wrong resourceAttributes: ${SHAPE_ERRORS}"
DISTINCT="$(jq -r '.spec.resourceAttributes.name' "${WORK}/sar-log.jsonl" | sort -u | wc -l | tr -d ' ')"
[[ "$DISTINCT" -eq "$TOOL_COUNT" ]] || fail "expected ${TOOL_COUNT} distinct tools probed, got ${DISTINCT}"
for t in $(jq -r '.spec.resourceAttributes.name' "${WORK}/sar-log.jsonl"); do
  [[ " ${REQUIRED_TOOLS[*]} " == *" ${t} "* ]] || fail "SAR probed a tool outside the consumed list: ${t}"
done
SAR_LOG="$(cat "${WORK}/sar-log.jsonl")"
grep -q '"name":"kubernaut_get_approval_request"' <<<"$SAR_LOG" \
  || fail "SAR probe is not the backend's tools shape: ${SAR_LOG}"
grep -q '"user":"sre user+&"' <<<"$SAR_LOG" \
  || fail "SAR identity does not carry the JWT username: ${SAR_LOG}"
grep -q '"groups":\["sre"\]' <<<"$SAR_LOG" \
  || fail "SAR identity does not carry the JWT groups: ${SAR_LOG}"
grep -q "holds all ${TOOL_COUNT} consumed tool grants — attributed as sre user+&" "${WORK}/stdout.txt" \
  || fail "happy path did not reach the attributed all-granted verdict: $(cat "${WORK}/stdout.txt")"

echo false >"${WORK}/sar-answers/kubernaut_get_approval_request"
if run_script 'e2e-apifrontend-secret'; then fail "a denied tool passed the preflight"; fi
grep -q "denied 1 of ${TOOL_COUNT} consumed tools: kubernaut_get_approval_request" "${WORK}/stderr.txt" \
  || fail "tool denial reported the wrong failure: $(cat "${WORK}/stderr.txt")"

echo false >"${WORK}/sar-answers/kubernaut_approve"
if run_script 'e2e-apifrontend-secret'; then fail "a denied tool passed the preflight"; fi
grep -q "denied 2 of ${TOOL_COUNT} consumed tools: kubernaut_get_approval_request kubernaut_approve" "${WORK}/stderr.txt" \
  || fail "the report-all loop did not collect both denials: $(cat "${WORK}/stderr.txt")"
grep -q 'kubernaut_complete_no_action granted' "${WORK}/stdout.txt" \
  || fail "the loop stopped before the tool after the denial: $(cat "${WORK}/stdout.txt")"
echo true >"${WORK}/sar-answers/kubernaut_get_approval_request"
echo true >"${WORK}/sar-answers/kubernaut_approve"

rm -f "${WORK}/sar-answers/kubernaut_investigate"
if run_script 'e2e-apifrontend-secret'; then fail "an SAR tool error passed the preflight"; fi
grep -q 'SubjectAccessReview create for kubernaut_investigate errored' "${WORK}/stderr.txt" \
  || fail "SAR error reported the wrong failure: $(cat "${WORK}/stderr.txt")"
echo true >"${WORK}/sar-answers/kubernaut_investigate"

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
