# #459 — Deny-persona preflight: authenticate via the realm's direct-grant client

## Owner rulings of record

- **2026-12-26, option B (issuecomment-8097327767):** the can-i step
  fails closed everywhere — no skip-with-receipt. Upstream demo-lane
  apiserver OIDC + audience wiring is filed separately in the kubernaut
  repo (link: `<owner to post the upstream issue link>`). The #448
  evidence-run re-dispatch stays HELD until that upstream work lands.
- **2026-12-26, design facts (issuecomment-8097148191):** with a
  cert-bearing kubeconfig, `kubectl --token` authenticates as the
  kubeconfig's client cert (auth whoami shows kubernetes-admin, X509
  credential-id). Run 51966067906's "writer leak" was this shadowing,
  not an RBAC leak. Therefore the can-i/whoami probes ride a
  bearer-only kubeconfig (server + CA, empty user) built from the hub
  kubeconfig via `kubectl config view --minify --flatten -o json` +
  jq, and a "no" verdict is positively attributed via
  `kubectl auth whoami -o json`. An Unauthorized-shaped failure from
  either probe fires the option-B upstream-gap message — can-i first,
  so an unauthenticatable token is answered by the can-i branch.
- **2026-12-26, attribution breadth (owner ruling on the OCR-ensemble
  finding, option B — tighten):** accepted identity shapes are exactly
  bare `<username>` or a single prefix segment carrying no further
  ':' or '/'. Receipt: the kubernaut family's only existing OIDC
  wiring sets UsernamePrefix `"keycloak:"` on claim
  `preferred_username` (upstream `test/infrastructure/fleet_e2e.go:1202`
  and `:1531`, verified from source), so real shapes are
  `reader-user` / `keycloak:reader-user`; multi-segment shapes
  (serviceaccount names) are unreachable through the persona's
  Keycloak password-grant token and are rejected. The ruling text
  ("bare or under a single OIDC prefix") wins over the earlier literal
  case pattern — lens 6: the widening has no convention support.

## Problem

`e2e/live/scripts/kind-verify-deny-persona.sh` password-grants as
`client_id=kubernaut-console`, but the lane's realm fixture
(`test/infrastructure/keycloak-realm-demo.json`, pinned upstream
`kubernaut@45b44b5`) sets `directAccessGrantsEnabled: false` on that client
(a CodeRabbit-receipted login control, kubernaut#2945) — every run dies at
step 1 with HTTP 401 `unauthorized_client` before the journey starts
(dispatched run 51894603885). This blocks the #339 qualification evidence
run and #448's acceptance run.

## Probe receipts (issue #459, Keycloak 26.6.4 + pinned realm fixture)

- `client_id=kubernaut-console` password grant: 401 `unauthorized_client`.
- `client_id=kubernaut-apifrontend` + `client_secret=e2e-apifrontend-secret`
  (`directAccessGrantsEnabled: true`): 200 for all three personas.
- Fixture scope `kubernaut-apifrontend-audience` (default on the
  apifrontend client) injects BOTH `kubernaut-apifrontend` and
  `kubernaut-console` into the access token's `aud`, and the `groups`
  scope (also default) carries `console-remediation-reader` (bare
  name — the mapper is full.path:false) for reader-user. #465 corrected
  the earlier transcription of this receipt as the slashed form: two
  live observations (run 51958170802's decoded token; a 26.6.4
  docker-probe of the same fixture) both show the bare name.

## Fix (surgical, reuse of the #437 stdin pattern)

1. `kind-verify-deny-persona.sh` step 1: request body becomes
   `client_id=kubernaut-apifrontend` + `client_secret`, both inside the
   curl `--data @-` stdin body (off curl's argv, extending the #437
   pattern that already carries username/password there).
2. The secret arrives via step-level env on the preflight step
   (`LIVE_E2E_DENY_CLIENT_SECRET`; repo-variable overridable with the
   fixture-pinned default `e2e-apifrontend-secret`, same shape as the
   env-borne deny credentials after #451) — step-scoped per the
   CodeRabbit exposure finding: only the preflight needs it, and job
   env would reach every step including release-triggered runs. The
   script fails closed (usage) if it is unset. No console-side
   realm-fixture change; the console client's no-direct-grants posture
   stays untouched.
3. Header comment for verification 1 updated to name the direct-grant
   client so the drift message stays diagnosable.

## Escalation outcome — ruled (option B, 2026-12-26)

Step 3 (`kubectl auth can-i --token=…`) had never executed green. The
demo lane's kind apiserver (`kind-fullpipeline-config.yaml` at the
pinned ref) carries NO OIDC authenticator — apiserver OIDC patching is
fleet-only (`patchAPIServerForOIDC`, `fleet_e2e.go`). The first
dispatched probe from main (run 51966067906) surfaced the
cert-shadowing design fact above: the "writer leak" was the hub
kubeconfig's client cert answering as kubernetes-admin, not an RBAC
leak. The escalation was ruled as option B: fail-closed on the can-i
step, no skip-with-receipt; the upstream demo-lane OIDC + audience
wiring is filed separately in the kubernaut repo, and until it lands
every dispatched run from main fails the preflight loudly at the can-i
step with the option-B upstream-gap message — never a silent pass, so
merging cannot manufacture a false-qualification.

## Acceptance cells

- `e2e/live/scripts/test-kind-verify-deny-persona.sh` — cluster-free
  dry-run harness per `test-deploy-mock-llm.sh` precedent: stubbed
  `curl`/`kubectl` on PATH, real `jq`. RED pre-fix (asserts the
  apifrontend client + secret in the captured request body; pre-fix body
  carries `kubernaut-console`). Guards:
  1. request body carries `client_id=kubernaut-apifrontend` and the
     secret; credentials/secret never appear in curl's argv (`--data @-`)
     and survive the stdin jq URI-encode.
  2. 401 from the token endpoint fails the preflight (fail-closed).
  3. missing secret env fails closed with a usage error.
  4. groups-claim assertion still passes on a token whose `aud` carries
     both clients (fixture shape above) and fails on a groupless token.
  5. can-i `yes` → preflight fails; `no` → passes; tool error → fails.
  6. #459 option B — bearer isolation: config view reads the hub
     kubeconfig (pinned `--minify --flatten -o json`); can-i/whoami ride
     a real file that is NOT the hub kubeconfig and carries no client
     credential keys (JSON key syntax); the built kubeconfig keeps the
     cluster server and an empty user.
  7. #459 option B — attribution: whoami `kubernetes-admin` (X509),
     `someone-else`, empty username, no-username payload, and
     multi-segment prefixes (`system:serviceaccount:kube-system:<user>`,
     mixed-separator `oidc:realm/<user>`) → attribution failure;
     `oidc:<user>` / `keycloak/<user>` (single prefix segment) →
     accepted; glob metacharacters in the persona name match literally.
  8. #459 option B — upstream gap: can-i Unauthorized → the option-B
     message with whoami never reached; whoami Unauthorized → the same
     message; a non-auth tool error from either probe must NOT claim
     the OIDC cause (named negative assertions).
  9. #459 option B — build failures distinguished: config-view pipeline
     error surfaces the captured stderr; a no-cluster-server build is
     its own sanity message.
- `e2e/live/scripts/kind-verify-deny-persona.test.sh` — the 50+ cell
  probe suite carries the same stub matrix (config view serve/fail/
  nocluster; can-i no/yes/err/empty/unauth; whoami ok/admin/wronguser/
  prefixed/nousername/fail/err; per-subcommand invocation logs;
  JSON-key-syntax credential greps; `jq -Rrs @json` username encoding)
  plus stub self-tests pinning each stub pin.
- Wired into `ci.yml`'s `live-lane-scripts` job (shellcheck covers the
  files automatically).

## Gates

- `shellcheck e2e/live/scripts/*.sh` clean.
- `bash e2e/live/scripts/test-kind-verify-deny-persona.sh` green
  (RED→GREEN receipt quoted in the PR).
- `bash e2e/live/scripts/kind-verify-deny-persona.test.sh` green
  (RED→GREEN receipt quoted in the PR).
- `tsc -b` / eslint untouched (no TS delta).
- Recorded OCR pass at 0 on local HEAD + the 4-run ensemble exit stamp
  (push gate), then the PR; owner merges.
- Post-merge dispatched e2e-live run from main: the can-i step is
  expected to fire the option-B upstream-gap message until the upstream
  demo-lane OIDC wiring lands (the preflight fails closed on purpose —
  that is the design, not a regression); once upstream lands, the run
  must reach the attributed reader-only verdict.

## Residuals

- The demo-lane hub cannot authenticate Keycloak-issued tokens until
  the upstream kubernaut demo-lane apiserver OIDC + audience wiring
  lands: [kubernaut#2951](https://github.com/jordigilh/kubernaut/issues/2951)
  (owner-filed 2026-12-26, in plan phase). Until then this preflight
  fails closed on the can-i
  step with the option-B upstream-gap message — no skip-with-receipt
  (owner ruling 2026-12-26, issuecomment-8097327767). The #448
  evidence-run re-dispatch stays HELD until that work lands.
