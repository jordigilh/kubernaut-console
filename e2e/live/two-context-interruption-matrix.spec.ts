import { test, expect } from "@playwright/test";
import {
  REAL_INVESTIGATION_TIMEOUT_MS,
  STATEFULSET_PVC_WORKFLOW,
  clickExecuteWorkflow,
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
  abortNextMcpCallFor,
  cancelAndAwaitTerminal,
  cancelInvestigation,
  captureMcpSessionIds,
  closePresentedInvestigation,
  countInvestigationInvokes,
  countKeepaliveCancels,
  dispatchPagehide,
  expectInvestigationSessionExists,
  expectNavLiveCount,
  fetchAuditLifecycle,
  fetchSessionIdentity,
  isTerminalRRPhase,
  openAdditionalChatEntryPane,
  openCaseRouteHistory,
  openChatEntryPane,
  presentCaseAtSeatViaList,
  stopStreamTurn,
  waitForRRPhase,
  waitForTerminalRR,
} from "./chat-surface-driver";

/**
 * #339 — the interruption/status-observation/recovery matrix (M-1..M-10)
 * plus the ADR-014 pane cells (P-1..P-4), specced per
 * docs/tests/339/IMPLEMENTATION_PLAN.md §2 (plan v2, ratified 2026-12-20;
 * M-1 restore side implemented per the 2026-12-20 owner disposition,
 * issuecomment 7898642744).
 *
 * Every cell asserts BACKEND-OBSERVABLE OUTCOMES ONLY (plan §5.1): RR
 * phase, session lifecycle, and recovery come from the RemediationRequest
 * CR read and the server-authoritative case list; the console UI drives
 * and is never the oracle. UI assertions are limited to ADR-014-ratified
 * structure. Terminal state is RR terminal phase ONLY (§5.2); terminal
 * follow-up Q&A is excluded (AF-managed; console consumption tracked at
 * #397 — its qualification travels there, not here).
 *
 * Dispositions (§2): M-2/M-3/M-9/M-10 are two-tab-valid and run here as
 * pane-mode cells; M-4/M-5/M-8 are pane-mode; M-6 is pane-mode primary;
 * M-7's BACKEND fencing semantics assert here while its surface
 * specifics and the terminal-presentation cells are HELD (skip-marked,
 * skip-allowlisted, citing #397 / the ADR-008 follow-up variant).
 *
 * NAVIGATION DISCIPLINE: exactly one real navigation per cell
 * (openChatEntryPane); the second pane opens WITHOUT navigating
 * (openAdditionalChatEntryPane — a real navigation fires pagehide,
 * abandonment-cancels every armed RR, and destroys the registry). The
 * deliberate exception is M-1, whose subject IS the reload's pagehide.
 *
 * M-1 SEMANTICS (review round 1, finding 2 — recorded as a finding
 * against the plan's M-1 text): a mid-investigation reload fires the
 * #340 abandonment cancellation (one keepalive POST) and the RR settles
 * terminal; the #392 restore then presents the saved conversation as
 * READ-ONLY TERMINAL HISTORY at the case's route — not as a live
 * composer (a restored investigating phase does not qualify for the
 * popover). The cell asserts those source-true semantics; the plan's
 * "backend work continues" expectation from #174 §4 is recorded in the
 * journey record as a deviation needing the #340 open decision.
 *
 * Concurrency without the #310 flip: every two-pane cell opens its second
 * pane through the panel's new-investigation affordance (the chat-entry
 * leg — no /chat, no workspace dependency), so the matrix runs on any
 * main-HEAD lane. The presented pane is the newest (PR #391
 * newest-presents); the displaced pane stays live in the registry and is
 * observed BACKEND-SIDE.
 *
 * Fixture budget: this file NEVER executes a remediation workflow, so the
 * two #339 fixtures stay unhealed for the journey, which MUST sort after
 * this file (two-context-journey.spec.ts — Playwright's default
 * alphabetical file discovery holds on the lane, which runs the whole
 * testDir; do NOT run the two files out of order). Cells reuse the two
 * suffixed namespaces; every cell's teardown CANCELS AND AWAITS terminal
 * so KA's per-target session_active dedup never bleeds into the next
 * cell. Repeat runs REQUIRE LIVE_E2E_NS_SUFFIX (RO's
 * RecentlyRemediated/ConsecutiveFailures cooldowns key on the target
 * identity; M-9 deliberately fails one nsB RR per run).
 *
 * Control objectives carried by the assertions below:
 *   FedRAMP AC-12  — session arbitration: abandonment, Stop/Cancel/close
 *                   distinctness, one keepalive POST per active RR
 *   FedRAMP AU-2/AU-3 — lifecycle observability + refusal auditing
 *   FedRAMP AC-6   — wrong-user cancellation is refused server-side
 *   SOC2 CC6.1     — per-pane client isolation under fault injection
 *   OWASP ASVS V4  — fail-closed session fencing (M-7 backend part)
 */

const nsA = () => fixtureNamespace("console-e2e-339-a");
const nsB = () => fixtureNamespace("console-e2e-339-b");

/** The deny persona is provisioned only on the Keycloak disposable lane (#215/#214 precedent). */
const denyPersonaProvisioned = Boolean(process.env.LIVE_E2E_KEYCLOAK_USERNAME);

/** The KA interactive-session capacity bound (ADR-014 §6 cap discovery). */
const maxSessions = Number(process.env.LIVE_E2E_339_MAX_SESSIONS) || 0;

/** The approval deadline budget: DefaultApprovalTimeout 15 min + investigation. */
const approvalTtlBudgetMs = Number(process.env.LIVE_E2E_339_APPROVAL_TTL_MS) || 15 * 60_000 + REAL_INVESTIGATION_TIMEOUT_MS + 300_000;

/**
 * Starts an investigation on the crashloop fixture (pane A class) and
 * waits until its RR is live. Returns the RR observation.
 */
async function startCrashloopInvestigation(page: import("@playwright/test").Page): Promise<{ name: string; phase: string }> {
  await sendChatMessage(page, crashloopInvestigateMessage(crashloopTarget(nsA())));
  const rr = await waitForRRPhase(nsA(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
  await expectInvestigationSessionExists(rr.name);
  return rr;
}

test.describe("#339 interruption/status-observation/recovery matrix", () => {
  test("M-1: reload mid-investigation — the abandonment fires once, the RR settles terminal, the restore presents read-only history", async ({ page }) => {
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m1");
    try {
      await openChatEntryPane(page);
      const rrA = await startCrashloopInvestigation(page);
      const cancels = countKeepaliveCancels(page);

      // The reload IS an abandonment event (ChatContainer's pagehide
      // covers reload): one keepalive POST for the armed RR.
      await page.reload();
      await page.waitForLoadState("domcontentloaded");
      await expect
        .poll(() => cancels.per(rrA.name), { timeout: 30_000 })
        .toBe(1);

      // Backend: the RR settles terminal (Cancelled by the abandonment
      // wiring — the #340 open decision's console-side path).
      const rrTerminal = await waitForTerminalRR(nsA(), REAL_INVESTIGATION_TIMEOUT_MS);
      expect(rrTerminal.name, "the reload must not create a second RR").toBe(rrA.name);
      test.info().annotations.push({ type: "note", description: `M-1 reload abandonment: RR ${rrA.name} → ${rrTerminal.phase} (one keepalive POST)` });

      // Restore side (#392 strand-1; owner disposition 2026-12-20): the
      // case's route presents the SAVED conversation as read-only
      // terminal history — cached text is labeled history, never
      // re-presented as a live send (G5: same RR, no re-investigation).
      // Direct route open: the list's chat action fails closed on
      // terminal rows, and a terminal case mounts NO seat (history view
      // only — the #310 runbook step-7 pattern).
      await openCaseRouteHistory(page, rrA.name);
      const history = page.locator("[data-terminal-history]");
      await expect(history).toContainText(crashloopInvestigateMessage(crashloopTarget(nsA())), { timeout: 120_000 });
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
    }
  });

  test("M-2: SSE stream drop mid-turn — no auto-repeat, the backend RR is unaffected by the dropped browser stream", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m2");
    try {
      await openChatEntryPane(page);
      const invokes = countInvestigationInvokes(page);

      // Mid-stream drop of the ACTIVE A2A turn: the chat send streams
      // through `/a2a/invoke` (a2a-client.ts), so the fault must cut THAT
      // response — a route.abort() can only act pre-send (a different
      // case: the backend never accepts the turn). The one mechanism
      // that severs an in-flight response is a brief offline window,
      // armed only after the backend has ACCEPTED the turn (response
      // headers received, stream in flight). This cell is single-pane,
      // so the window's blast radius is the pane's own turn + status
      // channel — the smallest faithful injection available.
      const invokeAccepted = page.waitForResponse(
        (r) => r.url().endsWith("/a2a/invoke") && r.request().method() === "POST",
        { timeout: REAL_INVESTIGATION_TIMEOUT_MS },
      );
      await sendChatMessage(page, crashloopInvestigateMessage(crashloopTarget(nsA())));
      await invokeAccepted;
      await page.context().setOffline(true);
      await page.waitForTimeout(3_000);
      await page.context().setOffline(false);

      // No auto-repeat: the console must not silently re-send the turn
      // (O02/G1) — the invoke counter stays at the deliberate send.
      await page.waitForTimeout(10_000);
      expect(invokes.count(), "a dropped stream must not auto-repeat the send").toBe(1);

      // Backend RR read: the RR exists and does not go terminal BECAUSE
      // of the browser-side drop (the drop is a transport event, not a
      // terminal event).
      const rrA = await waitForRRPhase(nsA(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      const rrAfterDrop = getRemediationRequestForTarget(nsA());
      expect(rrAfterDrop?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAfterDrop?.phase ?? ""), "the stream drop must not terminate the backend RR").toBe(false);
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
    }
  });

  test("M-3: status subscription drop/reconnect — a fresh subscription reports the CURRENT phase, never replay or a driver claim", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m3");
    try {
      // Request counter first: the /a2a/status subscription must be
      // observable from the start (an established SSE GET cannot be
      // intercepted by a route — only severed), and the resubscribe is
      // the cell's subject.
      let statusRequests = 0;
      page.on("request", (req) => {
        if (req.url().includes("/a2a/status")) statusRequests += 1;
      });

      await openChatEntryPane(page);
      await sendChatMessage(page, crashloopInvestigateMessage(crashloopTarget(nsA())));
      const rrA = await waitForRRPhase(nsA(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      const requestsAtDrop = statusRequests;

      // Sever the established subscription (brief offline window — the
      // only mechanism that cuts an in-flight SSE response; single-pane
      // cell), then come back online and REQUIRE the resubscribe: a new
      // /a2a/status request after the drop. The CR read alone does not
      // establish what the reconnected subscriber received (CodeRabbit
      // matrix:204) — the fresh subscription itself is the observation.
      await page.context().setOffline(true);
      await page.waitForTimeout(2_000);
      await page.context().setOffline(false);
      await expect
        .poll(() => statusRequests, { timeout: 60_000 })
        .toBeGreaterThan(requestsAtDrop);

      // The reconnect reports the CURRENT phase (a fresh observation,
      // G1/O02 — not replay, not re-send, not a driver claim): the RR
      // keeps its identity and liveness, and the pane keeps exactly one
      // session.
      const rrAfterReconnect = getRemediationRequestForTarget(nsA());
      expect(rrAfterReconnect?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAfterReconnect?.phase ?? ""), "a status-channel drop must not terminate the RR").toBe(false);
      await expectInvestigationSessionExists(rrA.name);
      await expect(page.locator(".kn-chat-popover textarea").first()).toBeVisible();
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
    }
  });

  test("M-4: pane abandonment — one pagehide walks ALL live panes; pane close reuses the same idempotent gate", async ({ page }) => {
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m4");
    try {
      // Two live panes (both chat-entry; the presented one is the newest).
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;
      await openAdditionalChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
      const rrB = await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectNavLiveCount(page, 2);

      const cancels = countKeepaliveCancels(page);

      // Present pane B at its seat BEFORE the pagehide (CodeRabbit
      // matrix:269): after the dispatch, B's RR may flip terminal on its
      // abandonment-canceled trajectory and the LIST chat action fails
      // closed on terminal rows — the close control stays available at
      // the seat across B's terminal transition, so the cell must not
      // depend on a post-pagehide list re-open.
      await presentCaseAtSeatViaList(page, rrB.name);

      // Armed-ness is established from a FRESH backend read immediately
      // before pagehide (the #310 runbook discipline); a phase flipping
      // inside the window is re-checked after pagehide. The client's own
      // gate keys on its OBSERVED phase, so a server flip the client
      // hasn't seen may still dispatch — the flipped branch accepts
      // {0, 1} and records the observed count.
      const preHidePhaseA = getRemediationRequestForTarget(nsA())?.phase ?? "";
      await dispatchPagehide(page);
      await page.waitForTimeout(2_000);
      const postHidePhaseA = getRemediationRequestForTarget(nsA())?.phase ?? "";
      const aFlippedTerminal = isTerminalRRPhase(postHidePhaseA) && !isTerminalRRPhase(preHidePhaseA);
      if (!aFlippedTerminal) {
        expect(cancels.per(rrA.name), "one keepalive POST per active RR — pane A").toBe(1);
      } else {
        test.info().annotations.push({ type: "note", description: `RR ${rrA.name} flipped terminal inside the pagehide window; observed POST count ${cancels.per(rrA.name)} recorded` });
        expect(cancels.per(rrA.name)).toBeLessThanOrEqual(1);
      }
      expect(cancels.per(rrB.name), "one keepalive POST per active RR — pane B").toBe(1);

      // The third distinct path: pane close (the REAL discard —
      // lease-gated, word-labelled, neither Stop nor Cancel) at the seat
      // B already occupies. The sender is idempotent per rr_id per page
      // lifetime (abandonment-cancel.ts): after the dispatched pagehide
      // the close dispatches ZERO additional POSTs — the observable
      // discard evidence is the registry removal (the live count drops),
      // and the RR is left to its abandonment-canceled trajectory.
      await closePresentedInvestigation(page);
      await page.waitForTimeout(2_000);
      expect(cancels.per(rrB.name), "the close path reuses the pagehide gate — no second POST").toBe(1);
      // B is gone from the registry; A's projection depends on whether
      // its owner has observed its own abandonment-canceled terminal
      // phase yet (liveCount counts non-terminal sessions only) — the
      // cell owns B's removal, so accept A's either transition state and
      // record it.
      const liveCountText = await page.locator(".kn-nav-live-count").textContent().catch(() => null);
      test.info().annotations.push({ type: "note", description: `M-4 post-close nav projection: ${liveCountText ?? "no live-count suffix"}` });
      await expect(page.locator(".kn-nav-live-count")).not.toContainText("2 live");
      // Pane A's abandonment was dispatched exactly once — the discard of
      // B never re-walks A (per-pane disposal isolation, P-3's sibling).
      expect(cancels.per(rrA.name)).toBeLessThanOrEqual(1);
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
      await cancelAndAwaitTerminal(page, nsB());
    }
  });

  test("M-5a: Stop ends the stream turn ONLY — the RR stays active and the abandonment gate stays armed", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m5a");
    try {
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;

      // Stop: ends the active pane's stream turn only (O02) — the backend
      // RR keeps running.
      await stopStreamTurn(page);
      await page.waitForTimeout(5_000);
      const rrAfterStop = getRemediationRequestForTarget(nsA());
      expect(rrAfterStop?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAfterStop?.phase ?? ""), "Stop must not terminate the RR").toBe(false);

      // Gates stay armed after Stop (IT-CONSOLE-340-015's live-lane
      // analog): the later pagehide still fires the abandonment once.
      const cancels = countKeepaliveCancels(page);
      await dispatchPagehide(page);
      await page.waitForTimeout(2_000);
      expect(cancels.per(rrA.name), "a stopped stream keeps the abandonment gate armed").toBe(1);
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
    }
  });

  test("M-5b: explicit Cancel releases the driver and cascades terminal; a later pagehide is a no-op", async ({ page }) => {
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m5b");
    try {
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;

      await cancelInvestigation(page);
      const rrTerminal = await waitForTerminalRR(nsA(), REAL_INVESTIGATION_TIMEOUT_MS);
      expect(rrTerminal.name).toBe(rrA.name);
      test.info().annotations.push({ type: "note", description: `M-5b RR-A terminal via Cancel: ${rrTerminal.phase}` });

      // An already-terminal session is a client-side no-op
      // (IT-CONSOLE-340-016's live-lane analog): pagehide sends nothing.
      const cancels = countKeepaliveCancels(page);
      await dispatchPagehide(page);
      await page.waitForTimeout(2_000);
      expect(cancels.per(rrA.name), "no keepalive POST for an already-terminal RR").toBe(0);
    } finally {
      stopScreenshots();
      // Failure-path cleanup (CodeRabbit matrix:339): even when the cell
      // fails before its in-cell cancel lands, the RR must be terminal
      // before the next nsA cell runs.
      await cancelAndAwaitTerminal(page, nsA());
    }
  });

  test("M-5c: pane close (discard) fires the abandonment for a live RR — the path that is neither Stop nor Cancel", async ({ page }) => {
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m5c");
    try {
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;

      // The close control exists only while the pane is presented at its
      // case's panel seat — present it through the recorded list path.
      await presentCaseAtSeatViaList(page, rrA.name);
      const cancels = countKeepaliveCancels(page);
      await closePresentedInvestigation(page);
      await expect
        .poll(() => cancels.per(rrA.name), { timeout: 30_000 })
        .toBe(1);

      // The discard's abandonment cancels the live RR backend-side (the
      // #2785 wiring; the #340 KA-inactivity comparison stays an open
      // decision recorded in the journey record, not asserted here).
      const rrTerminal = await waitForTerminalRR(nsA(), REAL_INVESTIGATION_TIMEOUT_MS);
      expect(rrTerminal.name).toBe(rrA.name);
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
    }
  });

  test("M-6: same-principal reconnect handback joins the decision-pending session; the RR is never duplicated", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2 + 120_000);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m6");
    try {
      // The statefulset fixture reaches the approval gate
      // deterministically (canonical policy classifies StatefulSet as
      // sensitive — see helpers' assertApprovalGateReachable).
      await openChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
      const rrB = await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectInvestigationSessionExists(rrB.name);
      const invokes = countInvestigationInvokes(page);
      const invokesAfterFirst = invokes.count();

      // A NEW conversation from the SAME principal (the reconnect
      // handback, session_replay / BR-INTERACTIVE-010): the fresh pane's
      // message is reattached to the identity's already-active session —
      // no new RR, no second InvestigationSession, no content bleed.
      // The handback must SUCCEED (CodeRabbit matrix:392): an errored
      // send also bumps the invoke count and leaves the RR live — the
      // accepted turn is the proof, with the backend state as the
      // corroborating check.
      await openAdditionalChatEntryPane(page);
      const replayAccepted = page.waitForResponse(
        (r) => r.url().endsWith("/a2a/invoke") && r.request().method() === "POST",
        { timeout: 120_000 },
      );
      await sendChatMessage(page, "Checking in on the pending decision for the kv-store case.");
      const replay = await replayAccepted;
      expect(replay.status(), "the handback turn must be accepted by the active session").toBe(200);
      await page.waitForTimeout(15_000);
      const rrAfterReplay = getRemediationRequestForTarget(nsB());
      expect(rrAfterReplay?.name, "session_replay must join the active session, not create an RR").toBe(rrB.name);
      expect(isTerminalRRPhase(rrAfterReplay?.phase ?? ""), "the joined session keeps its decision-pending liveness").toBe(false);
      expect(invokes.count() - invokesAfterFirst).toBe(1);
      test.info().annotations.push({ type: "note", description: `M-6 handback observed on RR ${rrB.name} (phase ${rrAfterReplay?.phase})` });
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsB());
    }
  });

  test("M-7 backend: sign-out with an active owner invalidates the page's owners without abandoning the RR", async ({ page }) => {
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m7-backend");
    try {
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;
      const cancels = countKeepaliveCancels(page);

      // Sign-out is NOT an abandonment path (AC-12 distinctness): the
      // page-wide auth fence invalidates the pane's owner, but no
      // keepalive cancellation POST may fire for the live RR.
      const profile = page.locator(".kn-header-avatar");
      await expect(profile).toBeVisible();
      await profile.click();
      // Keycloak redirects to /protocol/openid-connect/auth; Dex lanes go
      // to /dex/... — accept either sign-out destination.
      await expect
        .poll(async () => {
          const url = page.url();
          return /openid-connect|\/dex\//.test(url);
        }, { timeout: 60_000 })
        .toBe(true);
      await page.waitForTimeout(2_000);
      expect(cancels.per(rrA.name), "sign-out must not fire the abandonment cancellation").toBe(0);

      // Backend fencing semantics: the RR's state remains
      // server-authoritative across the fence — same RR, still live, and
      // readable again after re-login (successor isolation is re-asserted
      // by the fresh session's own reads).
      const rrAcrossFence = getRemediationRequestForTarget(nsA());
      expect(rrAcrossFence?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAcrossFence?.phase ?? "")).toBe(false);

      // Re-login (same lane identity) and confirm the successor session
      // reads the same server state without adoption of stale owners.
      const username = process.env.LIVE_E2E_DEX_USERNAME ?? process.env.LIVE_E2E_KEYCLOAK_USERNAME ?? process.env.LIVE_E2E_USERNAME;
      const password = process.env.LIVE_E2E_DEX_PASSWORD ?? process.env.LIVE_E2E_KEYCLOAK_PASSWORD ?? process.env.LIVE_E2E_PASSWORD;
      const loginField = page.locator("#username");
      if (username && password && (await loginField.isVisible({ timeout: 10_000 }).catch(() => false))) {
        await loginField.fill(username);
        await page.locator("#password").fill(password);
        await page.locator("#kc-login").click();
      }
      await expect
        .poll(async () => {
          const url = page.url();
          return !(await page.locator("#username").isVisible().catch(() => false)) && !/openid-connect|\/dex\//.test(url);
        }, { timeout: 60_000 })
        .toBe(true);
      const identity = await fetchSessionIdentity(page);
      expect(identity.status).toBe(200);
      const rrAfterRelogin = getRemediationRequestForTarget(nsA());
      expect(rrAfterRelogin?.name).toBe(rrA.name);
      expect(cancels.per(rrA.name), "re-login must not fire the abandonment cancellation either").toBe(0);
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
    }
  });

  test("M-7 surface: sign-out/`sid`-rotation fencing surface specifics (popover close, per-pane callback fencing)", async ({ page }) => {
    // HELD (plan §5.4): the surface-pinned fencing specifics wait on the
    // ADR-008 follow-up variant, whose session-lifecycle deltas travel
    // with the kubernaut#2884 console consumption (#397). The backend
    // fencing semantics are asserted NOW by M-7 backend above.
    test.skip(true, "IMPLEMENT-AFTER-#397 (ADR-008 follow-up variant): plan §5.4 hold list — skip-allowlisted");
    void page;
  });

  test("M-8: pane isolation — a pane's terminal transition never disturbs its sibling's RR or gates", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m8");
    try {
      // Two live panes; pane A (displaced, registry-live) is the sibling
      // under observation while pane B (presented) goes terminal.
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;
      await openAdditionalChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
      const rrB = await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectNavLiveCount(page, 2);

      // B's terminal transition (explicit Cancel from its presented
      // surface) — ADR-014 §1's pane-isolation invariant at the deployed
      // surface: pane A's RR keeps identity, liveness, and armed gates.
      await cancelInvestigation(page);
      const rrBTerminal = await waitForTerminalRR(nsB(), REAL_INVESTIGATION_TIMEOUT_MS);
      expect(rrBTerminal.name).toBe(rrB.name);

      const rrAAfterBTerminal = getRemediationRequestForTarget(nsA());
      expect(rrAAfterBTerminal?.name, "pane B's terminal event must not touch pane A's RR").toBe(rrA.name);
      expect(isTerminalRRPhase(rrAAfterBTerminal?.phase ?? ""), "pane A stays live through pane B's terminal transition").toBe(false);
      await expectNavLiveCount(page, 1);

      // A's gates stay armed: its own abandonment still fires exactly once.
      const cancels = countKeepaliveCancels(page);
      await dispatchPagehide(page);
      await page.waitForTimeout(2_000);
      expect(cancels.per(rrA.name)).toBe(1);
      expect(cancels.per(rrB.name), "the terminal pane's gates were released by its own cancel").toBe(0);
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
      await cancelAndAwaitTerminal(page, nsB());
    }
  });

  test("M-9: approval deadline expiry mid-journey fails only the expired RR, with the Approval-phase failure recorded", async ({ page }) => {
    test.setTimeout(approvalTtlBudgetMs);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m9");
    try {
      // The sibling RR (pane A) must be unaffected by B's expiry.
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;

      await openAdditionalChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
      const rrB = await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);

      // Select the workflow (the #64-pinned driving helper) to arm the
      // approval gate, then deliberately DO NOT approve. B must demonstrably
      // REACH AwaitingApproval first (CodeRabbit matrix:533) — the terminal
      // assertion then identifies the Approval-phase deadline bound, not
      // just any failure: DefaultApprovalTimeout (15 min) expires
      // mid-journey — a valid journey observation; the record notes which
      // bound fired.
      await presentCaseAtSeatViaList(page, rrB.name);
      await clickExecuteWorkflow(page, STATEFULSET_PVC_WORKFLOW);
      await waitForRRPhase(nsB(), (phase) => phase === "AwaitingApproval", REAL_INVESTIGATION_TIMEOUT_MS);

      const rrExpired = await waitForTerminalRR(nsB(), approvalTtlBudgetMs);
      expect(rrExpired.name).toBe(rrB.name);
      expect(["Failed", "TimedOut"], "honest terminal: a deadline bound fired").toContain(rrExpired.phase);
      expect(
        `${rrExpired.failurePhase} ${rrExpired.failureReason}`,
        "the failure must be identified as the Approval-phase deadline expiry, not an unrelated failure",
      ).toMatch(/approval/i);
      test.info().annotations.push({
        type: "note",
        description: `M-9 approval-deadline expiry: RR ${rrB.name} → ${rrExpired.phase} (failurePhase ${rrExpired.failurePhase || "n/a"}, reason ${rrExpired.failureReason || "n/a"})`,
      });

      // The sibling RR is unaffected (two-tab-valid cell's pane-mode run).
      const rrAAfterExpiry = getRemediationRequestForTarget(nsA());
      expect(rrAAfterExpiry?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAAfterExpiry?.phase ?? ""), "the sibling RR stays live through the expiry").toBe(false);
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
      await cancelAndAwaitTerminal(page, nsB());
    }
  });

  test("M-10: wrong-user cancellation attempt is refused server-side without changing the session (AC-6)", async ({ browser, page }) => {
    // Gate this to the Keycloak-provisioned lanes exactly like the
    // audit-lifecycle deny precedent (#214): the disposable lane's realm
    // provisions reader-user; the preserved Dex harness does not.
    test.skip(
      !denyPersonaProvisioned,
      "the deny persona (reader-user) requires the Keycloak-provisioned disposable lane (the preserved Dex harness and the v15 OpenShift lane stage no reader-user realm) — skip-allowlisted elsewhere",
    );
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m10");
    try {
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;
      const cancels = countKeepaliveCancels(page);

      // Adversarial leg: a DIFFERENT principal (the deny persona — only
      // remediation-case read grants, no session/cancellation bindings)
      // attempts the cancellation on the live session. The console's
      // presentation is never the authorization boundary: the typed
      // server-authoritative refusal must leave the session unchanged.
      const denyUsername = process.env.LIVE_E2E_DENY_USERNAME ?? "reader-user";
      const denyPassword = process.env.LIVE_E2E_DENY_PASSWORD ?? "password";
      // Empty storageState override (issue #306; the audit-lifecycle deny
      // precedent): a manual browser.newContext() inherits
      // use.storageState — without the override the deny persona would
      // silently BE the lane owner (cookie inherited), skipping the login
      // and cancelling rrA as the owner.
      const denyContext = await browser.newContext({
        ignoreHTTPSErrors: true,
        storageState: { cookies: [], origins: [] },
      });
      try {
        const denyPage = await denyContext.newPage();
        await denyPage.goto("/investigations");
        const loginField = denyPage.locator("#username");
        if (await loginField.isVisible({ timeout: 10_000 }).catch(() => false)) {
          await loginField.fill(denyUsername);
          await denyPage.locator("#password").fill(denyPassword);
          await denyPage.locator("#kc-login").click();
        }
        await denyPage.waitForURL((url) => !url.pathname.includes("openid-connect"), { timeout: 60_000 });

        // The refusal: the REST cancellation is SAR-gated per request at
        // AF — the wrong user's POST must be rejected (AC-6), never
        // silently altering the session.
        const refusal = await denyPage.request.post(`/api/v1/console/investigations/${encodeURIComponent(rrA.name)}/cancel`);
        expect([403, 404]).toContain(refusal.status());

        // The session is unchanged: same RR, still live, zero abandonment
        // dispatched from the authorized principal's frame.
        const rrAfterRefusal = getRemediationRequestForTarget(nsA());
        expect(rrAfterRefusal?.name, "the refused cancellation must not change the RR").toBe(rrA.name);
        expect(isTerminalRRPhase(rrAfterRefusal?.phase ?? "")).toBe(false);
        expect(cancels.per(rrA.name)).toBe(0);
      } finally {
        await denyContext.close();
      }

      // Audit evidence of the refusal (AU-12 denial auditing): the
      // authorized persona's correlation-scoped audit read must CARRY the
      // denial — an HTTP 200 with an empty event list does not prove
      // refusal auditing (CodeRabbit matrix:605). Poll the correlation
      // for a refusal-attributed event (deny persona / forbidden /
      // denied), keeping the status check.
      await expect(async () => {
        const lifecycle = await fetchAuditLifecycle(page, rrA.name, { limit: 100 });
        expect(lifecycle.status).toBe(200);
        const serialized = JSON.stringify(lifecycle.body);
        expect(serialized, "a refusal-attributed audit event must exist on the correlation").toMatch(
          new RegExp(`${denyUsername}|forbidden|denied`, "i"),
        );
      }).toPass({ timeout: 120_000, intervals: [5_000] });
      test.info().annotations.push({ type: "note", description: `M-10 refusal audit event confirmed on correlation ${rrA.name} (deny persona ${denyUsername})` });
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
    }
  });

  test("terminal-presentation cells: what a terminal pane looks like beyond RR terminal phase", async ({ page }) => {
    // HELD (plan §5.2/§5.4): terminal-presentation semantics (terminal
    // follow-up Q&A, composer state after terminal, follow-up
    // affordances) change with the AF-managed terminal follow-up session
    // type (kubernaut#2884 / PR #2887); console consumption is tracked at
    // #397 and its qualification travels there (TP-2884 class), not in
    // this matrix. Rule 11 (composer stays enabled on live/just-completed
    // sessions) is untouched by this exclusion.
    test.skip(true, "IMPLEMENT-AFTER-#397 (kubernaut#2884 console consumption / TP-2884): plan §5.2/§5.4 hold list — skip-allowlisted");
    void page;
  });
});

test.describe("#339 pane cells (ADR-014)", () => {
  test("P-1: concurrent per-pane dispatch stays RR-correct (R-1 verification)", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-p1");
    try {
      // Two concurrent investigations through two per-pane McpClients
      // (ADR-014 §7 Option 1 — the module-level singleton no longer
      // exists). R-1's original observation is verified at the deployed
      // surface: concurrent same-user dispatch stays RR-correct — no
      // cross-RR result leakage, no session mixup.
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;

      await openAdditionalChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
      const rrB = await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectNavLiveCount(page, 2);

      // Both RRs exist, each bound to its OWN fixture target — a
      // cross-RR dispatch mixup would surface as a missing or misbound RR.
      expect(getRemediationRequestForTarget(nsA())?.name).toBe(rrA.name);
      expect(getRemediationRequestForTarget(nsB())?.name).toBe(rrB.name);
      await expectInvestigationSessionExists(rrA.name);
      await expectInvestigationSessionExists(rrB.name);

      // Both live independently through the observation window; the
      // teardown then drives both terminal and CONFIRMS it (a cell never
      // waits passively on a decision-pending RR — see the file header).
      const rrAFinal = getRemediationRequestForTarget(nsA());
      const rrBFinal = getRemediationRequestForTarget(nsB());
      expect(isTerminalRRPhase(rrAFinal?.phase ?? "")).toBe(false);
      expect(isTerminalRRPhase(rrBFinal?.phase ?? "")).toBe(false);
      test.info().annotations.push({ type: "note", description: `P-1 concurrent dispatch observed: RR-A ${rrAFinal?.phase}, RR-B ${rrBFinal?.phase}, both session-bound and live` });
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
      await cancelAndAwaitTerminal(page, nsB());
    }
  });

  test("P-2: session-invalidation reset fencing in one pane does not disturb its sibling's in-flight call", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-p2");
    try {
      await openChatEntryPane(page);
      // Pane A's transport session id must be captured BEFORE pane B
      // starts streaming — captureMcpSessionIds().last() returns the MOST
      // RECENT POST's header, so reading it after B's send would return
      // B's id and invert the cell.
      const sessionIds = captureMcpSessionIds(page);
      await startCrashloopInvestigation(page);
      const paneASessionId = sessionIds.last();
      const rrA = getRemediationRequestForTarget(nsA())!;
      expect(paneASessionId, "pane A's Mcp-Session-Id must have been captured").toBeTruthy();

      await openAdditionalChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
      const rrB = await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);

      // Selective fault injection scoped to pane A's transport session:
      // the reset path firing in pane A must not disturb pane B's
      // in-flight call or session. Pane A is presented at its case seat
      // and driven into a NEW turn whose /mcp POST is the one aborted —
      // a decision-pending pane issues no /mcp POSTs to intercept.
      await presentCaseAtSeatViaList(page, rrA.name);
      await abortNextMcpCallFor(page, paneASessionId);
      await sendChatMessage(page, "Please continue with the pending decision on the worker crashloop case.");
      await page.waitForTimeout(15_000);

      // Pane B's RR keeps its identity and liveness through pane A's
      // reset window (its own client, its own session id).
      const rrBDuringAReset = getRemediationRequestForTarget(nsB());
      expect(rrBDuringAReset?.name, "pane B's RR keeps its identity through pane A's reset").toBe(rrB.name);
      expect(isTerminalRRPhase(rrBDuringAReset?.phase ?? ""), "pane B's session stays live through pane A's reset").toBe(false);
      await expectInvestigationSessionExists(rrB.name);

      // Pane A recovers (the reset path re-establishes its own client):
      // the RR is still readable, the session intact, and a subsequent
      // turn dispatches through the re-established transport.
      const rrADuringReset = getRemediationRequestForTarget(nsA());
      expect(rrADuringReset?.name).toBe(rrA.name);
      await sendChatMessage(page, "Following up after the interruption on the worker crashloop case.");
      await page.waitForTimeout(10_000);
      expect(isTerminalRRPhase(getRemediationRequestForTarget(nsA())?.phase ?? ""), "pane A's RR survives its own transport reset").toBe(false);
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
      await cancelAndAwaitTerminal(page, nsB());
    }
  });

  test("P-3: disposal isolation — closing one pane disposes only its own client and session", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-p3");
    try {
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;

      await openAdditionalChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
      const rrB = await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectNavLiveCount(page, 2);

      // Dispose the PRESENTED pane (B — the newest): present it at its
      // case seat through the list, then close — the close-time
      // best-effort DELETE /mcp disposes B's client; pane A's client and
      // session must survive it.
      await presentCaseAtSeatViaList(page, rrB.name);
      const cancels = countKeepaliveCancels(page);
      await closePresentedInvestigation(page);
      await expect
        .poll(() => cancels.per(rrB.name), { timeout: 30_000 })
        .toBe(1);

      // Pane A is untouched: same RR, still live, its InvestigationSession
      // intact — B's close-time DELETE never reached A's session.
      const rrAAfterDisposal = getRemediationRequestForTarget(nsA());
      expect(rrAAfterDisposal?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAAfterDisposal?.phase ?? ""), "pane A stays live through pane B's disposal").toBe(false);
      await expectInvestigationSessionExists(rrA.name);
      await expectNavLiveCount(page, 1);
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
      await cancelAndAwaitTerminal(page, nsB());
    }
  });

  test("P-4: capacity observation — the registry cap bounds admission; a typed max_sessions error is capacity, never concurrency failure", async ({ page }) => {
    test.skip(
      maxSessions === 0,
      "P-4 requires the lane to provision the KA interactive-session capacity bound (LIVE_E2E_339_MAX_SESSIONS) — the ADR-014 §6 cap-discovery precondition; skip-allowlisted where unset",
    );
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * (maxSessions + 1) + 300_000);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-p4");
    try {
      // Open sessions up to the cap; each carries a real investigation so
      // the sessions are interactive (the KA Lease manager counts
      // interactive investigation sessions per (rr_id, username) —
      // ADR-014 §7 — not browser MCP transport sessions). The two
      // fixtures alternate per pane; KA's per-target session_active
      // dedup means a reused target yields the OLD RR (early_rca)
      // instead of a new session — the loud guard below fails the cell
      // on exactly that, so a dedup-eaten open can never silently pass.
      const seenRrNames = new Set<string>();
      for (let i = 0; i < maxSessions; i++) {
        if (i === 0) {
          await openChatEntryPane(page);
        } else {
          await openAdditionalChatEntryPane(page);
        }
        if (i % 2 === 0) {
          await sendChatMessage(page, crashloopInvestigateMessage(crashloopTarget(nsA())));
          await waitForRRPhase(nsA(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
        } else {
          await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
          await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
        }
        const ns = i % 2 === 0 ? nsA() : nsB();
        const rrName = getRemediationRequestForTarget(ns)?.name ?? "";
        expect(rrName, `pane ${i + 1}'s send must have produced its own RR (a repeated name means KA's session_active dedup ate the open — provision more fixtures or a smaller cap)`).not.toBe("");
        expect(seenRrNames.has(rrName), `RR ${rrName} was already driven by an earlier pane — dedup collision at pane ${i + 1}`).toBe(false);
        seenRrNames.add(rrName);
      }
      await expectNavLiveCount(page, maxSessions);

      // Opening BEYOND the cap is blocked honestly: explicit refusal, no
      // silent failure, no pane created. COMPOSER VISIBILITY CANNOT
      // DISCRIMINATE here — a refused open leaves the previous pane's
      // composer mounted in the popover — so the refusal is observed at
      // its OWN surface: `openSession`'s blocked-open refusal renders
      // `blockedMessage` in `.kn-surface-notice[role="alert"]`
      // (InvestigationChatHost.tsx). The blocked-open ERROR-MAPPING
      // production wiring is OUT of this harness's scope (ratified
      // §10.3); the cell RECORDS the observation (refusal surface vs.
      // admitted open) and the live count never exceeds the cap — a
      // typed `max_sessions` error from KA is a capacity bound, never a
      // concurrency failure.
      await page.getByRole("button", { name: /new investigation/i }).first().click();
      const blockedNotice = page.locator(".kn-surface-notice[role='alert']");
      const refused = await blockedNotice.isVisible({ timeout: 10_000 }).catch(() => false);
      if (refused) {
        await expect(blockedNotice, "an honestly-refused open renders an explicit refusal surface").toBeVisible();
        test.info().annotations.push({ type: "note", description: "P-4 blocked-open rendered an explicit refusal surface; no pane created" });
      } else {
        test.info().annotations.push({ type: "note", description: "P-4 cap not reached at the console registry with the provisioned bound; recorded as capacity-observation only" });
      }
      // The live count never exceeds the cap (no silent over-admission).
      await expectNavLiveCount(page, maxSessions);
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsA());
      await cancelAndAwaitTerminal(page, nsB());
    }
  });
});
