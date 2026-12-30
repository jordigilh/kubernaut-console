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

**#519's regression-window evidence (folded in from the helios08 session's tracker):** last green run 50462102366 (Dec 19) → first red 50600085913 (Dec 20); operator pin `9f99757` identical, scenarios pin `3e92b8d` identical, kubernaut +3 innocuous logging commits, console + PR #376 (the chat-surface cutover, merged 13 minutes after the green run started) — prime suspect at ~70% confidence. The cutover hypothesis maps onto this census's render-side branch: if the artifact ARRIVES but does not render, the fault is at the `AgentBubble`/`useChat` gates above. The two closing probes (delivery-vs-render trace; surviving signal_statefulset match attribution) run against the helios08 rebuild and classify the mode.

**Corrected failure taxonomy (from run 52719736476's job logs, pre-#515):** the "29 failures/lane" conflates classes — the fleet lane had only 2 summary-render timeouts (both `approval-gate.spec.ts` approve path, #514-steal-compatible); the local lane had ZERO summary-render timeouts (its failures: `/oauth2/userinfo` 401 session expiry mid-run, plus the dependent-spec seeding cascade). The post-#515 lane run's taxonomy delta is the decisive input.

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

**Phase 1 (RCA):** obtain a post-#515 live-lane run (owner-triggers or lab
cluster access); from its browser error-context and mock logs, classify the
summary-render failure into mode (a)/(b)/(c) above. The classification is the
Phase 1 receipt and gates Phase 2's design.

**Phase 2 (fix, per mode):**
- Mode (a): the fixture's conversation falls to a scenario whose RCA is not
  routed through the AF interactive chain — a selector/config fix in
  `deploy-mock-llm.sh` (the #301/#309 precedent: the namespace needs a
  `console_e2e_*` interactive selector with a complete typed RCA).
- Mode (b): the scripted selector payload must carry a non-empty causalChain /
  toolCallsCount (the emitter's typed RCA fields, kubernaut#2732) — a selector
  payload fix; the `hasRCAData` gate itself is deliberate and pinned by tests,
  so changing IT requires the RCA to prove the arriving payload complete and
  the gate wrong (owner escalation if so).
- Mode (c): the payload shape fails `isInvestigationSummary` — fix at the
  producer (selector payload) or the validator per the RCA; the validator is a
  plausibility gate (`investigation-summary.ts:75-81`), so a tightening there
  needs sibling sweeps over every producer.

The fix lands at the faulty layer per the in-loop scope rule; no dual mode, no
feature flag.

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
