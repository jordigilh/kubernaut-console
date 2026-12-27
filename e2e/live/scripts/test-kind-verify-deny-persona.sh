#!/usr/bin/env bash
# Regression test for kind-verify-deny-persona.sh's token grant + refusal
# assertions, run cluster-free against stubbed curl/kubectl (real jq) per
# the test-deploy-mock-llm.sh convention; wired into ci.yml's
# live-lane-scripts job.
#
# #459: the preflight must password-grant as the realm's direct-grant
# client kubernaut-apifrontend (the console client has directAccessGrants
# disabled by design — a grant as kubernaut-console is a 401 on every
# run), and the client secret must ride the #437 stdin body, never argv.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# A JWT whose payload carries the reader group and the fixture's audience
# shape (aud: kubernaut-console + kubernaut-apifrontend — the
# apifrontend-audience scope keeps both in aud after the client switch).
jwt_payload='{"groups":["console-remediation-reader"],"aud":["kubernaut-console","kubernaut-apifrontend"]}'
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
# attribution (persona JSON), and the can-i tri-state from the answer
# file, mimicking the real contract — stdout "yes"/exit 0, stdout
# "no"/exit 1 (the script reads stdout, not the exit code, but the stub
# must not mask a regression to exit-code-dependent parsing), error →
# stderr + exit 1. Full isolation/attribution pins live in the sibling
# suite (kind-verify-deny-persona.test.sh); this smoke harness only
# keeps the main flow green.
cat >"${WORK}/bin/kubectl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"${WORK}/kubectl-argv.txt"
if [[ "\$*" == *"config view"* ]]; then
  printf '%s\n' '{"apiVersion":"v1","kind":"Config","clusters":[{"name":"hub","cluster":{"server":"https://127.0.0.1:6443","certificate-authority-data":"WFla"}}],"contexts":[{"name":"hub","context":{"cluster":"hub","user":"kubernetes-admin"}}],"current-context":"hub","users":[{"name":"kubernetes-admin","user":{"client-certificate-data":"WFla","client-key-data":"WFla"}}]}'
  exit 0
fi
if [[ "\$*" == *"auth whoami"* ]]; then
  printf '%s\n' '{"status":{"userInfo":{"username":"reader user+&","groups":["system:authenticated","console-remediation-reader"]}}}'
  exit 0
fi
if [[ -f "${WORK}/can-i-answer.txt" ]]; then
  answer="\$(cat "${WORK}/can-i-answer.txt")"
  printf '%s\n' "\$answer"
  [[ "\$answer" == yes ]] && exit 0
  exit 1
fi
echo "stub kubectl: no answer file" >&2
exit 1
EOF
chmod +x "${WORK}/bin/curl" "${WORK}/bin/kubectl"
echo no >"${WORK}/can-i-answer.txt"

run_script() {
  PATH="${WORK}/bin:$PATH" \
  LIVE_E2E_DENY_USERNAME='reader user+&' \
  LIVE_E2E_DENY_PASSWORD='pass word+&' \
  LIVE_E2E_DENY_CLIENT_SECRET="$1" \
    bash "${SCRIPT_DIR}/kind-verify-deny-persona.sh" \
      --hub-kubeconfig /dev/null \
      --keycloak-url https://keycloak:8443/realms/kubernaut-demo \
      >"${WORK}/stdout.txt" 2>"${WORK}/stderr.txt"
}

echo "==> happy path: direct-grant client, stdin body, reader refusal"
run_script 'e2e-apifrontend-secret' || fail "preflight failed on the happy path:
$(cat "${WORK}/stderr.txt")"

BODY="$(cat "${WORK}/curl-stdin.txt")"
ARGV="$(cat "${WORK}/curl-argv.txt")"

# #459 guard: the grant rides the direct-grant client with its secret in
# the stdin body. Pre-fix this cell is RED (client_id=kubernaut-console).
grep -q 'client_id=kubernaut-apifrontend' <<<"$BODY" || fail "token request does not use the direct-grant client: ${BODY}"
grep -q 'client_secret=e2e-apifrontend-secret' <<<"$BODY" || fail "token request carries no client_secret: ${BODY}"

# #437 stdin guard: credentials and secret never appear on curl's argv.
grep -q -- '--data @-' <<<"$ARGV" || fail "curl does not read the body from stdin: ${ARGV}"
grep -q 'e2e-apifrontend-secret' <<<"$ARGV" && fail "client secret leaked to curl's argv"
grep -q 'reader%20user' <<<"$ARGV" && fail "username leaked to curl's argv"
grep -q 'pass%20word' <<<"$ARGV" && fail "password leaked to curl's argv"

# URI-encoding guard: special characters in the credentials survive the
# stdin jq encode (reader user+& -> reader%20user%2B%26).
grep -q 'username=reader%20user%2B%26' <<<"$BODY" || fail "username not URL-encoded in the body: ${BODY}"
grep -q 'password=pass%20word%2B%26' <<<"$BODY" || fail "password not URL-encoded in the body: ${BODY}"

# kubectl guard: the short-lived token rides --token, and the can-i
# refusal ("no") ends the preflight successfully.
KUBECTL_ARGV="$(cat "${WORK}/kubectl-argv.txt")"
grep -q 'auth can-i create remediationrequests.kubernaut.ai' <<<"$KUBECTL_ARGV" || fail "can-i probe is not the writer check: ${KUBECTL_ARGV}"
grep -q "reader-only (create refused) — attributed as reader user+&" "${WORK}/stdout.txt" || fail "happy path did not reach the attributed reader-only verdict"

echo "==> writer leak: can-i answers yes -> preflight fails"
echo yes >"${WORK}/can-i-answer.txt"
if run_script 'e2e-apifrontend-secret'; then fail "writer leak passed the preflight"; fi
grep -q 'reader-ONLY' "${WORK}/stderr.txt" || fail "writer leak reported the wrong failure: $(cat "${WORK}/stderr.txt")"

echo "==> can-i tool error: empty answer -> preflight fails, never a silent pass"
rm -f "${WORK}/can-i-answer.txt"
if run_script 'e2e-apifrontend-secret'; then fail "can-i error passed the preflight"; fi
grep -q 'can-i writer probe errored' "${WORK}/stderr.txt" || fail "can-i error reported the wrong failure: $(cat "${WORK}/stderr.txt")"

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

echo "==> token without the reader group -> fail-closed realm-drift message"
cat >"${WORK}/bin/curl" <<EOF
#!/usr/bin/env bash
cat >/dev/null
printf '%s\n{"access_token":"$(b64 '{"alg":"none"}').$(b64 '{"groups":["/sre"]}').sig"}\n200' ''
exit 0
EOF
chmod +x "${WORK}/bin/curl"
echo no >"${WORK}/can-i-answer.txt"
if run_script 'e2e-apifrontend-secret'; then fail "a groupless token passed the preflight"; fi
grep -q 'no console-remediation-reader group' "${WORK}/stderr.txt" || fail "missing group reported the wrong failure: $(cat "${WORK}/stderr.txt")"

echo "PASS: kind-verify-deny-persona.sh grant + refusal assertions"
