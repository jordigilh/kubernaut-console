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
#
# #459 option B (owner ruling 2026-12-26, fail-closed everywhere on the
# can-i step, no skip-with-receipt): the can-i/whoami probes must ride a
# bearer-only kubeconfig built from the hub kubeconfig (client cert data
# stripped — a cert-bearing kubeconfig shadows --token and authenticates
# as kubernetes-admin), the can-i branch fires FIRST for an
# unauthenticatable token (the option-B upstream-gap message), and a "no"
# verdict is positively attributed via `kubectl auth whoami -o json`
# (bare username or under a single oidc:/keycloak prefix).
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

# The hub kubeconfig: a real admin kubeconfig with client cert data — the
# shadowing credential the bearer build must strip. Passed as
# --hub-kubeconfig AND served by the config-view stub.
cat >"${WORK}/kubeconfig" <<'HUB_KC_FIXTURE'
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

# curl stub: captures its argv AND stdin body, then answers like the real
# invocation (-o - -w '\n%{http_code}').
cat >"${WORK}/bin/curl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >"${WORK}/curl-argv.txt"
cat >"${WORK}/curl-stdin.txt"
printf '%s\n{"access_token":"${ACCESS_TOKEN}"}\n200' ''
exit 0
EOF

# kubectl stub: config view serves the hub kubeconfig (pinned to
# KUBECONFIG == the hub kubeconfig and --minify --flatten -o json);
# auth can-i / auth whoami ride the BEARER-isolation pins (KUBECONFIG is
# a real file, NOT the hub kubeconfig, and carries no client credential
# keys in JSON key syntax) and answer from the mode files the test
# prepares. Every invocation is logged to kubectl-calls.log so a section
# can prove which subcommand ran with which KUBECONFIG.
cat >"${WORK}/bin/kubectl" <<EOF
#!/usr/bin/env bash
set -u
HUB_KC="${WORK}/kubeconfig"
inv="\$*"
sub=""
case "\$inv" in
  *"config view"*) sub=cfgview ;;
  *"auth can-i create remediationrequests.kubernaut.ai"*) sub=cani ;;
  *"auth can-i"*)
    echo "stub kubectl: unexpected can-i verb/resource: \$*" >&2; exit 3 ;;
  *"auth whoami"*) sub=whoami ;;
  *)
    echo "stub kubectl: unexpected invocation: \$*" >&2; exit 3 ;;
esac
if [[ "\$sub" == "cfgview" ]]; then
  [[ "\${KUBECONFIG:-}" == "\$HUB_KC" ]] || {
    echo "stub kubectl: config view KUBECONFIG not wired to the hub kubeconfig: \${KUBECONFIG:-<unset>}" >&2
    exit 3
  }
  [[ "\$*" == *"--minify --flatten -o json"* ]] || {
    echo "stub kubectl: config view contract violated (need --minify --flatten -o json): \$*" >&2
    exit 3
  }
  printf 'cfgview KUBECONFIG=%s\n' "\${KUBECONFIG:-}" >>"${WORK}/kubectl-calls.log"
  cat "\$HUB_KC"
  exit 0
fi
# Shared bearer-isolation pins for the auth probes.
[[ -n "\${KUBECONFIG:-}" ]] || {
  echo "stub kubectl: bearer-only probe invoked with KUBECONFIG unset" >&2
  exit 3
}
[[ "\$KUBECONFIG" != "\$HUB_KC" ]] || {
  echo "stub kubectl: bearer-only probe must not ride the hub kubeconfig" >&2
  exit 3
}
[[ -f "\$KUBECONFIG" ]] || {
  echo "stub kubectl: KUBECONFIG is not a file: \$KUBECONFIG" >&2
  exit 3
}
grep -qE '"(token|username|password)"|client-certificate|client-key|"exec"' "\$KUBECONFIG" 2>/dev/null
_grep_st=\$?
if [[ \$_grep_st -eq 0 ]]; then
  echo "stub kubectl: bearer-only kubeconfig carries client credential keys: \$KUBECONFIG" >&2
  exit 3
elif [[ \$_grep_st -gt 1 ]]; then
  echo "stub kubectl: cannot inspect the bearer-only kubeconfig (grep exit \$_grep_st): \$KUBECONFIG" >&2
  exit 3
fi
# Snapshot the validated bearer kubeconfig: the script deletes it on exit,
# so post-run assertions (cluster server, empty user) read the snapshot.
[[ -f "${WORK}/bearer-snapshot.json" ]] || cp "\$KUBECONFIG" "${WORK}/bearer-snapshot.json"
token_ok=0
while [[ \$# -gt 0 ]]; do
  case "\$1" in
    --token)
      if [[ \$# -ge 2 ]]; then
        [[ -n "\$2" ]] && token_ok=1
        shift 2
      else
        shift
      fi ;;
    --token=*)
      [[ -n "\${1#--token=}" ]] && token_ok=1
      shift ;;
    *) shift ;;
  esac
done
[[ \$token_ok -eq 1 ]] || {
  echo "stub kubectl: \${sub} invoked without a non-empty --token" >&2
  exit 3
}
if [[ "\$sub" == "cani" ]]; then
  printf 'can-i KUBECONFIG=%s\n' "\$KUBECONFIG" >>"${WORK}/kubectl-calls.log"
  ans="\$(cat "${WORK}/can-i-answer.txt" 2>/dev/null || true)"
  case "\$ans" in
    yes) echo yes; exit 0 ;;
    no) echo no; exit 1 ;;
    unauth) echo "error: You must be logged in to the server (Unauthorized)" >&2; exit 1 ;;
    *) echo "stub kubectl: no answer file" >&2; exit 2 ;;
  esac
fi
[[ "\$inv" == *"-o json"* ]] || {
  echo "stub kubectl: whoami contract violated (need -o json): \$inv" >&2
  exit 3
}
printf 'whoami KUBECONFIG=%s\n' "\$KUBECONFIG" >>"${WORK}/kubectl-calls.log"
mode="\$(cat "${WORK}/whoami-mode.txt" 2>/dev/null || echo ok)"
name="\${LIVE_E2E_DENY_USERNAME:-reader-user}"
u=""
case "\$mode" in
  ok) u="\$name" ;;
  admin) u="kubernetes-admin" ;;
  prefixed) u="oidc:\$name" ;;
  multisegment) u="system:serviceaccount:kube-system:\$name" ;;
  emptyprefix) u=":\$name" ;;
esac
case "\$mode" in
  ok|admin|prefixed|multisegment|emptyprefix)
    u_json="\$(printf '%s' "\$u" | jq -Rrs @json)"
    if [[ "\$mode" == "admin" ]]; then
      printf '{"status":{"userInfo":{"username":%s,"extra":{"credential-id":["X509ClientCert"]}}}}' "\$u_json"
    else
      printf '{"status":{"userInfo":{"username":%s}}}' "\$u_json"
    fi
    exit 0 ;;
  unauth) echo "Error from server (Unauthorized): the server has asked for the client to provide credentials" >&2; exit 1 ;;
  *) echo "stub kubectl: unknown whoami mode: \$mode" >&2; exit 3 ;;
esac
EOF
chmod +x "${WORK}/bin/curl" "${WORK}/bin/kubectl"
echo no >"${WORK}/can-i-answer.txt"

run_script() {
  rm -f "${WORK}/kubectl-calls.log" "${WORK}/bearer-snapshot.json"
  PATH="${WORK}/bin:$PATH" \
  LIVE_E2E_DENY_USERNAME='reader user+&' \
  LIVE_E2E_DENY_PASSWORD='pass word+&' \
  LIVE_E2E_DENY_CLIENT_SECRET="$1" \
    bash "${SCRIPT_DIR}/kind-verify-deny-persona.sh" \
      --hub-kubeconfig "${WORK}/kubeconfig" \
      --keycloak-url https://keycloak:8443/realms/kubernaut-demo \
      >"${WORK}/stdout.txt" 2>"${WORK}/stderr.txt"
}

echo "==> happy path: direct-grant client, stdin body, reader refusal + attribution"
run_script 'e2e-apifrontend-secret' || fail "preflight failed on the happy path:
$(cat "${WORK}/stderr.txt")"

BODY="$(cat "${WORK}/curl-stdin.txt")"
ARGV="$(cat "${WORK}/curl-argv.txt")"

# #459 guard: the grant rides the direct-grant client with its secret in
# the stdin body.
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
grep -q 'deny persona is reader-only' "${WORK}/stdout.txt" || fail "happy path did not reach the reader-only verdict"

echo "==> bearer isolation: config view reads the hub kubeconfig; can-i/whoami ride a credential-free kubeconfig"
CALLS="$(cat "${WORK}/kubectl-calls.log" 2>/dev/null || true)"
grep -q '^cfgview KUBECONFIG='"${WORK}/kubeconfig"'$' <<<"$CALLS" || fail "config view did not read the hub kubeconfig: ${CALLS}"
BEARER_KC="$(grep '^can-i KUBECONFIG=' <<<"$CALLS" | head -1 | cut -d= -f2-)"
[[ -n "$BEARER_KC" ]] || fail "can-i probe logged no kubeconfig: ${CALLS}"
[[ "$BEARER_KC" != "${WORK}/kubeconfig" ]] || fail "can-i probe rode the hub kubeconfig: ${BEARER_KC}"
grep -q '^whoami KUBECONFIG='"$BEARER_KC"'$' <<<"$CALLS" || fail "whoami probe did not ride the same bearer kubeconfig: ${CALLS}"
# The bearer kubeconfig the script built (snapshotted by the stub at call
# time — the script deletes the live file on exit).
BEARER_SNAPSHOT="${WORK}/bearer-snapshot.json"
[[ -f "$BEARER_SNAPSHOT" ]] || fail "no bearer kubeconfig snapshot was captured"
jq -er '.clusters[0].cluster.server' "$BEARER_SNAPSHOT" >/dev/null || fail "bearer kubeconfig carries no cluster server: $(cat "$BEARER_SNAPSHOT")"
jq -e '.users[0].user == {}' "$BEARER_SNAPSHOT" >/dev/null || fail "bearer kubeconfig user is not empty: $(cat "$BEARER_SNAPSHOT")"
if grep -qE '"(token|username|password)"|client-certificate|client-key|"exec"' "$BEARER_SNAPSHOT"; then
  fail "bearer kubeconfig carries client credential keys: $(cat "$BEARER_SNAPSHOT")"
fi

echo "==> writer leak: can-i answers yes -> preflight fails"
echo yes >"${WORK}/can-i-answer.txt"
if run_script 'e2e-apifrontend-secret'; then fail "writer leak passed the preflight"; fi
grep -q 'reader-ONLY' "${WORK}/stderr.txt" || fail "writer leak reported the wrong failure: $(cat "${WORK}/stderr.txt")"

echo "==> can-i tool error: empty answer -> preflight fails, never a silent pass, never the OIDC cause"
rm -f "${WORK}/can-i-answer.txt"
if run_script 'e2e-apifrontend-secret'; then fail "can-i error passed the preflight"; fi
grep -q 'can-i writer probe errored' "${WORK}/stderr.txt" || fail "can-i error reported the wrong failure: $(cat "${WORK}/stderr.txt")"
grep -q 'cannot authenticate the deny persona' "${WORK}/stderr.txt" && fail "non-auth tool error claimed the OIDC upstream-gap cause: $(cat "${WORK}/stderr.txt")"

echo "==> can-i unauthorized -> option-B upstream-gap message; whoami never reached"
echo unauth >"${WORK}/can-i-answer.txt"
if run_script 'e2e-apifrontend-secret'; then fail "an unauthorized can-i passed the preflight"; fi
grep -q 'cannot authenticate the deny persona' "${WORK}/stderr.txt" || fail "unauthorized can-i did not report the upstream gap: $(cat "${WORK}/stderr.txt")"
grep -q '^whoami ' "${WORK}/kubectl-calls.log" && fail "whoami was reached on an unauthenticatable token: $(cat "${WORK}/kubectl-calls.log")"

echo "==> whoami unauthorized -> the same option-B upstream-gap message"
echo no >"${WORK}/can-i-answer.txt"
echo unauth >"${WORK}/whoami-mode.txt"
if run_script 'e2e-apifrontend-secret'; then fail "an unauthorized whoami passed the preflight"; fi
grep -q 'cannot authenticate the deny persona' "${WORK}/stderr.txt" || fail "unauthorized whoami did not report the upstream gap: $(cat "${WORK}/stderr.txt")"

echo "==> whoami shadow identity (kubernetes-admin + X509) -> attribution failure"
echo admin >"${WORK}/whoami-mode.txt"
if run_script 'e2e-apifrontend-secret'; then fail "the cert-shadowing identity passed the preflight"; fi
grep -q 'not positively attributable to the deny persona' "${WORK}/stderr.txt" || fail "shadow identity reported the wrong failure: $(cat "${WORK}/stderr.txt")"

echo "==> whoami prefixed identity (oidc:<user>) -> accepted"
echo prefixed >"${WORK}/whoami-mode.txt"
run_script 'e2e-apifrontend-secret' || fail "prefixed identity failed the happy path:
$(cat "${WORK}/stderr.txt")"
grep -q 'M-10 will run' "${WORK}/stdout.txt" || fail "prefixed identity did not pass the preflight: $(cat "${WORK}/stderr.txt")"

echo "==> whoami multi-segment identity (serviceaccount shape) -> attribution failure"
echo multisegment >"${WORK}/whoami-mode.txt"
if run_script 'e2e-apifrontend-secret'; then fail "a multi-segment identity passed the preflight"; fi
grep -q 'not positively attributable to the deny persona' "${WORK}/stderr.txt" || fail "multi-segment identity reported the wrong failure: $(cat "${WORK}/stderr.txt")"

echo "==> whoami empty-prefix identity (:<user>) -> attribution failure"
echo emptyprefix >"${WORK}/whoami-mode.txt"
if run_script 'e2e-apifrontend-secret'; then fail "an empty-prefix identity passed the preflight"; fi
grep -q 'not positively attributable to the deny persona' "${WORK}/stderr.txt" || fail "empty-prefix identity reported the wrong failure: $(cat "${WORK}/stderr.txt")"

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
echo ok >"${WORK}/whoami-mode.txt"
if run_script 'e2e-apifrontend-secret'; then fail "a groupless token passed the preflight"; fi
grep -q 'no console-remediation-reader group' "${WORK}/stderr.txt" || fail "missing group reported the wrong failure: $(cat "${WORK}/stderr.txt")"

echo "PASS: kind-verify-deny-persona.sh grant + refusal + bearer isolation assertions"
