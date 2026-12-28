# #489 — Live-lane sre-persona tool-RBAC preflight gate

## Problem

Run 52269367342 (2026-12-28) burned 2h3m in cascading Playwright timeouts because the
`sre` persona was silently denied operator-rendered tool grants (`kubernaut_get_approval_request`,
`kubernaut_list_workflows`, `kubernaut_get_workflow`) for the entire run — 29 failures per lane,
all downstream of one cause. Nothing caught it before the suite:

- `kind-preflight.sh` checks topology/catalogs, zero persona RBAC checks.
- `kind-verify-deny-persona.sh` verifies only the deny persona's writer refusal.
- Upstream setup SAR-verifies only `sre/kubernaut_investigate` (one tool of seven consumed).

The Dec 27 run (52083655282) failed the same family from the other direction: the deny
persona was granted writer (`can create remediation requests`). Persona RBAC drift in the
demo lane is a recurring class with two observed poles — grants missing where required,
grants present where forbidden — and the lane only gates one pole, for one persona.

## Scope (this slice)

Add the missing gate: a fail-fast sre-persona tool-grant preflight, modeled on the
deny-persona preflight. It fails in seconds at the preflight step with a named denial,
instead of hours of opaque 300s suite timeouts.

## Non-goals

- Fixing the upstream role rendering (operator/demo RBAC drift). Root-cause filing against
  kubernaut#1869 / kubernaut-operator#278 is owner-gated on the dev-cluster
  `kubernaut-system-tool-sre` verification (issue checklist) — this slice only makes the
  lane surface the drift.
- Grant-surface drift detection for the deny persona beyond the existing writer refusal
  (#339 M-10 disposition stands).
- Any console-app (SPA) change. Lane scripts and workflow wiring only.

## Requirements

1. **R1 — sre token**: obtain an `sre-user` access token from the demo realm by the same
   direct-grant path the deny-persona preflight uses. Verified against the pinned upstream
   realm fixture (`kubernaut/test/infrastructure/keycloak-realm-demo.json`): `sre-user`
   exists (line 418) with password credentials, the `offline_access` realm role (the #484
   `not_allowed` class is covered) and group `/sre` (line 431); the
   `kubernaut-apifrontend` client carries `directAccessGrantsEnabled: true` (line 130).
   Credentials ride job-level `LIVE_E2E_KEYCLOAK_USERNAME` / `LIVE_E2E_KEYCLOAK_PASSWORD`
   (verified at `e2e-live.yml:1017-1018`); the client secret is step-scoped (R6).
2. **R2 — group claim**: the token's `groups` claim must carry `sre` (whole-element match,
   the #465 slashed-group lesson). The expected literal is pinned by the fixture: group
   `/sre` + the realm mapper's `full.path:false` emits the bare name `sre`. Missing group
   → fail naming realm drift.
3. **R3 — tool grants**: `kubectl auth can-i use tools.kubernaut.ai/<tool>` must answer
   `yes` for every tool the live suite consumes as the sre persona, probed via a
   bearer-only kubeconfig (the #459 cert-shadowing lesson). `can-i` prints `no` with exit
   1, so each probe runs under `set +e` with captured stdout/stderr (`can-i` stdout is the
   contract — the deny script's own lesson). The loop probes ALL tools and reports the
   complete denied set before failing (kind-preflight's report-the-complete-failure-set
   precedent), so one run names every drifted grant, not just the first. Any tool error /
   Unauthorized → fail-closed with the same taxonomy as the deny script, never a silent
   pass. SAR aggregates across all bound roles, so the assertion is "some role grants the
   sre persona this tool" — it does not pin which role.
4. **R4 — positive attribution**: the probe identity is positively attributed via
   `kubectl auth whoami` (bare username or single prefix segment), so a `yes` from any
   other identity (e.g. kubeconfig client cert) cannot pass the gate. Attribution runs
   once, after the tool loop, so an unauthenticatable token is caught by the first can-i
   probe's Unauthorized branch with whoami never reached (the deny harness's ordering
   pin).
5. **R5 — tool list**: the verified set is enumerated from the live specs' sre-persona
   MCP tool surface and pinned in one place in the script:
   `kubernaut_investigate`, `kubernaut_investigate_alert`, `kubernaut_discover_workflows`,
   `kubernaut_select_workflow`, `kubernaut_present_decision`,
   `kubernaut_get_approval_request`, `kubernaut_approve`, `kubernaut_complete_no_action`,
   `kubernaut_list_workflows`, `kubernaut_get_workflow`, `kubernaut_remediate` (the autonomous-fix.spec.ts fire-and-forget path, ensemble-verified). `kubernaut_investigate` is
   re-verified despite setup's SAR check because the Dec 28 drift evidence (rules
   reconciled only at teardown) shows grants can drift between setup and suite time.
   Excluded, with the setup SAR receipts from run 52269367342's log:
   `kubernaut_list_remediation_cases` / `kubernaut_get_remediation_case`
   (remediation-case-reader), `kubernaut_list_fleet_clusters` /
   `kubernaut_get_fleet_cluster` / `kubernaut_read_policy_context` (cluster-reader),
   `kubernaut_list_workflow_executions` / `kubernaut_get_workflow_execution`
   (execution-reader) — each is SAR-verified by the harness setup with its own ✅ line.
   Any future spec consuming a NEW sre-session tool must add it to the pinned list.
6. **R6 — wiring**: the new script runs in the e2e-live.yml preflight step immediately
   after `kind-verify-deny-persona.sh`, both lanes, both personas gated before any fixture
   or suite step spends time. The sre script's direct-grant secret rides a
   persona-correctly-named step env `LIVE_E2E_SRE_CLIENT_SECRET` (sourced from the same
   repo var as the deny secret — it is the same realm client `kubernaut-apifrontend`),
   NOT a reuse of the deny-named variable.

## Design

- New `e2e/live/scripts/kind-verify-sre-persona.sh` — sibling of
  `kind-verify-deny-persona.sh`, reusing its shape: token fetch → JWT group check →
  bearer-only kubeconfig build (keep server+CA, strip credentials) → per-tool can-i loop
  (`set +e` per probe, probe-all-and-report) → whoami attribution. Failure taxonomy
  mirrors the deny script's: realm drift / upstream OIDC gap (Unauthorized-shaped) / tool
  error / denied tool — each its own message. A comment pins the token-audience
  expectation: the fixture's `kubernaut-apifrontend-audience` scope keeps
  `kubernaut-console` in the token's `aud`, which the hub apiserver's OIDC authenticator
  validates — an audience-scope change in the fixture surfaces as Unauthorized, named by
  the upstream-gap message rather than a silent pass.
- New `e2e/live/scripts/kind-verify-sre-persona.test.sh` (the stub-curl/stub-kubectl
  execution probe) plus its CI entry `test-kind-verify-sre-persona.sh`, both mirroring the
  deny pair's file roles. The cell taxonomy is INHERITED BY REFERENCE from
  `kind-verify-deny-persona.test.sh` (JWT decode variants, URL shapes, unset/empty env,
  rejected legacy flags, credential-stdin exact-match, can-i-first/whoami-never-reached
  ordering) plus the sre-specific cells: per-tool `no` (names the tool), a
  tool-N+1-denied-after-tool-N-passed cell proving loop continuation, and the multi-denial
  report-all cell.
- One workflow edit: the preflight step in `e2e-live.yml` gains the invocation + the
  step-scoped `LIVE_E2E_SRE_CLIENT_SECRET` env. No dual mode, no feature flag: the gate
  always runs on both lanes.

## Acceptance cells

- Numbered-case harness cells following the deny pair's existing convention
  (no UT-CONSOLE- prefix: neither the deny smoke harness nor its probe carry
  one — the numbered-comment cells ARE the convention): smoke harness seven
  scenario cells; probe 60 cells (deny taxonomy inherited + sre-specific
  loop/report-all cells). RED confirmed by mutation — neutering the denial
  branch's `exit 1` fails the harness.
- Manual probe: `bash e2e/live/scripts/kind-verify-sre-persona.sh` against a broken RBAC
  fixture (denied tool) exits 1 in <10s naming the tool.

## Gates

- Harness cells green (`test-kind-verify-sre-persona.sh`, run alongside
  `test-kind-verify-deny-persona.sh` in CI).
- shellcheck clean on the new scripts (repo's existing script lint path).
- No eslint/tsc surface (shell + YAML only); e2e-live.yml YAML validated by the workflow
  parser on the PR run.

## Residuals

- The upstream root cause (why `kubernaut-system-tool-sre` lost its tool resourceNames /
  the deny persona gained writer) is NOT fixed here; owner-gated upstream re-file per the
  issue checklist.
- The R1 direct-grant and R2 group-literal residuals were RESOLVED during pre-review with
  fixture receipts (kubernaut `test/infrastructure/keycloak-realm-demo.json` lines 130,
  418, 431): `sre-user` authenticates via the `kubernaut-apifrontend` direct-grant client
  and carries the fixture group `/sre` (mapper emits bare `sre`).
