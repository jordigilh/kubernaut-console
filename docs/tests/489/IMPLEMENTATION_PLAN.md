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
   direct-grant path the deny-persona preflight uses (`LIVE_E2E_KEYCLOAK_USERNAME` /
   `LIVE_E2E_KEYCLOAK_PASSWORD` are already job-level env; client secret scoped to the
   preflight step exactly as #459 scoped `LIVE_E2E_DENY_CLIENT_SECRET`).
2. **R2 — group claim**: the token's `groups` claim must carry `sre` (whole-element match,
   the #465 slashed-group lesson). Missing group → fail naming realm drift.
3. **R3 — tool grants**: `kubectl auth can-i use tools.kubernaut.ai/<tool>` must answer
   `yes` for every tool the live suite consumes as the sre persona, probed via a
   bearer-only kubeconfig (the #459 cert-shadowing lesson). Any `no` → fail naming the
   denied tool and pointing at `kubernaut-system-tool-sre`. Any tool error / Unauthorized →
   fail-closed, never a silent pass.
4. **R4 — positive attribution**: the probe identity is positively attributed via
   `kubectl auth whoami` (bare username or single prefix segment), so a `yes` from any
   other identity (e.g. kubeconfig client cert) cannot pass the gate.
5. **R5 — tool list**: the verified set is enumerated from the live specs' sre-persona MCP
   tool surface (expected: `kubernaut_investigate`, `kubernaut_discover_workflows`,
   `kubernaut_get_approval_request`, `kubernaut_approve`, `kubernaut_complete_no_action`,
   `kubernaut_list_workflows`, `kubernaut_get_workflow`) and pinned in one place in the
   script; harness-owned-role tools (`kubernaut_list_remediation_cases` etc.) stay out —
   setup already SAR-verifies those.
6. **R6 — wiring**: the new script runs in the e2e-live.yml preflight step immediately
   after `kind-verify-deny-persona.sh`, both lanes, both personas gated before any fixture
   or suite step spends time.

## Design

- New `e2e/live/scripts/kind-verify-sre-persona.sh` — sibling of
  `kind-verify-deny-persona.sh`, reusing its shape: token fetch → JWT group check →
  bearer-only kubeconfig build (keep server+CA, strip credentials) → per-tool can-i loop →
  whoami attribution. Failure taxonomy mirrors the deny script's: realm drift / upstream
  OIDC gap (Unauthorized-shaped) / tool error / denied tool — each its own message.
- New `e2e/live/scripts/kind-verify-sre-persona.test.sh` + stub-kubectl test entry
  (mirroring `test-kind-verify-deny-persona.sh`'s stub and cell structure) covering:
  happy path, missing sre group, per-tool `no` (names the tool), can-i tool error,
  Unauthorized-shaped failure, whoami misattribution, bearer isolation pins.
- One workflow edit: the preflight step in `e2e-live.yml` gains the invocation + step-scoped
  secret env. No dual mode, no feature flag: the gate always runs on both lanes.

## Acceptance cells

- `UT-CONSOLE-489-*` harness cells per the deny-harness file's existing numbered-case
  convention, one per failure mode above (RED confirmed by breaking the stub answers).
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
- The sre direct-grant client capability must be confirmed against the pinned realm
  fixture (`test/infrastructure/keycloak-realm-demo.json`) during implementation; if
  sre-user has no direct-grant path, that is an upstream fixture gap that blocks R1 and
  escalates to the owner rather than a workaround in this repo.
