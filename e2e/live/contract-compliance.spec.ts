import { test, expect } from "@playwright/test";
import {
  openConsole,
  sendChatMessage,
  waitForInvestigationSummaryOrFailure,
  REAL_INVESTIGATION_TIMEOUT_MS,
  oomkillTarget,
  oomkillInvestigateMessage,
  crashloopTarget,
  crashloopInvestigateMessage,
  CRASHLOOP_WORKFLOW,
  CRASHLOOP_ALTERNATIVE_WORKFLOWS,
  fixtureNamespace,
  startPeriodicScreenshots,
  revealDecisionControlsOnPanel,
} from "./helpers";

/**
 * ADR-009 / docs/integration-guide.md "Minimal Implementation Checklist".
 *
 * Each test below asserts one checklist line item against the real,
 * running API Frontend in the preserved `fullpipeline` cluster — the
 * mocked suite (e2e/standalone.spec.ts) asserts the console's *reaction* to
 * a fabricated payload; this suite asserts the *real* payload actually
 * matches the contract those fabrications assume.
 *
 * Trigger scenario: `sse`/`rrContext` use a dedicated, per-test
 * `memory-eater` Deployment kept permanently OOMKilled/CrashLoopBackOff in
 * its own `console-e2e-contract[-N]` namespace (see helpers.ts's
 * `oomkillTarget` for why each test gets its own target instead of sharing
 * kubernaut-system/memory-eater) — those two tests only need *some*
 * investigation to start, not a specific RCA/workflow shape.
 *
 * `summary` instead uses `crashloopTarget` (kubernaut-console#54): this test
 * asserts on the *actual* RCA/workflow-selection content, which a real LLM
 * against the synthetic memory-eater fixture answers non-deterministically
 * (sometimes declining to recommend any workflow at all). See
 * `crashloopTarget`'s doc comment in helpers.ts for why this real,
 * `kubernaut-demo-scenarios`-derived scenario is deterministic instead.
 *
 * The lane uses a configured real LLM, so assertions check the documented
 * payload shape and real catalog membership rather than provider-specific
 * confidence or wording.
 */
// fixtureNamespace() appends LIVE_E2E_NS_SUFFIX (set by
// scripts/setup-fixtures.sh) — see its doc comment in helpers.ts for why a
// fixed namespace name fights RemediationOrchestrator's own circuit breakers
// across repeated runs.
const TARGETS = {
  sse: oomkillTarget(fixtureNamespace("console-e2e-contract")),
  rrContext: oomkillTarget(fixtureNamespace("console-e2e-contract-2")),
  summary: crashloopTarget(fixtureNamespace("console-e2e-contract-3")),
};

// Real-backend budget for UI that renders AFTER the investigation_summary
// artifact (workflow cards, investigation banner context): these arrive one
// discover_workflows + present_decision hop later (~6.6s observed on the
// fleet lane, 2026-12-08) and race Playwright's default 5s expect timeout.
// Generous on purpose — under fleet load the hop can take longer than the
// observed minimum.
const WORKFLOW_CARDS_TIMEOUT_MS = 60_000;

test.describe("Contract compliance — integration-guide.md checklist", () => {
  // See startPeriodicScreenshots' doc comment (helpers.ts) — this suite's own
  // screenshot/video/trace config is all on-failure only, so a passing run
  // would otherwise leave zero visual record to sanity-check against.
  let stopScreenshots: () => void = () => {};
  test.beforeEach(async ({ page }, testInfo) => {
    stopScreenshots = startPeriodicScreenshots(page, testInfo.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase());
    await openConsole(page);
  });
  test.afterEach(async ({ page }) => {
    stopScreenshots();
    // Terminal cleanup (kubernaut-console#54, found live 2026-08-05;
    // re-found on the fleet lane 2026-12-08): any test that started an
    // investigation must close its session. A failed assertion below
    // used to skip the inline "No action needed" click, leaving a
    // decision-pending interactive session that KA only force-cancels
    // at its 10-minute inactivity TTL — by which time AIAnalysis has
    // already failed the RR (ManualReviewRequired) and the session
    // manager's dedup can degrade the next run of this test (stale
    // session_active/early_rca fallback). "No action needed"
    // (kubernaut_complete_no_action) is available regardless of whether
    // a workflow was found and cleanly terminates the session; a test
    // that already terminal-closed its own session simply has no button
    // left. Best-effort: a hard page failure must not mask the test's
    // own result.
    try {
      const noActionButton = page.getByRole("button", { name: "No action needed" });
      // The 2s isVisible() probe here raced the discover_workflows +
      // present_decision hop (~5.4s observed on the fleet lane) and left a
      // decision-pending session un-terminal-closed on a PASSING run
      // (fleet lane 2026-12-08 RCA: the next suite run on the same
      // deterministic non-terminal RR then joined the stale session and
      // got no investigation_summary at all). If an investigation engaged
      // (PhaseIndicator mounted), give the button a real budget — but stop
      // waiting once the session is already terminal (Complete/Failed/
      // Timed Out — PhaseIndicator's full terminal-phase set), so a test
      // that closed its own session doesn't burn the full timeout here.
      await expect(async () => {
        const phase = (await page.locator(".kn-phase-label").textContent().catch(() => null))?.trim();
        if (phase && /^(Complete|Failed|Timed Out)$/.test(phase)) return;
        // Decision controls render only on the investigation panel; the
        // detached popover suppresses them behind its "Open panel →" CTA.
        await revealDecisionControlsOnPanel(page);
        expect(await noActionButton.count()).toBeGreaterThan(0);
      }).toPass({ timeout: 30_000, intervals: [1_000] });
      if (await noActionButton.isVisible().catch(() => false)) {
        // Bounded + swallowed: a best-effort cleanup click must never
        // stall or fail a passing test (the button can vanish between
        // the poll above and this click, e.g. session TTL force-cancel).
        await noActionButton.click({ timeout: 5_000 }).catch(() => {});
      }
    } catch {
      // page already closed — nothing to clean up
    }
  });

  test("[checklist] SSE streaming endpoint at /a2a/ + status events with type metadata", async ({ page }) => {
    const sseResponse = page.waitForResponse(
      (res) => res.url().includes("/a2a/") && res.status() === 200,
      { timeout: REAL_INVESTIGATION_TIMEOUT_MS },
    );
    await sendChatMessage(page, oomkillInvestigateMessage(TARGETS.sse));
    const res = await sseResponse;
    expect(res.headers()["content-type"]).toContain("text/event-stream");

    // Reasoning/tool-call entries only ever reach the DOM via status-update
    // events carrying a `type` metadata field (ThinkingPanel) — their
    // presence is itself proof the contract's `type` field is populated.
    // Unlike the tests below, this only needs the stream to carry *some*
    // status content, not a well-formed investigation_summary — so it is
    // This assertion only needs a status event, not a completed RCA artifact.
    await expect(page.getByTestId("thinking-body")).toBeVisible({ timeout: REAL_INVESTIGATION_TIMEOUT_MS });
  });

  test("[checklist] RR context metadata on status events populates the investigation banner", async ({ page }) => {
    await sendChatMessage(page, oomkillInvestigateMessage(TARGETS.rrContext));
    await waitForInvestigationSummaryOrFailure(page);

    const context = page.getByTestId("investigation-context");
    await expect(context).toBeVisible({ timeout: WORKFLOW_CARDS_TIMEOUT_MS });
    // rr_id is opaque/generated per-run; namespace/resource are this test's
    // own dedicated, always-on real target (see TARGETS above).
    await expect(context.getByLabel(/^Namespace:/i)).toContainText(TARGETS.rrContext.namespace);
    await expect(context.getByLabel(/^Resource:/i)).toContainText(`${TARGETS.rrContext.kind}/${TARGETS.rrContext.name}`);
  });

  test("[checklist] investigation_summary artifact carries RCA + real workflow options", async ({ page }) => {
    await sendChatMessage(page, crashloopInvestigateMessage(TARGETS.summary));
    await waitForInvestigationSummaryOrFailure(page);

    // A real LLM's exact confidence value is not pinned (observed 0.75-0.97
    // for this identical scenario across runs — see kubernaut#1935/#1939) —
    // assert the shape (RCACard.tsx renders the raw decimal, e.g.
    // "Confidence: 0.92", never a formatted percentage) rather than a value.
    // Found (2026-08-07): the real LLM's own causal-chain array can itself
    // contain an entry whose text incidentally reads "Confidence: 0.95,
    // severity: critical" — an unscoped page.getByText(/Confidence: .../)
    // then matches both that entry and RCACard's own metadata footer,
    // tripping Playwright's strict mode. Scope to the metadata footer's
    // stable testid instead of relying on the causal chain's LLM-authored
    // (and therefore non-deterministic) text staying disjoint from this
    // pattern.
    await expect(page.getByTestId("rca-metadata")).toContainText(/Confidence: 0\.\d+/);
    // Token fields are optional with real providers, but the redundant RR
    // label must never return when the metadata footer is rendered.
    await expect(page.getByTestId("rca-metadata")).not.toContainText(/\bRR:/);
    await expect(page.getByTestId("causal-chain")).toBeVisible();

    // Recommended workflow is deterministic (crashloop-rollback-v1 is the
    // only catalog entry purpose-built for this exact fault shape — see
    // CRASHLOOP_WORKFLOW's doc comment); the cited alternative is not, so
    // accept either real catalog alternative. Scoped to the workflow-card
    // testid rather than a bare page.getByText: the causal-chain list above
    // already renders the same workflow name in its own
    // "<name> (confidence: NN%)" bullet, so an unscoped text locator matches
    // twice and trips Playwright's strict mode.
    //
    // The recommended card is specifically `.first()` (WorkflowCards.tsx
    // renders `recommended` before the ruled-out `alternatives.map(...)`):
    // a ruled-out alternative's own rationale text can legitimately mention
    // "crashloop-rollback-v1" by name (e.g. "less specific than
    // crashloop-rollback-v1"), so the unscoped `workflowCards.getByText(...)`
    // resolves to 2 elements and trips strict mode (confirmed live,
    // 2026-08-05). Same reasoning for `.first()` on the alternatives check —
    // we only need to confirm *some* real alternative rendered, not count
    // every mention.
    const workflowCards = page.getByTestId(/^workflow-card-/);
    // Workflow cards arrive one discover_workflows + present_decision hop
    // AFTER the investigation_summary artifact that
    // waitForInvestigationSummaryOrFailure returns on (observed ~6.6s
    // later on the fleet lane, 2026-12-08 first post-triage-fix run: the
    // RCA renders first, discovery completes after it) — Playwright's
    // default 5s expect timeout races that hop and failed 1.5s early.
    // Real-backend budget, same convention as approval-gate.spec.ts.
    // Decision controls render only on the investigation panel; the
    // detached popover suppresses them behind its "Open panel →" CTA.
    await expect(async () => {
      await revealDecisionControlsOnPanel(page);
      expect(await workflowCards.count()).toBeGreaterThan(0);
    }).toPass({ timeout: WORKFLOW_CARDS_TIMEOUT_MS, intervals: [1_000] });
    await expect(workflowCards.first()).toBeVisible({ timeout: WORKFLOW_CARDS_TIMEOUT_MS });
    await expect(workflowCards.first().getByText(CRASHLOOP_WORKFLOW)).toBeVisible({ timeout: WORKFLOW_CARDS_TIMEOUT_MS });
    await expect(
      workflowCards.getByText(new RegExp(CRASHLOOP_ALTERNATIVE_WORKFLOWS.join("|"))).first(),
    ).toBeVisible({ timeout: WORKFLOW_CARDS_TIMEOUT_MS });

    // Terminal cleanup moved to this file's afterEach: a failed
    // assertion above used to skip the inline "No action needed" click,
    // leaving the decision-pending session to AIAnalysis's 10-minute
    // timeout (RR -> ManualReviewRequired). See afterEach for the full
    // rationale (kubernaut-console#54).
  });

  // No audit telemetry test: the console used to emit a client-side
  // /a2a/telemetry/audit beacon (emitAuditEvent(), removed 2026-08-02).
  // Running this suite against a real AF surfaced that the endpoint was
  // never implemented upstream (a real 404) — and closer inspection showed
  // the beacon was redundant for every MCP-backed decision anyway: approve/
  // decline/escalate/dismiss/execute_workflow already go through a real,
  // authenticated MCP call (kubernaut_approve, kubernaut_select_workflow,
  // etc.) that a compatible backend's own audit emitter should capture with
  // better provenance than a client-asserted beacon (see AF's
  // EventUserDecision/EventToolExecuted catalog for a reference). See
  // docs/integration-guide.md's "Audit Trail" section for the current
  // (server-side-only) contract.
});
