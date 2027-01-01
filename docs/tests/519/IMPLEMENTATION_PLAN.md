# #519 — summary-render predicate: RCA-first, staged fix

Spec of record for the #519 slice (consolidates #517, closed as its duplicate — same defect, complementary evidence). Ratified on issue #519.

## Preflight (on `fix/517-summary-render-predicate` @ 1f203215+, cut from origin/main post-#515)

**The predicate.** `waitForInvestigationSummaryOrFailure`
(`e2e/live/helpers.ts:824-836`) passes only when an element with
`data-testid="severity-accent"` is visible within
`REAL_INVESTIGATION_TIMEOUT_MS` (300s default, `helpers.ts:38`) — i.e. a full
`RCACard` (`RCACard.tsx:92`, the only emitting site). Nothing else satisfies
it: no fallback text, no plain bubble.

**The render gate.** `AgentBubble.tsx:44-47`:
`hasRCAData = hasRCA && ((causalChain?.length > 0) || toolCallsCount > 0)`;
only `hasRCA && hasRCAData` renders `RCACard` (`:112-114`). A summary-only RCA
(empty causalChain, `toolCallsCount` 0) falls back to plain text
(`rca-fallback-text`, `:93`) and deliberately does not render severity-accent
(the 2026-07-31 fix, pinned by `AgentBubble.test.tsx:117-120,138` — "avoids a
placeholder-only findings card"). Upstream of it, `useChat.ts:1594-1632`
requires an `artifact-update` DataPart with
`metadata.schema === "investigation_summary"` (or `type` decision/
investigation_summary) whose data passes `isInvestigationSummary`
(`useChat.ts:1617`); a rejected shape discards the structured fields and leaves
text-fallback only.

**Failure-mode census (from the predicate map):**
- (a) no `investigation_summary` artifact ever arrives (the #309 class-1 mode:
  default-registry RCA not routed through the AF interactive chain —
  `deploy-mock-llm.sh:347-356` records it with an EMPTY summary, runs
  48805765991/48844115615);
- (b) the artifact arrives but the RCA is summary-only (empty causalChain,
  toolCallsCount 0) → `hasRCAData` false → plain-text fallback;
- (c) the payload fails `isInvestigationSummary` at `useChat.ts:1617` →
  structured fields discarded;
- (d) the autonomous `kubernaut_remediate` path, which never emits an
  investigation_summary at all (`autonomous-fix.spec.ts:99-104`) — by design,
  not this defect.

**Regression-window evidence (from the canonical tracker's live-trace work):** last green lane run Dec 19 (50462102366) → first red Dec 20 (50600085913); operator pin `9f99757` identical, scenarios pin `3e92b8d` identical, upstream +3 innocuous logging commits, console + the chat-surface cutover (merged 13 minutes after the green run started) — the window's only substantial console change, prime suspect at ~70% confidence. The cutover hypothesis maps onto this census's render-side branch: if the artifact ARRIVES but does not render, the fault is at the `AgentBubble`/`useChat` gates above. The two closing probes (delivery-vs-render trace; surviving signal_statefulset match attribution) run against the lab-cluster rebuild and classify the mode.

**Corrected failure taxonomy (from the latest pre-scoping-fix lane run's job logs):** the "29 failures/lane" conflates classes — the fleet lane had only 2 summary-render timeouts (both `approval-gate.spec.ts` approve path, compatible with the signal-selector steal); the local lane had ZERO summary-render timeouts (its failures: `/oauth2/userinfo` 401 session expiry mid-run, plus the dependent-spec seeding cascade). The post-scoping-fix lane run's taxonomy delta is the decisive input.

**Regression window.** Recent structural changes on the render path:
`757b1e22` (#493 count-cap eviction), `15b090f0` (#497 asNullableString sweep),
`524c3aea` (#494 rarUid approval rounds in useChat), `d16a5940` (#473 approval-read
wire family), `3196cb36` (#466 backward paging), `d8eebe96` (#480 empty-refusal
naming). The lane was green three weeks before the stall; both #514's phase-rejection
stall AND this summary-render failure coexisted in runs 52613349925/52635981177 —
the summary-render failure predates #515's fix and is independent of it.

**Access gap (Phase 1 prerequisite, owner-assisted):** this session has no lab
cluster context (no `helios08` in kubeconfig) and no live-lane run is visible in
the repo's Actions at or after 1f203215 (the CI/E2E/Visual workflows that ran
are the kind-based suites, not the live lane). Phase 1 requires either lab
cluster access or a triggered post-#515 lane run; the mode classification is
DECLINED-as-unprovable from this session until one of those exists.

## §1 Design — staged: reproduce & classify, then fix at the RCA-named layer

**Phase 1 (RCA):** obtain a lane run from a cluster carrying the scoping fix (owner-triggers or lab
cluster access); from its browser error-context and mock logs, classify the
summary-render failure into mode (a)/(b)/(c) above. The classification is the
Phase 1 receipt and gates Phase 2's design.

**Phase 1 outcome (live-traced on the lab cluster, >90%, full trace on the canonical tracker's comment thread):** the failure is a variant of mode (a) — the artifact is never PRODUCED. Neither render gate is reached: KA's lifecycle is RCA submitted (legal) → "discover_workflows: using stored RCA result from autonomous investigation" → catalog queries complete → NO further tool call (the discovery-completion request, caller ka / phase workflow_discovery, matches NO console selector — interactive selectors are af-gated, signal selectors are rca-gated since the scoping fix) → it falls to the default registry, which serves a workflow the fixture never registered (d2c84d90… vs the approval fixture's fix-statefulset-pvc-v1) → the discovery loop idles → the watchdog expires → session terminal-closed, AIAnalysis Failed / InvestigationInconclusive, no investigation_summary exists. The missing-selector family — the empty-summary precedent's class 1 — a console-owned selector coverage gap.

**Phase 2 design (implemented, per the upstream 2496 pattern — test/services/mock-llm/scenarios/scenario_history_selection_2496.go:73-76):** new `emit_discovery_selector` — `caller: "ka"`, `phase: "workflow_discovery"`, `keywords: [fixture ns]` (the discriminator the default registry lacks), `tool_call: submit_result_with_workflow` with `arguments.workflow_id` (the fixture's registered uuid via `workflow_uuid`) + `root_cause_analysis{summary, severity}`; selector-level `root_cause`/`severity` mirror the interactive selectors (the typed-rebuild contract: RootCause is the gate-clearing field on the submit rebuild); the eight selectors join the confidence-0.95 override loop (the AA's human-review routing keys on cfg.Confidence).

**Fixture scope (8 selectors — the approval-gate family confirmed failing at the render gate, plus the mechanism-shared spec families widened on the live-traced class, not on observed failure):** approval, approval_decline, approval_dismiss (the approval-gate spec's 3/3 journeys — the only specs with observed summary-render timeouts), approvals_review, approvals_review_2, audit_lifecycle, lifecycle, lifecycle_oom (same investigate→discover journey shape and same fall-to-default mechanism; not themselves observed failing — widened on mechanism, per the per-fixture keyword coverage discipline). Each carries its own fixture's workflow (fix-statefulset-pvc-v1 / increase-memory-limits-v1 / crashloop-rollback-v1).

**Sibling examination (deferred residual):** the remaining interactive fixtures (cancel, contract_sse/rr/summary, full_remediation, consent_gate, 339_a/b/p/q/r/s) run the same KA discovery and also fall to the default registry after the scoping fix — the same class, but no live evidence yet that their journeys reach the discovery stall (the fleet lane's 339 failure was the oauth2-401 session expiry; contract/cancel/consent journeys did not fail at summary-render in the observed runs). `full-remediation-default-regression.spec.ts` is the sharpest edge: it drives the same investigate→discover→execute journey as the widened lifecycle pair on the same crashloop workflow, and was simply not observed (not green-for-a-reason) — deliberately deferred with the rest, one call-site line each once the live validation confirms the mechanism fix. Not widened speculatively (addition budget).

**What the suite cannot catch (watch-items for the live validation):** (a) the upstream gate actually matching/gating the new ka/workflow_discovery keyword lane as assumed; (b) the residual 12 fixtures' absence; (c) the confidence-0.95 override taking effect at runtime (the suite pins the YAML, not the running mock); (d) the payload's deliberately thin RCA field set (root_cause_analysis summary/severity, plus action_type which the discovery planner's list_workflows query needs) satisfying the submit rebuild — the sibling emitters tie contributing_factors to the typed rebuild as well (the upstream typed-rebuild contract), so the live validation specifically watches whether the discovery rebuild flags its absence; (e) the pre-existing override asymmetry (approval_dismiss and lifecycle_oom interactive selectors lack the 0.95 override their discovery twins carry) — recorded, not negatively pinned.

**Keyword-uniqueness re-keying:** the suite's uniqueness assert moves from keyword-only to (keyword, caller, phase) tuples — a fixture's interactive (af) and discovery (ka) selectors share the namespace keyword and stay distinct by the upstream caller/phase gate.

**Live validation (lab cluster, coordinated):** redeploy mock-llm from this branch per the live-validation session's environment recipe; success signal: AIAnalysis reaches a terminal phase WITH a summary (not InvestigationInconclusive) and the journeys pass the summary render.

## §2 Acceptance cells

1. **Mode-classification receipt:** the Phase 1 lane run's error-context/mock
   logs quoted in the plan amendment, naming the mode and the exact site
   (selector scenario id, or the gate line).
2. **Discriminating unit cell(s)** for the fixed layer (RED pre-fix):
   - mode (a): the deployment test suite pins the fixed selector's presence +
     payload shape (test-deploy-mock-llm.sh convention);
   - mode (b)/(c): a ui-core cell pinning the rendered outcome for the exact
     failing payload (AgentBubble/useChat conventions, `UT-CONSOLE-517-` prefix
     following the file's existing convention), with the control objective
     pinned in the test comment (FedRAMP AU-2/AU-3 for the honest-render
     contract where applicable).
3. **Live-lane E2E receipt:** a lane run green at the summary-render predicate
   (or the owner-dispositioned equivalent if the RCA lands upstream).

## §3 Gates

- UT coverage ≥90% changed lines/branches; eslint 0 errors; `tsc -b` zero
  new-error files vs the main baseline; shellcheck for touched scripts.
- OCR gate (`ocr-gate-run.sh`, then `ensemble-concurrent.sh --from origin/main
  HEAD`) before the PR; CodeRabbit full review clean; the owner merges.

## §4 Residuals

- Mode (d) (autonomous path never emits a summary) is by design, not this
  defect.
- The #514 plan §4 residuals stand unchanged.
