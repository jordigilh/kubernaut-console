# Implementation Plan: #214 — Live-lane e2e validating the audit lifecycle console read (kubernaut#2749)

## 0. Preflight conclusions (evidence-grounded)

| Question | Finding | Evidence |
|---|---|---|
| Contract surface | `GET /api/v1/console/audit/lifecycle?correlation_id&limit[1-200, default 50]&cursor` (opaque forward cursor); `ConsoleStateEnvelope`; 200 pages carry `success \| empty \| partial`; state-only `403 forbidden` / `404 not_found` / `503 unavailable`; paging `total/limit/offset/has_more/next_cursor`; per-event `actor.kind` service-vs-human + `acting_user`/`initiator`/`reviewer` (AU-3) | kubernaut `api/apifrontend/openapi/apifrontend-v1.yaml`, `pkg/apifrontend/auditlifecycle/types.go`, `pkg/apifrontend/handler/console_audit_lifecycle.go`, upstream CHANGELOG (#2749 / DD-AF-019) |
| Who may read | The route's SAR is the narrow `kubernaut_get_audit_trail` grant. The lane's browser persona **sre-user** holds it: `BindAFPersonaRBAC` runs on every operator-managed AF lane (demo_operator.go, invoked by the lane's `hack/setup-demo-infra` provision step) and binds the harness-owned `kubernaut-tool-sre` role to group `sre`, whose persona contract (LoadPersonaTools) includes `kubernaut_get_audit_trail`. The deny persona **reader-user** (group `console-remediation-reader`) holds only the remediation-case read capabilities (`console_remediation_case_rbac.go`) — no audit grant → fail-closed 403 | kubernaut `test/infrastructure/demo_operator.go`, `fullpipeline_e2e_helm.go`, `apifrontend_e2e.go`, `console_remediation_case_rbac.go`, `keycloak-realm-demo.json` |
| Real correlation ID source | `RR.Name` **is** the audit correlation ID (DD-AF-019 / #2749; `docs/tests/2772`: “`RR.Name` is the correlation id”). No seeded remediation with a static name exists in the lane — fault fixtures are static, remediations are driven by the suite. So the spec drives its own **real remediation** on a dedicated statefulset-pvc fixture (the lane’s established self-contained pattern; `approval-gate.spec.ts`’s approve path is the nightly-proven flow mirrored on the same fixture type) and captures the RR name via `getRemediationRequestForTarget` | kubernaut `docs/tests/2772/IMPLEMENTATION_PLAN.md`, demo-scenarios `capture-eval.sh` (`WHERE correlation_id = '$RR_NAME'`) |
| Later-page drill-in feasibility | The live containers always read with `limit: 200` (audit-live.tsx), so `has_more` requires >200 events in one correlation — a real chat-driven remediation does not reach that. Honest staging: exercise `limit`/`cursor`/`has_more`/`partial` **API-level through the same browser session** (`page.request` on the same-origin `/api` proxy, real SAR), resolve an event **from a later page** by deep-linking `/audit/events/<id>?correlation=<rr>` (the deployed `AuditEventLiveScreen` cursor-following resolution), and return via the real Back link with the correlation preserved. UI-level `Load more events` is asserted present exactly when the wire says `has_more` (terminal page → absent), pinned unit/mocked otherwise | `audit-live.tsx` (`limit: 200` both containers), `audit-live.test.tsx`, `audit.production.spec.ts` |
| Drift signal staging | Not feasible on this substrate without fabricating audit records into the real DataStorage (chain-hashed) or concurrently appending real events to the same correlation mid-paging (nothing appends to a completed correlation; the UI has no continuation below 200 events). Per the issue (“if feasible to stage”), the live spec instead pins the **drift-free invariant** (identical `total` across two API-level pages of the same correlation) and documents why; the never-append-a-drifted-page behavior is already pinned by `audit-live.test.tsx` (unit) and `audit.production.spec.ts` (mocked wire) | `audit-live.test.tsx:287`, ADR-009 honesty rules |
| Test order | `playwright.live-kind.config.ts` runs `e2e/live` with `workers: 1`, `fullyParallel: false`, files in alphabetical order — the new spec runs after `approval-gate.spec.ts` but before the other remediation-driving files, so it must not depend on any other spec's side effects; it is self-contained via its dedicated per-run fixture namespace (fresh `LIVE_E2E_NS_SUFFIX`) and `openConsole`'s per-page fresh context, and shares the correlation ID across its own tests through module state in one worker process | `playwright.live-kind.config.ts`, `helpers.ts` |
| Lane scope | The audit read exists in **both** matrix topologies (no fleet-only gate); all shared configs (`playwright.live.config.ts`, v15) use `testDir e2e/live`, so the whole file is gated to the disposable Kind lane on `LIVE_E2E_SETUP_MANIFEST` (set only by `e2e-live.yml`); the deny persona additionally gates on `LIVE_E2E_KEYCLOAK_USERNAME` (never unset in this lane → no allowlisted skips anywhere) | configs, `e2e-live.yml` env steps, `skip-allowlist.json` convention |
| Fixtures | One new line in `e2e/live/scripts/fixtures.list` (`console-e2e-audit-lifecycle|statefulset-pvc-failure`) — the documented single source of truth shared with `teardown-fixtures.sh`. Minimal, localized; sibling merge conflicts expected and accepted. No workflow edits; the only lane-script change is the matching mock-llm selector the new fixture requires | `fixtures.list` header, `deploy-mock-llm.sh` |

## 1. Scope decisions

| Decision | Choice | Rationale |
|---|---|---|
| New file | `e2e/live/audit-lifecycle.spec.ts` (sibling to `cluster-registry.spec.ts`) | #215 precedent; prefer new spec files over editing shared ones |
| Remediation shape | Full lifecycle (investigate → decision → approve → execute → verify → Complete) on the dedicated **statefulset-pvc** fixture | Enriches the trail with the canonical phases incl. **Approval** (human actor + `acting_user`, AU-3) and Execution/Effectiveness; the canonical approval policy classifies StatefulSet as a sensitive resource and **always** requires human approval (helpers.ts `assertApprovalGateReachable` doc; `approval-gate.spec.ts` approve path), making the AU-3 anchor deterministic. A production crashloop (Deployment) fixture was rejected: canonical policy can auto-approve high-confidence production incidents, which would make the human-approval anchor policy-dependent |
| Wire-level proofs | Capture the real JSON envelope for every journey (200/403/404) and assert the rendered provenance (paging/completeness/retention strings, event ids, attribution) derives **verbatim** from it | SOC2 CC7.2 verbatim-provenance; presentation cannot invent values it never received |
| Assertions on phases | Every rendered phase heading ∈ the frozen canonical vocabulary; Approval group present with human attribution; NO hardcoded full-phase-set assertion | Real phase set is service-determined at runtime; over-pinning invites false failures |

## 2. Files

1. `e2e/live/scripts/fixtures.list` — add `console-e2e-audit-lifecycle|statefulset-pvc-failure`.
2. `e2e/live/audit-lifecycle.spec.ts` — new (tests below).
3. `docs/tests/214/IMPLEMENTATION_PLAN.md` — this plan.
4. `e2e/live/README.md` — the Suite layout table gains the #214 row (the reviewed-by-default map of what the nightly proves).
5. `e2e/live/scripts/deploy-mock-llm.sh` — one `console_e2e_audit_lifecycle` interactive selector (the same 3-deep investigate → discover → present_decision chain and deterministic `fix-statefulset-pvc-v1` decision as the approval fixture, keyworded to the suffixed audit namespace) plus its entry in the confidence override loop (CodeRabbit review: without the selector the namespace falls back to the default registry, which has no StatefulSet PVC scenario, and the seeding remediation cannot run).
6. `playwright.live-kind.config.ts` — widen the per-test timeout ceiling by a 240s additive term: the audit seeding test stacks more bounded wait segments than the formula's original full-remediation shape (mandatory approval gate, RR-name poll, five kubectl ground-truth checks), and a slow-but-honest run must outlive their realistic sum instead of dying inside a swallowed bounded wait.

No changes to `e2e-live.yml`, `skip-allowlist.json`, helpers, or any shared spec. No CHANGELOG entry: the #215 precedent (#299) added none for a test-only live-lane spec.

## 3. Control-objective mapping (drives the assertions)

| Control | Assertion |
|---|---|
| FedRAMP AU-3 | Approval-phase event renders human actor kind + non-empty `Actor` and `Acting user` fields, per-event typed fields (Event ID/Phase/Action/Outcome/Actor kind), never a merged or invented identity |
| FedRAMP AC-6 | reader-user (valid token, no `kubernaut_get_audit_trail`) gets the server-authoritative typed 403 rendered as Access denied with zero records — wire-proofed as `state: forbidden`, not 401/proxy |
| FedRAMP AU-9 | Strictly read-only surface: no write/delete/edit/clear/export affordance anywhere on the audit screens; no raw `event_data` or payload viewer |
| FedRAMP SI-10 | Unknown correlation renders the typed 404 `not_found` as Missing — never another record's events or a synthesized value |
| SOC2 CC7.2 | Reconstructed lifecycle rendered verbatim from the captured wire envelope: phase groups in the canonical vocabulary, newest-first within groups, `Paging`/`Completeness`/`Retention` strings derived from the typed fields |
| OWASP ASVS V4.x/V5 | Authorization enforced server-side per request (browser never receives records for the deny persona); fail-closed client mapping on every ambiguity |

## 4. Test matrix (all in the new spec file)

| # | Test | Journey |
|---|---|---|
| 1 | seeds a real remediation lifecycle | drive the statefulset-pvc fixture through investigation, approval (deterministically required: StatefulSet is a sensitive resource under the canonical policy), execution, verification; capture RR name = correlation ID (module state) |
| 2 | reconstructs the lifecycle (authorized) | deep-link `/audit?correlation=<rr>`; poll with the real resubmit affordance (audit flush latency); assert verbatim reconstruction + AU-3 + AU-9 + Load-more present exactly when wire `has_more` |
| 3 | later-page event resolution and back | API-level `limit=1` page 1 → `next_cursor` → page 2 (identical `total`, disjoint events); deep-link an event from page 2 via `AuditEventLiveScreen`; Back returns to the scoped list with the correlation preserved |
| 4 | deny persona (fresh context, reader-user) | typed 403 wire-proof + Access denied, zero records |
| 5 | unknown correlation | typed 404 `not_found` wire-proof + Missing, zero records, URL preserved |

## 5. Confidence score

**0.78.** Contract, personas, correlation identity, wiring, lane conventions and the #215 precedent are verified first-hand (source-read, not assumed). Residual uncertainty is runtime-observable only: real event volume/phase set per correlation, audit-flush latency (polled with the real affordance), exact approver identity string in `acting_user` (asserted non-empty + human kind, not hardcoded), and mock-LLM workflow-selection reliability on this fixture — proven nightly by the identical scenario in `approval-gate.spec.ts`’s approve path (same fixture type, same investigate message, same workflow constant, both topologies) and `autonomous-fix.spec.ts`. **Mitigations:** every wire-dependent assertion derives from the captured envelope rather than literals.

## 6. Out of scope (documented in the spec header)

- Live staging of the drift never-append behavior (infeasible without fabricating audit records; pinned by `audit-live.test.tsx` + `audit.production.spec.ts`).
- UI `Load more events` continuation with >200 real events (real remediations stay under one page; the button is asserted present iff the wire says `has_more`).
- Compliance-evidence export and trusted capability source (#168 follow-ups, upstream contracts pending).

## 7. CodeRabbit review round 1 (PR #304) — triage and fix plan

Triage (verified against the worktree, not taken from the comment text):

| Finding | Severity | Verified cause | Fix |
|---|---|---|---|
| The audit lifecycle namespace has no mock-llm selector | Major | `deploy-mock-llm.sh` routes interactive flows by namespace-keyword selectors (`emit_interactive_selector`, keywords = suffixed fixture namespaces). The list (lines 320-384) has an approval/decline/dismiss family but **no** `console_e2e_audit_lifecycle` entry, so the audit spec's chat investigation falls to the image's default registry — which the script's own header (lines 98-103) says carries no StatefulSet PVC scenario. The seeding remediation — and every dependent audit journey — could not run in the mock-LLM lane. Additionally, the confidence override loop (lines 86-95) must list the selector, or AA's human-review routing blocks the workflow select (confidence 0 without it) | Add `emit_interactive_selector console_e2e_audit_lifecycle …` for `console-e2e-audit-lifecycle-<suffix>`, StatefulSet/kv-store, `fix-statefulset-pvc-v1` (same shape as the approval fixture's selector — the deterministic-approval contract the spec relies on), and add the selector name to the confidence override loop |
| The deterministic re-read requires sampling the transient loading state | Minor | `audit-live.tsx` `load()` sets `loading` (and `data-read-state="loading"`) and clears it in `finally` with no minimum duration; a fast AF response can return the panel to `ready` between the samples of the previous `.not.toBe("ready")` transition poll (Playwright's default cadence starts near 100ms — a sub-100ms in-cluster response slips through) → the poll fails after 10s although the read succeeded | Drop the sampled-transition poll. The revision guard makes the resubmitted read the latest applied one, so awaiting the captured `settled` response for this click — then waiting for the panel to settle `ready` — proves wire/DOM consistency without requiring any transient to be observable |

Consolidated changes (implementation): the two fixes above, plus plan-doc accuracy updates (`deploy-mock-llm.sh` added to the file list; the fixtures preflight row no longer claims "no lane-infra changes" — the selector is the one lane-script change the new fixture requires).
