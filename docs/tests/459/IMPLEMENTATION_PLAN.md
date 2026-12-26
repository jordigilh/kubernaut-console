# #459 — Deny-persona preflight: authenticate via the realm's direct-grant client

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
  scope (also default) carries the reader group for
  reader-user — the groups-claim assertion is unaffected by the client
  switch. The claim carries the group's LEAF NAME
  (`console-remediation-reader`), not its realm path
  (`/console-remediation-reader`): the fixture's mapper is
  `full.path:false` (probe run 51958170802 — the path-shaped assert
  failed on a live token carrying the name form).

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

## Open question — probed, not assumed (escalation pre-authorized)

Step 3 (`kubectl auth can-i --token=…`) has never executed green. The demo
lane's kind apiserver (`kind-fullpipeline-config.yaml` at the pinned ref)
carries NO OIDC authenticator — apiserver OIDC patching is fleet-only
(`patchAPIServerForOIDC`, `fleet_e2e.go`). Whether the demo hub
authenticates ANY Keycloak-issued token is therefore unproven. The
lane's trust model runs e2e-live only from refs/heads/main (receipt:
dispatch run 51905842329 rejected the feature-branch ref at the pins
step), so the probe rides the FIRST dispatched run from main after
this PR merges (workspace_flip=true, same shape as run 51894603885):

- can-i answers `no` → writer refusal verified, done.
- can-i errors (401/empty stdout) → the preflight's fail-closed `*`
  branch fires → STOP; escalate the audience/authentication question to
  the owner on #459 rather than broadening the fix.

Until that probe reports, the preflight is fail-closed by construction
(the `*` branch pins it): a hub that cannot authenticate the token
fails the run loudly before the journey — never a silent pass — so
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
- Wired into `ci.yml`'s `live-lane-scripts` job (shellcheck covers the
  new files automatically).

## Gates

- `shellcheck e2e/live/scripts/*.sh` clean.
- `bash e2e/live/scripts/test-kind-verify-deny-persona.sh` green
  (RED→GREEN receipt quoted in the PR).
- `tsc -b` / eslint untouched (no TS delta).
- Dispatched e2e-live run from main (post-merge, workspace_flip=true)
  reaches past preflight step 1 (the 401 class is gone); the can-i
  step's outcome recorded on #459 either way.

## Residuals

- None on the console side. The demo-hub token-authentication question
  (above) is owner-escalation territory if the probe rejects the token.
