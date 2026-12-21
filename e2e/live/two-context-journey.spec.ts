import { test, expect } from "@playwright/test";
import {
  REAL_INVESTIGATION_TIMEOUT_MS,
  REAL_VERIFICATION_TIMEOUT_MS,
  crashloopInvestigateMessage,
  crashloopTarget,
  fixtureNamespace,
  getRemediationRequestForTarget,
  sendChatMessage,
  startPeriodicScreenshots,
  statefulsetPvcFailureInvestigateMessage,
  statefulsetPvcFailureTarget,
} from "./helpers";
import {
  countInvestigationInvokes,
  countKeepaliveCancels,
  expectInvestigationSessionExists,
  expectNavLiveCount,
  fetchSessionIdentity,
  findCaseByTarget,
  isTerminalRRPhase,
  openChatEntryPane,
  openWorkspaceCasePanel,
  spaGoto,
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
 * /oauth2/userinfo, never the mount-hidden `.kn-header-avatar`).
 *
 * Terminal state is asserted via RR terminal phase ONLY (§5.2). Terminal
 * follow-up Q&A is excluded from this journey entirely (per the
 * 2026-12-19 design record it is AF-managed behind kubernaut#2884; its
 * console consumption is tracked at #397, and its qualification travels
 * with that work, not here).
 *
 * Sequencing (plan §7): the J-1..J-2 chat-entry leg has no #310
 * dependency and runs on any main-HEAD lane. The J-3..J-7 two-pane leg
 * requires the #310 deployed flip (a release containing #308 qualified for
 * the workspace conversation surface) and is gated on
 * LIVE_E2E_310_WORKSPACE_FLIP=1; without it the leg skips and MUST appear
 * in skip-allowlist.json (the lane's skip gate makes the hold visible,
 * never silent).
 *
 * Fixture budget: two independent fixture classes per the plan §1 —
 * console-e2e-339-a (crashloop) for pane A / RR-A and
 * console-e2e-339-b (statefulset-pvc-failure) for pane B / RR-B — each
 * keyword-matched by its own mock-llm interactive selector
 * (console_e2e_339_a / console_e2e_339_b, the #316 discipline). The
 * journey EXECUTES remediations (J-5/J-7), which heals both fixtures, so
 * this file MUST sort AFTER the interruption matrix
 * (two-context-interruption-matrix.spec.ts) in the same run: the matrix
 * never executes a workflow and must investigate unhealed fixtures.
 *
 * Control objectives carried by the assertions below:
 *   FedRAMP AU-2/AU-3 — every RR's lifecycle is observable end-to-end from
 *                   backend-authoritative state (RR CR + InvestigationSession
 *                   CR), with the journey record's per-RR attribution
 *   FedRAMP AC-12  — session arbitration is explicit and observable: one
 *                   principal, two concurrent interactive sessions, each
                   pane's gates acting only on its own RR
 *   SOC2 CC6.1     — two same-principal dispatches through two per-pane
 *                   clients stay RR-correct (P-1 verification at the
 *                   deployed surface; ADR-014 §7)
 */

/** The #310 deployed-flip gate for the workspace leg (J-3..J-7). */
const workspaceFlipEnabled = process.env.LIVE_E2E_310_WORKSPACE_FLIP === "1";

test.describe("#339 two-context journey (J-1..J-7)", () => {
  test("J-1..J-2: one verified principal; the chat-entry pane's investigation creates RR-A and only RR-A", async ({ page }) => {
    const nsA = fixtureNamespace("console-e2e-339-a");
    const nsB = fixtureNamespace("console-e2e-339-b");
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-journey-j2");
    try {
      // J-1 — the principal signs in once in the frame. Identity is
      // asserted at the page-scoped identity authority (#309/#325): the
      // proxy's same-origin /oauth2/userinfo — a backend observation of
      // the proxy's session claims, never a UI rendering. One verified
      // subject, one sid: per-pane isolation comes from each pane's own
      // conversation id and drawer (asserted backend-side below), not
      // from distinct session generations.
      await page.goto("/");
      const identity = await fetchSessionIdentity(page);
      expect(identity.status).toBe(200);
      expect(identity.claims, "the proxy must return verified session claims").not.toBeNull();
      const claims = identity.claims!;
      const subject = claims.preferred_username ?? claims.sub;
      expect(subject, "a verified subject claim must exist").toBeTruthy();
      expect(typeof claims.sid, "exactly one proxy session id (sid) shared by every pane").toBe("string");
      test.info().annotations.push({ type: "note", description: `J-1 verified principal: ${String(subject)} (sid ${String(claims.sid)})` });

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
      test.info().annotations.push({ type: "note", description: `J-2 RR-A: ${rrA.name} (phase ${rrA.phase})` });

      // Rule-10 live-count projection: exactly one live session.
      await expectNavLiveCount(page, 1);

      // RR-B does not exist yet (backend).
      expect(getRemediationRequestForTarget(nsB), "no RR may exist for pane B's target before J-3").toBeNull();
    } finally {
      stopScreenshots();
    }
  });

  test("J-3..J-7: two panes of one frame — presenter alternation, bounded action, status observation, cleanup", async ({ page }) => {
    test.skip(
      !workspaceFlipEnabled,
      "J-3..J-7 require the #310 deployed flip (LIVE_E2E_310_WORKSPACE_FLIP=1): the workspace conversation host must be qualified-release before the workspace leg runs (plan §1; skip-allowlisted)",
    );
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2 + REAL_VERIFICATION_TIMEOUT_MS + 300_000);

    const nsA = fixtureNamespace("console-e2e-339-a");
    const nsB = fixtureNamespace("console-e2e-339-b");
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-journey-j3-7");
    const cancels = countKeepaliveCancels(page);
    const invokes = countInvestigationInvokes(page);
    try {
      // J-1/J-2 setup (same principal, pane A on the crashloop fixture).
      await page.goto("/");
      const identity = await fetchSessionIdentity(page);
      expect(identity.status).toBe(200);
      const subject = identity.claims?.preferred_username ?? identity.claims?.sub;
      test.info().annotations.push({ type: "note", description: `J-1 verified principal: ${String(subject)}` });

      await openChatEntryPane(page);
      await sendChatMessage(page, crashloopInvestigateMessage(crashloopTarget(nsA)));
      const rrA = await waitForRRPhase(nsA, (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectInvestigationSessionExists(rrA.name);
      await expectNavLiveCount(page, 1);

      // J-3 — pane B (the workspace leg): a server-verified case
      // relationship. The seeded case for fixture B is resolved from the
      // server-authoritative case list (matched by fixture identity,
      // never by list order); its workspace route carries the auto-opened
      // session with the seeded "Investigate case" draft — the driver
      // replaces the draft with the deliberate investigate message.
      const caseB = await findCaseByTarget(page, nsB);
      await openWorkspaceCasePanel(page, caseB.id);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB)));
      const rrB = await waitForRRPhase(nsB, (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectInvestigationSessionExists(rrB.name);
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

      // J-4 — cross-observation by alternating presenters. The
      // newest-presents sequencing (PR #391's routeSelection supersede,
      // pinned by IT-CONSOLE-POPOVER-058/059) is asserted as it resolves,
      // never a stale selection: navigating A's case route makes A the
      // presented pane at the seat and auto-pops B out into the popover
      // (rule 3); each presented surface carries ONLY its own RR's
      // content (G4/G5 — no cross-RR bleed).
      await spaGoto(page, `/investigations/workspace/${encodeURIComponent(rrA.name)}`);
      const seat = page.locator(".kn-chat-panel-seat");
      const popover = page.locator(".kn-chat-popover");
      await expect(seat).toContainText(crashloopInvestigateMessage(crashloopTarget(nsA)), { timeout: REAL_INVESTIGATION_TIMEOUT_MS });
      await expect(seat).not.toContainText(statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB)));
      // B auto-popped-out into the popover (rule 3: navigate-away from a
      // live investigation detaches it) and presents only its own content.
      await expect(popover).toContainText(statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB)), { timeout: REAL_INVESTIGATION_TIMEOUT_MS });
      await expect(popover).not.toContainText(crashloopInvestigateMessage(crashloopTarget(nsA)));

      // Back to B: the route wins again; A is displaced still live.
      await spaGoto(page, `/investigations/workspace/${encodeURIComponent(rrB.name)}`);
      await expect(seat).toContainText(statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB)), { timeout: REAL_INVESTIGATION_TIMEOUT_MS });
      await expectNavLiveCount(page, 2);
      const rrAAfterAlternation = getRemediationRequestForTarget(nsA);
      expect(rrAAfterAlternation?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAAfterAlternation?.phase ?? "")).toBe(false);

      // J-5 — bounded action on A while B investigates. Present A at its
      // seat, then Execute the recommended workflow on RR-A (approve if
      // the gate requires it). RR-B's driver, stream, and status stay
      // live and untouched: both panes dispatch through their OWN
      // per-pane McpClient (P-1 verification at the deployed surface —
      // ADR-014 §7), so acting on A can never disturb B's session.
      await spaGoto(page, `/investigations/workspace/${encodeURIComponent(rrA.name)}`);
      await expect(seat).toContainText(crashloopInvestigateMessage(crashloopTarget(nsA)), { timeout: REAL_INVESTIGATION_TIMEOUT_MS });
      const invokesBeforeAction = invokes.count();
      const executeButton = page.getByRole("button", { name: /^Execute /i });
      await expect(executeButton).toBeVisible({ timeout: REAL_INVESTIGATION_TIMEOUT_MS });
      await executeButton.click();
      const confirmButton = page.getByRole("button", { name: /^Execute now/i });
      if (await confirmButton.isVisible({ timeout: 3_000 }).catch(() => false)) {
        await confirmButton.click();
      }
      // RR-A progresses past investigation (Executing or later) — backend.
      const rrAExecuting = await waitForRRPhase(
        nsA,
        (phase) => phase !== "Investigating" && phase !== "",
        REAL_VERIFICATION_TIMEOUT_MS,
      );
      test.info().annotations.push({ type: "note", description: `J-5 RR-A progressed to ${rrAExecuting.phase} while RR-B investigates` });
      // RR-B untouched: same RR, still non-terminal, and the deliberate
      // actions on A added ZERO /a2a/invoke sends for B (G5).
      const rrBDuringA = getRemediationRequestForTarget(nsB);
      expect(rrBDuringA?.name).toBe(rrB.name);
      expect(isTerminalRRPhase(rrBDuringA?.phase ?? "")).toBe(false);
      expect(invokes.count() - invokesBeforeAction, "acting on pane A must not send through pane B's session").toBe(0);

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
      await spaGoto(page, `/investigations/workspace/${encodeURIComponent(rrB.name)}`);
      await page.getByRole("button", { name: "Cancel investigation" }).click();
      await waitForTerminalRR(nsB, REAL_INVESTIGATION_TIMEOUT_MS);
      await expectNavLiveCount(page, 0);
      expect(cancels.per(rrA.name), "RR-A ended explicitly — zero abandonment POSTs").toBe(0);
      expect(cancels.per(rrB.name), "RR-B was cancelled explicitly — zero abandonment POSTs").toBe(0);
    } finally {
      stopScreenshots();
    }
  });
});
