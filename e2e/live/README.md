# Live E2E Suite (ADR-009)

Validates the Console against a **real, running Kubernaut backend** and a
configured real LLM provider. The lane exercises real KubernautAgent tool
calls, API Frontend/A2A and MCP traffic, Keycloak-issued browser
authentication in disposable Kind, Job-based workflow execution,
Postgres/Redis, and the real verification path. The preserved fullpipeline
Kind harness uses Dex instead. No lane uses a scripted LLM fixture.

See [ADR-009](../../docs/adr/009-live-e2e-real-cluster-strategy.md) and
[issue #39](https://github.com/jordigilh/kubernaut-console/issues/39) for the
broader design history.

## Console-owned disposable Kind lane

The workflow is `.github/workflows/e2e-live.yml`. It runs nightly and through
`workflow_dispatch`, with independent `local` and `fleet` matrix jobs. Each
job:

1. consumes immutable, hash-verified build artifacts;
2. provisions one disposable Kind topology with the pinned upstream helper;
3. seeds and waits for the required catalog contracts;
4. runs the real Playwright suite with a real provider; and
5. collects sanitized diagnostics and tears down its own resources.

The fleet proof requires a completed hub `WorkflowExecution` with
`spec.clusterID=remote-cluster` and a successful matching Job on the spoke. A
hub-only CR is not sufficient. The Playwright backend assertions separately
verify the expected target-state change on the spoke.

### Pinned defaults

| Input | Value |
|---|---|
| Kubernaut | current `main` HEAD at run time (`git ls-remote`); exact SHA recorded in the provenance manifest |
| kubernaut-operator | current `main` HEAD at run time; exact SHA recorded in the provenance manifest |
| demo scenarios | current `main` HEAD at run time; exact SHA recorded in the provenance manifest |
| Kind / kubectl / Helm | `v0.32.0` / `v1.36.1` / `v3.18.6` |
| Fleet gateway | EAIGW by default; Kuadrant is a dispatch choice |
| Browser login | `sre-user` / `password` in the disposable demo only |

Dispatch-controlled Kubernaut, operator, and demo-scenarios references resolve
to their `main` HEAD at run time; an explicit branch, tag, or SHA dispatch
input overrides (use an explicit demo-scenarios SHA for controlled
comparisons). The Console reference must be
the workflow SHA from `main`, and a
dispatch endpoint, when supplied, must equal the trusted repository variable;
arbitrary endpoints never receive the LLM credential.

## LLM configuration

The lane defaults to `llm_mode=mock` — credential-free CI. The stack is
configured OpenAI-compatible against an in-cluster `mock-llm` service
(mirroring upstream's fullpipeline/fleet E2E wiring): the provision step
passes `http://mock-llm.kubernaut-system.svc.cluster.local:8080` with a
dummy credential, and a post-seeding step loads the built mock-llm image
into Kind and deploys it with scenario overrides carrying the registered
workflows' real IDs. No repository variables or secrets are required.

`llm_mode=real` (manual dispatch only) requires repository variables
`LIVE_E2E_LLM_PROVIDER`, `LIVE_E2E_LLM_MODEL`, and
`LIVE_E2E_LLM_ENDPOINT`, plus the `LIVE_E2E_LLM_CREDENTIAL` repository
secret. For Vertex AI, configure `LIVE_E2E_VERTEX_PROJECT` and
`LIVE_E2E_VERTEX_LOCATION` instead of an endpoint. Missing configuration
fails before Kind provisioning. Real-provider LLM dispatch inputs are
rejected in mock mode.

The secret is injected only into the trusted provisioning shell; no later
step receives it as an environment variable. Setup writes it to a mode-private
file outside the checkout; the file remains only until the final artifact scan
can compare exact bytes, then scan cleanup and teardown remove it. It is not
uploaded.

## Running the workflow

```bash
gh workflow run e2e-live.yml --repo jordigilh/kubernaut-console --ref main \
  -f gateway_type=eaigw \
  -f investigation_timeout_ms=300000
gh run watch --repo jordigilh/kubernaut-console
```

The default investigation budget is five minutes, which is also the dispatch
input's maximum. The dispatch input is bounded to 60000–300000 milliseconds
and is passed to every Playwright test in both matrix jobs.

The Playwright report must contain at least one test, and every skipped test
must be explicitly allowlisted in `e2e/live/skip-allowlist.json`.

## Diagnostics and failure interpretation

Diagnostics are sanitized and scanned for bearer tokens, cookies, JWTs,
kubeconfig fields, Kubernetes Secrets, and credential-bearing paths before
upload. Traces and videos are not retained in CI (they carry request
headers and cookies); local debugging can opt in with
`LIVE_E2E_RETAIN_BROWSER_ARTIFACTS=1`. CI separately keeps the lane's
periodic per-spec screenshots on (`LIVE_E2E_PERIODIC_SCREENSHOTS=1`,
viewport-only PNGs, safe for the scanned artifact upload); a local run can
opt in with either that env or the retain-all one.

On failure the lane also runs the built must-gather image per cluster
(hub always, spoke in fleet mode): a `podman run --network kind`
container with a `kind get kubeconfig --internal` kubeconfig collecting
`kubernaut-system` and `kubernaut-workflows` plus gateway-appropriate
extra namespaces in fleet mode, mirroring upstream's invocation. When
must-gather yields no collection, `kind export logs` is the fallback.
Its self-sanitized output lands under the same scanned diagnostics
directory and is uploaded with it.

If `investigation_summary` does not render, treat it as a real
LLM/backend/provider failure first. Inspect the sanitized API Frontend,
KubernautAgent, catalog, and event diagnostics; do not attribute it to a
scripted fixture. A slow provider should be handled by the explicit
`LIVE_E2E_INVESTIGATION_TIMEOUT_MS` override, not by weakening the assertion.

## Manual preserved Kind harness

The older `playwright.live.config.ts` command remains a separate manual
harness for a preserved local `fullpipeline` Kind cluster:

```bash
# From a pinned Kubernaut checkout:
PRESERVE_E2E_CLUSTER=true make test-e2e-fullpipeline
pnpm test:e2e:live
```

The preserved cluster must expose API Frontend at `https://localhost:30443`
and Dex at `https://localhost:30556/dex`; `:5556` is only Dex's in-cluster
Service port. The preserved harness uses `LIVE_E2E_DEX_URL`,
`LIVE_E2E_DEX_USERNAME`, and `LIVE_E2E_DEX_PASSWORD`; the Dex client values
can also be overridden with the corresponding `LIVE_E2E_DEX_CLIENT_*`
variables. The defaults in `e2e/live/scripts/dex-token.mjs` are commonly
`sre@kubernaut.ai` / `password`.
The disposable workflow supplies `sre-user` / `password` for its own Keycloak
realm. Override the preserved-harness values when its cluster differs. This harness is not part of
`.github/workflows/e2e.yml`, which remains the mocked unit-style browser lane.

## Suite layout

| File | Covers |
|---|---|
| `contract-compliance.spec.ts` | Integration-guide payload and streaming contract |
| `approval-gate.spec.ts` | Real approval, decline, dismiss, and MCP authorization paths |
| `full-remediation-lifecycle.spec.ts` | Investigation through real Job execution and verification |
| `autonomous-fix.spec.ts` | Autonomous `kubernaut_remediate` through execution and verification |
| `full-remediation-default-regression.spec.ts` | Plain-investigate workflow auto-discovery |
| `cluster-registry.spec.ts` | #215: Clusters fleet-registry live read — list/detail identity, bare-label classification, server-authoritative 403, 404 no-fallback, local 503 gate, history semantics |
| `approvals-review.spec.ts` | #225 (#163): independent RAR approval review — a second operator (approver-user) discovers, reviews and decides a real RAR over the name-based contract with the reviewed-content binding, server-recorded attribution, backend ground truth, and the reviewer logout → reauthentication session boundary |
| `workflow-catalog.spec.ts` | #217: Workflows catalog live read — seeded CRD rows with provenance, canonical status + stored action-type column, narrowing filters, Action types summary, exact-id detail with stored guardrails, 404 no-fallback, server-authoritative 403 + SA rejection, staged >100-record paging (Partial + nextCursor continuation) |
| `audit-lifecycle.spec.ts` | #214: Audit lifecycle correlation-ID live read (kubernaut#2749) — drives one real remediation on the `console-e2e-audit-lifecycle` statefulset-pvc fixture (deterministic human approval) and proves the trail: verbatim reconstruction (canonical phase groups, newest-first, typed fields, AU-3 approval attribution), verbatim completeness/retention/paging provenance, cursor paging with the drift-free total, deep-link later-page event resolution and return, 403 Access denied (deny persona), 404 Missing (unknown correlation) |
