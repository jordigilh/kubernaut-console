import { test, expect } from "@playwright/test";
import {
  REAL_INVESTIGATION_TIMEOUT_MS,
  REAL_VERIFICATION_TIMEOUT_MS,
  CRASHLOOP_WORKFLOW,
  STATEFULSET_PVC_WORKFLOW,
  approveIfRequested,
  assertApprovalGateReachable,
  crashloopInvestigateMessage,
  crashloopTarget,
  clickExecuteWorkflow,
  fixtureNamespace,
  getRemediationRequestForTarget,
  sendChatMessage,
  startPeriodicScreenshots,
  statefulsetPvcFailureInvestigateMessage,
  statefulsetPvcFailureTarget,
} from "./helpers";
import {
  awaitPaneTracksRr,
  cancelAndAwaitTerminal,
  cancelInvestigation,
  countInvestigationInvokes,
  countKeepaliveCancels,
  expectInvestigationSessionExists,
  expectNavLiveCount,
  fetchSessionIdentity,
  findCaseByTarget,
  hasNoInvestigationSession,
  isTerminalRRPhase,
  openChatEntryPane,
  openWorkspaceCasePanel,
  presentCaseAtSeatViaList,
  spaGoto,
  teardownAll,
  waitForRRPhase,
  waitForTerminalRR,
} from "./chat-surface-driver";

/**
 * #339 — the two-context/two-RR qualification journey (J-1..J-7), specced
 * per docs/tests/339/IMPLEMENTATION_PLAN.md §1 (plan v2, ratified
 * 2026-12-20) as TWO PANES OF ONE FRAME on the ADR-014 Rev 1
 * panel+popover surface.
 *
 * Assertion discipline (plan §5.1/§5.2): BACKEND-FIRST. RR phase, session
 * lifecycle, and recovery are asserted from backend-observable outcomes —
 * the RemediationRequest CR read (helpers' getRemediationRequestForTarget)
 * and the server-authoritative case list — never from the UI's rendering
 * of them. The console UI is the driver. The only UI assertions are the
 * structural ones ADR-014 Rev 1 ratifies (single presenter surfaces,
 * rule-10 live-count projection, transcript isolation on the presented
 * surface) and the page-scoped identity anchor (#309/#325 — the proxy's
 * /oauth2/userinfo, never the mount-hidden sign-out chip; the .kn-header-avatar is retired).
 *
 * Terminal state is asserted via RR terminal phase ONLY (§5.2). Terminal
 * follow-up Q&A is excluded from this journey entirely (per the
 * 2026-12-19 design record it is AF-managed behind kubernaut#2884; its
 * console consumption is tracked at #397, and its qualification travels
 * with that work, not here).
 *
 * NAVIGATION DISCIPLINE: exactly ONE real navigation opens the frame;
 * every later pane open and presenter swap is an in-app SPA action (see
 * chat-surface-driver.ts) — a real navigation fires pagehide and
 * abandonment-cancels every armed RR, destroying the journey under test.
 *
 * Seeded-case reconciliation (review round 1, finding 6): cases ARE RRs —
 * the lane's alert ingestion creates the fixture's case BEFORE any pane
 * drives it. J-2's "RR-B does not exist yet" is therefore asserted as
 * "the seeded j3b case has NO interactive session yet"
 * (hasNoInvestigationSession); pane B's J-3 investigation is what opens
 * the interactive path on that case. The runbook's §5 alert-ingestion
 * precondition applies (docs/tests/310/DEPLOYED_RUNBOOK.md).
 *
 * Sequencing (plan §7): the J-1..J-2 chat-entry leg has no #310
 * dependency and runs on any main-HEAD lane. The J-3..J-7 two-pane leg
 * requires the #310 deployed flip (a release containing #308 qualified for
 * the workspace conversation surface) and is gated on
 * LIVE_E2E_310_WORKSPACE_FLIP=1; without it the leg skips and MUST appear
 * in skip-allowlist.json (the lane's skip gate makes the hold visible,
 * never silent).
 *
 * Fixture budget: per-cell v3 fixtures (the #339 first-run triage
 * isolation ruling) — console-e2e-339-j1a (crashloop) for the
 * J-1..J-2 leg's pane A / RR-A, and console-e2e-339-j3a (crashloop) +
 * console-e2e-339-j3b (statefulset-pvc-failure) for the J-3..J-7 leg's
 * pane A / pane B — each keyword-matched by its own mock-llm
 * interactive selector (the #316 discipline). The
 * journey EXECUTES remediations (J-5/J-7), which heals both fixtures, so
 * this file MUST sort AFTER the interruption matrix
 * (two-context-interruption-matrix.spec.ts, which never executes a
 * workflow) in the same run. Requires LIVE_E2E_NS_SUFFIX on repeat runs
 * (RO's RecentlyRemediated/ConsecutiveFailures cooldowns key on the
 * target identity).
 *
 * Control objectives carried by the assertions below:
 *   FedRAMP AU-2/AU-3 — every RR's lifecycle is observable end-to-end from
 *                   backend-authoritative state (RR CR + InvestigationSession
 *                   CR), with the journey record's per-RR attribution
 *   FedRAMP AC-12  — session arbitration is explicit and observable: one
 *                   principal, two concurrent interactive sessions, each
 *                   pane's gates acting only on its own RR
 *   SOC2 CC6.1     — two same-principal dispatches through two per-pane
 *                   clients stay RR-correct (P-1 verification at the
 *                   deployed surface; ADR-014 §7)
 */

/** The #310 deployed-flip gate for the workspace leg (J-3..J-7). */
const workspaceFlipEnabled = process.env.LIVE_E2E_310_WORKSPACE_FLIP === "1";

test.describe("#339 two-context journey (J-1..J-7)", () => {
  test("J-1..J-2: one verified principal; the chat-entry pane's investigation creates RR-A", async ({ page }) => {
    // OCR round 16: explicit worst-case budget — the config's generous default
    // tracks the investigation env var, but sibling-cell discipline sets the
    // budget where the cell itself knows it (one investigation + session
    // waits + teardown).
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS + 120_000);
    const nsA = fixtureNamespace("console-e2e-339-j1a");
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-journey-j2");
    try {
      // J-1 — the principal signs in once in the frame. Identity is
      // asserted at the page-scoped identity authority (#309/#325): on
      // the proxy lane the same-origin /oauth2/userinfo carries the
      // verified claims exactly as the app reads them
      // (ProxyAuthProvider: additionalClaims.{sub,sid}, display name in
      // preferredUsername|user|name) — a backend observation, never a UI
      // rendering. On the token lane (Dex-token Vite server) no proxy
      // exists; the verified app surface plus the lane's Dex identity is
      // the honest observation. One verified subject, one sid (proxy
      // lane): per-pane isolation comes from each pane's own conversation
      // id and drawer (asserted backend-side below), not from distinct
      // session generations.
      await page.goto("/");
      const identity = await fetchSessionIdentity(page);
      if (identity.mode === "proxy") {
        expect(identity.status).toBe(200);
        expect(identity.subject, "a verified subject claim must exist").toBeTruthy();
        expect(identity.sid, "exactly one proxy session id (sid) shared by every pane").toBeTruthy();
        test.info().annotations.push({ type: "note", description: `J-1 verified principal: subject ${identity.subject} (display ${identity.displayName ?? "n/a"}, sid ${identity.sid})` });
      } else {
        // Token lane: assert the VERIFIED app surface — the Overview
        // level-1 heading is the #373-cutover verified-only signal
        // (local-auth.setup's own wait); the annotation records the lane
        // principal.
        await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible({ timeout: 60_000 });
        const dexUser = process.env.LIVE_E2E_DEX_USERNAME ?? "sre@kubernaut.ai (Dex token lane)";
        test.info().annotations.push({ type: "note", description: `J-1 token lane: no proxy userinfo (status ${identity.status}); verified surface asserted for Dex principal ${dexUser}` });
      }

      // J-2 — pane A (the chat-entry leg): opened from the investigations
      // panel's new-investigation affordance (openSession("") → the
      // popover composer per rule 2; no /chat and no #310 dependency).
      await openChatEntryPane(page);
      const invokes = countInvestigationInvokes(page);
      await sendChatMessage(page, crashloopInvestigateMessage(crashloopTarget(nsA)));
      // G5: the deliberate send is the ONLY invoke — opens and seedDrafts
      // never send.
      await expect
        .poll(() => invokes.count(), { timeout: 30_000 })
        .toBe(1);

      // RR-A created — ground truth is the backend RR read, never the UI.
      const rrA = await waitForRRPhase(
        nsA,
        (phase) => phase !== "" && !isTerminalRRPhase(phase),
        REAL_INVESTIGATION_TIMEOUT_MS,
      );
      await expectInvestigationSessionExists(rrA.name);
      // The pane must have OBSERVED the rr_id before this leg's teardown
      // and click actions: the abandonment gate and per-pane dispatch key
      // on the observed id, never on the backend RR's existence.
      await awaitPaneTracksRr(page, REAL_INVESTIGATION_TIMEOUT_MS);
      test.info().annotations.push({ type: "note", description: `J-2 RR-A: ${rrA.name} (phase ${rrA.phase})` });

      // Rule-10 live-count projection: exactly one live session.
      await expectNavLiveCount(page, 1);
    } finally {
      stopScreenshots();
      // J-7's no-orphans contract applies per leg too: RR-A must be
      // terminal before this file's (or the lane's) next j1a cell runs,
      // or KA's per-target session_active dedup eats the next send.
      await cancelAndAwaitTerminal(page, nsA);
    }
  });

  test("J-3..J-7: two panes of one frame — presenter alternation, bounded action, status observation, cleanup", async ({ page }) => {
    test.skip(
      !workspaceFlipEnabled,
      "J-3..J-7 require the #310 deployed flip (LIVE_E2E_310_WORKSPACE_FLIP=1): the workspace conversation host must be qualified-release before the workspace leg runs (plan §1; skip-allowlisted)",
    );
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2 + REAL_VERIFICATION_TIMEOUT_MS + 300_000);

    const nsA = fixtureNamespace("console-e2e-339-j3a");
    const nsB = fixtureNamespace("console-e2e-339-j3b");
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-journey-j3-7");
    const cancels = countKeepaliveCancels(page);
    const invokes = countInvestigationInvokes(page);
    try {
      // J-1/J-2 setup (same principal, pane A on the crashloop fixture).
      await page.goto("/");
      const identity = await fetchSessionIdentity(page);
      if (identity.mode === "proxy") {
        test.info().annotations.push({ type: "note", description: `J-1 verified principal: ${identity.subject}` });
      } else {
        await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible({ timeout: 60_000 });
        test.info().annotations.push({ type: "note", description: "J-1 token lane: verified surface asserted (no proxy userinfo)" });
      }

      await openChatEntryPane(page);
      await sendChatMessage(page, crashloopInvestigateMessage(crashloopTarget(nsA)));
      const rrA = await waitForRRPhase(nsA, (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectInvestigationSessionExists(rrA.name);
      await expectNavLiveCount(page, 1);

      // J-3 — pane B (the workspace leg): a server-verified case
      // relationship. The seeded case for fixture B is resolved from the
      // server-authoritative case list (matched by fixture identity,
      // never by list order); its workspace opens at the panel seat
      // through the list's recorded chat-action path, carrying the
      // seeded "Investigate case" draft — the driver replaces the draft
      // with the deliberate investigate message. Before pane B's send,
      // the seeded case carries NO interactive session (J-2's
      // "RR-B does not exist yet", reconciled per the header note).
      const caseB = await findCaseByTarget(page, nsB);
      await hasNoInvestigationSession(caseB.id);
      await openWorkspaceCasePanel(page, caseB.id);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB)));
      const rrB = await waitForRRPhase(nsB, (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectInvestigationSessionExists(rrB.name);
      // Pane B must be armed before the leg's presenter alternation and
      // bounded action (awaitPaneTracksRr's doc comment).
      await awaitPaneTracksRr(page, REAL_INVESTIGATION_TIMEOUT_MS);
      test.info().annotations.push({ type: "note", description: `J-3 RR-B: ${rrB.name} (phase ${rrB.phase}) via case ${caseB.id}` });

      // ADR-014 Rev 1 rule 7: the mounted route wins the presenter — pane
      // A is displaced to the registry, still live (rule-10 projection
      // reads 2). Backend: pane A's stream/status/driver untouched — RR-A
      // is still the SAME RR, still non-terminal, and no new RR appeared
      // for target A (no re-investigation side effect of the displacement).
      await expectNavLiveCount(page, 2);
      const rrAAfterDisplacement = getRemediationRequestForTarget(nsA);
      expect(rrAAfterDisplacement?.name, "RR-A identity is unchanged by pane B's open").toBe(rrA.name);
      expect(isTerminalRRPhase(rrAAfterDisplacement?.phase ?? ""), "RR-A stays live while displaced").toBe(false);

      // J-4 — cross-observation by alternating presenters. B is already
      // presented at its seat (J-3): Execute its recommended workflow
      // FIRST (CodeRabbit round 3 — the RAR only exists after
      // kubernaut_select_workflow, which the Execute click dispatches;
      // the statefulset class always requires approval, so B stops AT the
      // gate, unapproved), THEN wait for AwaitingApproval. B is now
      // decision-pending — the rule-3 pop-out liveness — so the
      // navigate-away fires deterministically (one-shot event; the
      // newest-presents sequencing from PR #391 is asserted as it
      // resolves, never a stale selection).
      await clickExecuteWorkflow(page, STATEFULSET_PVC_WORKFLOW);
      await waitForRRPhase(nsB, (phase) => phase === "AwaitingApproval", REAL_INVESTIGATION_TIMEOUT_MS);
      const seat = page.locator(".kn-chat-panel-seat");
      const popover = page.locator(".kn-chat-popover");

      // Navigate away from B's workspace to the LIST (no other route
      // opens): B auto-pops-out into the popover (rule 3).
      await spaGoto(page, "/investigations");
      await expect(popover).toContainText(statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB)), { timeout: 120_000 });
      await expect(popover).not.toContainText(crashloopInvestigateMessage(crashloopTarget(nsA)));
      await expectNavLiveCount(page, 2);

      // Open A's case route from the list: the route wins the presenter;
      // the popover closes (rule 7 window-close semantics) and B returns
      // to its route still live.
      await presentCaseAtSeatViaList(page, rrA.name);
      await expect(seat).toContainText(crashloopInvestigateMessage(crashloopTarget(nsA)), { timeout: 120_000 });
      await expect(seat).not.toContainText(statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB)));
      await expect(popover).not.toBeVisible();
      await expectNavLiveCount(page, 2);
      const rrAAfterAlternation = getRemediationRequestForTarget(nsA);
      expect(rrAAfterAlternation?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAAfterAlternation?.phase ?? "")).toBe(false);

      // Back to B: the route wins again; A is displaced still live.
      await presentCaseAtSeatViaList(page, rrB.name);
      await expect(seat).toContainText(statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB)), { timeout: 120_000 });
      await expectNavLiveCount(page, 2);

      // J-5 — bounded action on A while B investigates. Present A at its
      // seat, then Execute the recommended workflow on RR-A through the
      // #64-pinned driving helper (expected-workflow assertion +
      // discovery-gate retry — the inline click races select_workflow's
      // gates; see helpers.ts). RR-B's driver, stream, and status stay
      // live and untouched: both panes dispatch through their OWN
      // per-pane McpClient (P-1 verification at the deployed surface —
      // ADR-014 §7), so acting on A can never disturb B's session.
      await presentCaseAtSeatViaList(page, rrA.name);
      const invokesBeforeAction = invokes.bodies().length;
      await clickExecuteWorkflow(page, CRASHLOOP_WORKFLOW);
      // Canonical policy auto-approves the high-confidence crashloop class
      // (the expected path — the mock selector pins it), but the wait
      // below must survive a lane policy that gates the class
      // (CodeRabbit round 7 / synthesis H): assertApprovalGateReachable
      // fails loudly on a denied fetch (the closed RBAC gap) and
      // approves when a gate exists.
      if (await assertApprovalGateReachable(page, REAL_VERIFICATION_TIMEOUT_MS)) {
        await approveIfRequested(page);
      }
      // RR-A demonstrates EXECUTION progress (the RR phase vocabulary —
      // investigations-read.ts): Executing, Verifying, or Completed — an
      // unchanged decision phase or an unrelated terminal (Failed) does
      // not satisfy J-5.
      const rrAExecuting = await waitForRRPhase(
        nsA,
        (phase) => phase === "Executing" || phase === "Verifying" || phase === "Completed",
        REAL_VERIFICATION_TIMEOUT_MS,
      );
      test.info().annotations.push({ type: "note", description: `J-5 RR-A progressed to ${rrAExecuting.phase} while RR-B investigates` });
      // RR-B untouched: same RR, still non-terminal, and the deliberate
      // actions on A sent NOTHING carrying pane B's target (G5, OCR round
      // 16: scoped to B's target string in the request bodies — a global
      // invoke delta cannot attribute a send to a pane, and pane A's own
      // legitimate follow-up traffic must not false-fail the check).
      const rrBDuringA = getRemediationRequestForTarget(nsB);
      expect(rrBDuringA?.name).toBe(rrB.name);
      expect(isTerminalRRPhase(rrBDuringA?.phase ?? ""), "RR-B stays live while A is acted on").toBe(false);
      const bTargetName = statefulsetPvcFailureTarget(nsB).name;
      expect(
        invokes.bodies().slice(invokesBeforeAction).some((body) => body.includes(bTargetName)),
        "acting on pane A must never send a turn carrying pane B's target",
      ).toBe(false);

      // J-6 — status observation of both: each RR reports its own phase
      // independently from the backend; a terminal event for A does not
      // disturb B's channel. A completes (crashloop auto-approves in the
      // canonical production policy — the lane's mock-llm selector pins
      // the deterministic chain), B stays live.
      const rrATerminal = await waitForTerminalRR(nsA, REAL_VERIFICATION_TIMEOUT_MS);
      test.info().annotations.push({ type: "note", description: `J-6 RR-A terminal: ${rrATerminal.phase}/${rrATerminal.outcome}` });
      const rrBAfterATerminal = getRemediationRequestForTarget(nsB);
      expect(rrBAfterATerminal?.name).toBe(rrB.name);
      expect(isTerminalRRPhase(rrBAfterATerminal?.phase ?? ""), "a terminal event for A must not terminate B").toBe(false);
      await expectNavLiveCount(page, 1);

      // J-7 — cleanup: explicit terminal paths for both RRs. A is already
      // terminal; B is cancelled from its presented surface (the explicit
      // Cancel releases B's driver and cascades terminal). No keepalive
      // POST may fire for either RR in this journey — every terminal path
      // here was explicit, never an abandonment (AC-12).
      await presentCaseAtSeatViaList(page, rrB.name);
      await cancelInvestigation(page);
      await waitForTerminalRR(nsB, REAL_INVESTIGATION_TIMEOUT_MS);
      await expectNavLiveCount(page, 0);
      expect(cancels.per(rrA.name), "RR-A ended explicitly — zero abandonment POSTs").toBe(0);
      expect(cancels.per(rrB.name), "RR-B was cancelled explicitly — zero abandonment POSTs").toBe(0);
    } finally {
      stopScreenshots();
      await teardownAll(page, [nsA, nsB]);
    }
  });
});
