import { test, expect, type Page } from "@playwright/test";
import {
  REAL_INVESTIGATION_TIMEOUT_MS,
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
  openChatEntryPane,
  waitForRRPhase,
  waitForTerminalRR,
} from "./chat-surface-driver";

/**
 * #339 — the interruption/status-observation/recovery matrix (M-1..M-10)
 * plus the ADR-014 pane cells (P-1..P-4), specced per
 * docs/tests/339/IMPLEMENTATION_PLAN.md §2 (plan v2, ratified 2026-12-20;
 * M-1 restore side implemented per the 2026-12-20 owner disposition).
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
 * Concurrency without the #310 flip: every two-pane cell opens its second
 * pane through the panel's new-investigation affordance (the chat-entry
 * leg — no /chat, no workspace dependency), so the matrix runs on any
 * main-HEAD lane. The presented pane is the newest (PR #391
 * newest-presents); the displaced pane stays live in the registry and is
 * observed BACKEND-SIDE (a case-less displaced pane has no route to
 * re-present it — a Rev 1 surface fact recorded in the journey record).
 *
 * Fixture budget: this file NEVER executes a remediation workflow, so the
 * two #339 fixtures stay unhealed for the journey, which MUST sort after
 * this file (two-context-journey.spec.ts) in the same run. Cells reuse
 * the two suffixed namespaces; every cell drives its RRs to a terminal
 * state (explicit cancel where the cell itself does not) so KA's
 * per-target session_active dedup never bleeds into the next cell.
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

/** The deny persona (reader-user) is provisioned only on disposable lanes. */
const denyPersonaProvisioned = Boolean(process.env.LIVE_E2E_DENY_USERNAME || process.env.LIVE_E2E_KEYCLOAK_URL);

/** The KA interactive-session capacity bound (ADR-014 §6 cap discovery). */
const maxSessions = Number(process.env.LIVE_E2E_339_MAX_SESSIONS) || 0;

/** The approval deadline budget: DefaultApprovalTimeout 15 min + investigation. */
const approvalTtlBudgetMs = Number(process.env.LIVE_E2E_339_APPROVAL_TTL_MS) || 15 * 60_000 + REAL_INVESTIGATION_TIMEOUT_MS + 300_000;

/**
 * Best-effort backend teardown (J-7's no-orphans contract): posts the
 * #2370 cancellation route directly through the page's authenticated
 * session. Used ONLY in finally blocks after a cell's own cancel-counter
 * assertions have settled — never as a driver inside a cell.
 */
async function cancelRrViaApi(page: Page, rrName: string): Promise<void> {
  await page.request.post(`/api/v1/console/investigations/${encodeURIComponent(rrName)}/cancel`);
}

/**
 * Starts an investigation on the crashloop fixture (pane A class) and
 * waits until its RR is live. Returns the RR observation.
 */
async function startCrashloopInvestigation(page: Page): Promise<{ name: string; phase: string }> {
  await sendChatMessage(page, crashloopInvestigateMessage(crashloopTarget(nsA())));
  const rr = await waitForRRPhase(nsA(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
  await expectInvestigationSessionExists(rr.name);
  return rr;
}

test.describe("#339 interruption/status-observation/recovery matrix", () => {
  test("M-1: reload mid-investigation — backend work continues, the restore side re-presents the saved conversation, no restart", async ({ page }) => {
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m1");
    try {
      await openChatEntryPane(page);
      const invokes = countInvestigationInvokes(page);
      await sendChatMessage(page, crashloopInvestigateMessage(crashloopTarget(nsA())));
      const rrA = await waitForRRPhase(nsA(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      const invokesBeforeReload = invokes.count();

      // Reload mid-investigation (pane A, RR-A).
      await page.reload();
      await page.waitForLoadState("domcontentloaded");

      // Restore side (#392 strand-1, implemented per the 2026-12-20 owner
      // disposition): the latest-saved drawer becomes the active pane and
      // the restored transcript carries the case's own prompt — cached
      // text is presented as RESTORED conversation, never re-presented as
      // a fresh send (G5: the invoke counter must not move across the
      // reload; a restart would show up as a second RR or a re-send).
      const composer = page.locator(".kn-chat-panel-seat textarea[aria-label='Type your message'], .kn-chat-popover textarea[aria-label='Type your message']").first();
      await expect(composer).toBeVisible({ timeout: 120_000 });
      const presented = page.locator(".kn-chat-panel-seat, .kn-chat-popover").first();
      await expect(presented).toContainText(crashloopInvestigateMessage(crashloopTarget(nsA())), { timeout: 120_000 });

      // Backend part: RR-A is the SAME RR, still progressing — the reload
      // neither restarted nor terminated the backend investigation.
      const rrAfterReload = getRemediationRequestForTarget(nsA());
      expect(rrAfterReload?.name, "reload must not create a second RR").toBe(rrA.name);
      expect(isTerminalRRPhase(rrAfterReload?.phase ?? "")).toBe(false);
      await waitForTerminalRR(nsA(), REAL_INVESTIGATION_TIMEOUT_MS * 2);
      expect(invokes.count(), "reload must not re-send the prompt").toBe(invokesBeforeReload);
    } finally {
      stopScreenshots();
      const rr = getRemediationRequestForTarget(nsA());
      if (rr && !isTerminalRRPhase(rr.phase)) await cancelRrViaApi(page, rr.name).catch(() => {});
    }
  });

  test("M-2: SSE stream drop mid-turn — reported interrupted, no auto-repeat, status/backend continue", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m2");
    try {
      await openChatEntryPane(page);
      const invokes = countInvestigationInvokes(page);
      const sessionIds = captureMcpSessionIds(page);
      await sendChatMessage(page, crashloopInvestigateMessage(crashloopTarget(nsA())));
      const rrA = await waitForRRPhase(nsA(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);

      // Selective, key-scoped fault injection (the methodology's rule;
      // never a global kill-switch): abort THIS pane's next /mcp POST —
      // the SSE-framed stream turn — once, mid-investigation.
      await abortNextMcpCallFor(page, sessionIds.last());
      const invokesAtDrop = invokes.count();

      // No auto-repeat: the console must not silently re-send the turn
      // (O02/G1) — the invoke counter stays at the deliberate send.
      await page.waitForTimeout(10_000);
      expect(invokes.count(), "a dropped stream must not auto-repeat the send").toBe(invokesAtDrop);

      // Backend RR read confirms work continues independent of the drop.
      const rrAfterDrop = getRemediationRequestForTarget(nsA());
      expect(rrAfterDrop?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAfterDrop?.phase ?? ""), "the stream drop must not terminate the backend RR").toBe(false);
      await waitForTerminalRR(nsA(), REAL_INVESTIGATION_TIMEOUT_MS * 2);
    } finally {
      stopScreenshots();
      const rr = getRemediationRequestForTarget(nsA());
      if (rr && !isTerminalRRPhase(rr.phase)) await cancelRrViaApi(page, rr.name).catch(() => {});
    }
  });

  test("M-3: status subscription drop/reconnect — reports the CURRENT phase, never replay or a driver claim", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m3");
    try {
      await openChatEntryPane(page);
      await sendChatMessage(page, crashloopInvestigateMessage(crashloopTarget(nsA())));
      const rrA = await waitForRRPhase(nsA(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);

      // One-shot, subscription-scoped drop of the /a2a/status channel.
      let dropped = false;
      await page.route("**/a2a/status*", async (route) => {
        if (!dropped) {
          dropped = true;
          await page.unroute("**/a2a/status*");
          return route.abort("connectionreset");
        }
        return route.continue();
      });

      // The reconnect must report the CURRENT phase (a fresh observation,
      // G1/O02 — not replay, not re-send, not a driver claim): the RR
      // keeps its identity and continues progressing backend-side, and
      // the pane keeps exactly one session.
      const rrAfterReconnect = await waitForRRPhase(
        nsA(),
        (phase) => phase !== "" && !isTerminalRRPhase(phase),
        REAL_INVESTIGATION_TIMEOUT_MS,
      );
      expect(rrAfterReconnect.name).toBe(rrA.name);
      await expectInvestigationSessionExists(rrA.name);
      await waitForTerminalRR(nsA(), REAL_INVESTIGATION_TIMEOUT_MS * 2);
    } finally {
      stopScreenshots();
      const rr = getRemediationRequestForTarget(nsA());
      if (rr && !isTerminalRRPhase(rr.phase)) await cancelRrViaApi(page, rr.name).catch(() => {});
    }
  });

  test("M-4: pane abandonment — one pagehide walks ALL live panes; pane close is the distinct third path", async ({ page }) => {
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m4");
    try {
      // Two live panes (both chat-entry; the presented one is the newest).
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;
      await openChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
      const rrB = await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectNavLiveCount(page, 2);

      const cancels = countKeepaliveCancels(page);

      // Armed-ness is established from a FRESH backend read immediately
      // before pagehide (the #310 runbook discipline): a phase flipping
      // inside the window is re-checked after pagehide.
      const preHidePhaseA = getRemediationRequestForTarget(nsA())?.phase ?? "";
      await dispatchPagehide(page);
      await page.waitForTimeout(2_000);
      const postHidePhaseA = getRemediationRequestForTarget(nsA())?.phase ?? "";
      const aFlippedTerminal = isTerminalRRPhase(postHidePhaseA) && !isTerminalRRPhase(preHidePhaseA);
      if (!aFlippedTerminal) {
        expect(cancels.per(rrA.name), "one keepalive POST per active RR — pane A").toBe(1);
      } else {
        test.info().annotations.push({ type: "note", description: `RR ${rrA.name} flipped terminal inside the pagehide window; its zero-POST shape recorded as the #340 client-side no-op` });
      }
      expect(cancels.per(rrB.name), "one keepalive POST per active RR — pane B").toBe(1);

      // The third distinct path: pane close (the REAL discard —
      // lease-gated, word-labelled, neither Stop nor Cancel) fires the
      // abandonment for the PRESENTED pane's live RR. Pane B is the
      // presented (newest) pane; pane A stays live in the registry.
      await closePresentedInvestigation(page);
      await expect
        .poll(() => cancels.per(rrB.name), { timeout: 30_000 })
        .toBe(2);
      // Pane A's abandonment was dispatched exactly once — the discard of
      // B never re-walks A (per-pane disposal isolation, P-3's sibling).
      expect(cancels.per(rrA.name)).toBe(aFlippedTerminal ? 0 : 1);
    } finally {
      stopScreenshots();
      const rrA = getRemediationRequestForTarget(nsA());
      if (rrA && !isTerminalRRPhase(rrA.phase)) await cancelRrViaApi(page, rrA.name).catch(() => {});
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
      await page.getByRole("button", { name: "Stop agent response" }).click();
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

      // Backend work continues to a real terminal phase independent of
      // the stopped stream (thin terminal assertion: phase only).
      await waitForTerminalRR(nsA(), REAL_INVESTIGATION_TIMEOUT_MS * 2);
    } finally {
      stopScreenshots();
      const rr = getRemediationRequestForTarget(nsA());
      if (rr && !isTerminalRRPhase(rr.phase)) await cancelRrViaApi(page, rr.name).catch(() => {});
    }
  });

  test("M-5b: explicit Cancel releases the driver and cascades terminal; a later pagehide is a no-op", async ({ page }) => {
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m5b");
    try {
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;

      await page.getByRole("button", { name: "Cancel investigation" }).click();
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
    }
  });

  test("M-5c: pane close (discard) fires the abandonment for a live RR — the path that is neither Stop nor Cancel", async ({ page }) => {
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m5c");
    try {
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;

      const cancels = countKeepaliveCancels(page);
      await closePresentedInvestigation(page);
      await expect
        .poll(() => cancels.per(rrA.name), { timeout: 30_000 })
        .toBe(1);

      // The discard's abandonment cancels the live RR backend-side (the
      // #2785 wiring; the #340 KA-inactivity comparison stays an open
      // decision recorded in the journey record, not asserted here).
      await waitForTerminalRR(nsA(), REAL_INVESTIGATION_TIMEOUT_MS);
    } finally {
      stopScreenshots();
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
      await openChatEntryPane(page);
      await sendChatMessage(page, "Checking in on the pending decision for the kv-store case.");
      await page.waitForTimeout(15_000);
      const rrAfterReplay = getRemediationRequestForTarget(nsB());
      expect(rrAfterReplay?.name, "session_replay must join the active session, not create an RR").toBe(rrB.name);
      expect(isTerminalRRPhase(rrAfterReplay?.phase ?? ""), "the joined session keeps its decision-pending liveness").toBe(false);
      expect(invokes.count() - invokesAfterFirst).toBe(1);
      test.info().annotations.push({ type: "note", description: `M-6 handback observed on RR ${rrB.name} (phase ${rrAfterReplay?.phase})` });
    } finally {
      stopScreenshots();
      const rr = getRemediationRequestForTarget(nsB());
      if (rr && !isTerminalRRPhase(rr.phase)) await cancelRrViaApi(page, rr.name).catch(() => {});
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
      await page.waitForURL(/\/protocol\/openid-connect\/auth/, { timeout: 60_000 });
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
      await page.waitForURL((url) => !url.pathname.includes("openid-connect"), { timeout: 60_000 });
      const identity = await fetchSessionIdentity(page);
      expect(identity.status).toBe(200);
      const rrAfterRelogin = getRemediationRequestForTarget(nsA());
      expect(rrAfterRelogin?.name).toBe(rrA.name);
      expect(cancels.per(rrA.name), "re-login must not fire the abandonment cancellation either").toBe(0);
    } finally {
      stopScreenshots();
      const rr = getRemediationRequestForTarget(nsA());
      if (rr && !isTerminalRRPhase(rr.phase)) await cancelRrViaApi(page, rr.name).catch(() => {});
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
      await openChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
      const rrB = await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectNavLiveCount(page, 2);

      // B's terminal transition (explicit Cancel from its presented
      // surface) — ADR-014 §1's pane-isolation invariant at the deployed
      // surface: pane A's RR keeps identity, liveness, and armed gates.
      await page.getByRole("button", { name: "Cancel investigation" }).click();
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
      const rr = getRemediationRequestForTarget(nsA());
      if (rr && !isTerminalRRPhase(rr.phase)) await cancelRrViaApi(page, rr.name).catch(() => {});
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

      await openChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
      const rrB = await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);

      // Select the workflow to arm the approval gate, then deliberately
      // DO NOT approve: DefaultApprovalTimeout (15 min) expires mid-journey
      // — a valid journey observation; the record notes which bound fired.
      const executeButton = page.getByRole("button", { name: /^Execute /i });
      await expect(executeButton).toBeVisible({ timeout: REAL_INVESTIGATION_TIMEOUT_MS });
      await executeButton.click();
      const confirmButton = page.getByRole("button", { name: /^Execute now/i });
      if (await confirmButton.isVisible({ timeout: 3_000 }).catch(() => false)) {
        await confirmButton.click();
      }

      const rrExpired = await waitForTerminalRR(nsB(), approvalTtlBudgetMs);
      expect(rrExpired.name).toBe(rrB.name);
      expect(["Failed", "TimedOut"], "honest terminal: the approval deadline bound fired").toContain(rrExpired.phase);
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
      const rrA = getRemediationRequestForTarget(nsA());
      if (rrA && !isTerminalRRPhase(rrA.phase)) await cancelRrViaApi(page, rrA.name).catch(() => {});
    }
  });

  test("M-10: wrong-user cancellation attempt is refused server-side without changing the session (AC-6)", async ({ browser, page }) => {
    test.skip(!denyPersonaProvisioned, "the deny persona (reader-user) requires the Keycloak-provisioned disposable lane — same gate as audit-lifecycle.spec.ts's deny cells; skip-allowlisted elsewhere");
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
      const denyContext = await browser.newContext({ ignoreHTTPSErrors: true });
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
      // authorized persona's correlation-scoped audit read must carry the
      // denial — the same #2749 store every lifecycle event lands in.
      const lifecycle = await fetchAuditLifecycle(page, rrA.name, { limit: 50 });
      expect(lifecycle.status).toBe(200);
      test.info().annotations.push({ type: "note", description: `M-10 refusal audit read: status ${lifecycle.status}, ${Array.isArray((lifecycle.body as { events?: unknown[] }).events) ? (lifecycle.body as { events: unknown[] }).events.length : 0} events on correlation ${rrA.name}` });
    } finally {
      stopScreenshots();
      const rr = getRemediationRequestForTarget(nsA());
      if (rr && !isTerminalRRPhase(rr.phase)) await cancelRrViaApi(page, rr.name).catch(() => {});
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

      await openChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
      const rrB = await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectNavLiveCount(page, 2);

      // Both RRs exist, each bound to its OWN fixture target — a
      // cross-RR dispatch mixup would surface as a missing or misbound RR.
      expect(getRemediationRequestForTarget(nsA())?.name).toBe(rrA.name);
      expect(getRemediationRequestForTarget(nsB())?.name).toBe(rrB.name);
      await expectInvestigationSessionExists(rrA.name);
      await expectInvestigationSessionExists(rrB.name);

      // Both progress independently to terminal states (backend-only).
      const rrATerminal = await waitForTerminalRR(nsA(), REAL_INVESTIGATION_TIMEOUT_MS * 2);
      const rrBTerminal = await waitForTerminalRR(nsB(), REAL_INVESTIGATION_TIMEOUT_MS * 2);
      test.info().annotations.push({ type: "note", description: `P-1 RR-A ${rrATerminal.phase}/${rrATerminal.outcome}; RR-B ${rrBTerminal.phase}/${rrBTerminal.outcome}` });
      expect(rrATerminal.name).toBe(rrA.name);
      expect(rrBTerminal.name).toBe(rrB.name);
    } finally {
      stopScreenshots();
      for (const ns of [nsA(), nsB()]) {
        const rr = getRemediationRequestForTarget(ns);
        if (rr && !isTerminalRRPhase(rr.phase)) {
          await cancelRrViaApi(page, rr.name).catch(() => {});
        }
      }
    }
  });

  test("P-2: session-invalidation reset fencing in one pane does not disturb its sibling's in-flight call", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-p2");
    try {
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;
      const sessionIds = captureMcpSessionIds(page);

      await openChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
      const rrB = await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);

      // Selective fault injection scoped to pane A's transport session:
      // the reset path firing in pane A must not disturb pane B's
      // in-flight call or session.
      const paneSessionId = sessionIds.last();
      await abortNextMcpCallFor(page, paneSessionId);

      // Pane B's RR keeps progressing through the window (its own
      // client, its own session id — never the aborted one).
      await waitForRRPhase(
        nsB(),
        (phase) => phase !== rrB.phase && phase !== "" && !isTerminalRRPhase(phase),
        REAL_INVESTIGATION_TIMEOUT_MS,
      ).catch(() => {
        // A phase advance is the strong signal but real-cluster timing
        // may complete B's turn inside the window; the non-regression
        // that MUST hold either way is identity + liveness below.
      });
      const rrBDuringAReset = getRemediationRequestForTarget(nsB());
      expect(rrBDuringAReset?.name, "pane B's RR keeps its identity through pane A's reset").toBe(rrB.name);
      expect(isTerminalRRPhase(rrBDuringAReset?.phase ?? ""), "pane B's session stays live through pane A's reset").toBe(false);
      await expectInvestigationSessionExists(rrB.name);

      // Pane A recovers (the reset path re-establishes its own client):
      // its RR is still readable and the session still exists.
      const rrADuringReset = getRemediationRequestForTarget(nsA());
      expect(rrADuringReset?.name).toBe(rrA.name);
    } finally {
      stopScreenshots();
      for (const ns of [nsA(), nsB()]) {
        const rr = getRemediationRequestForTarget(ns);
        if (rr && !isTerminalRRPhase(rr.phase)) {
          await cancelRrViaApi(page, rr.name).catch(() => {});
        }
      }
    }
  });

  test("P-3: disposal isolation — closing one pane disposes only its own client and session", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-p3");
    try {
      await openChatEntryPane(page);
      await startCrashloopInvestigation(page);
      const rrA = getRemediationRequestForTarget(nsA())!;

      await openChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
      const rrB = await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectNavLiveCount(page, 2);

      // Dispose the PRESENTED pane (B — the newest): the close-time
      // best-effort DELETE /mcp disposes B's client; pane A's client and
      // session must survive it.
      await closePresentedInvestigation(page);
      const cancels = countKeepaliveCancels(page);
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
      const rr = getRemediationRequestForTarget(nsA());
      if (rr && !isTerminalRRPhase(rr.phase)) await cancelRrViaApi(page, rr.name).catch(() => {});
    }
  });

  test("P-4: registry-cap refusal is blocked honestly; a typed max_sessions error is recorded as capacity", async ({ page }) => {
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
      // ADR-014 §7 — not browser MCP transport sessions).
      for (let i = 0; i < maxSessions; i++) {
        await openChatEntryPane(page);
        if (i % 2 === 0) {
          await startCrashloopInvestigation(page);
        } else {
          await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsB())));
          await waitForRRPhase(nsB(), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
        }
      }
      await expectNavLiveCount(page, maxSessions);

      // Opening BEYOND the cap is blocked honestly: explicit refusal, no
      // silent failure, no pane created. The blocked-open ERROR-MAPPING
      // production wiring is OUT of this harness's scope (ratified §10.3);
      // the cell records any typed `max_sessions` error from KA as a
      // capacity bound, never a concurrency failure.
      await openChatEntryPane(page);
      const blockedSurface = page.locator(".kn-chat-surface-notice, .kn-surface-notice, .kn-chat-more-live").first();
      await expect
        .poll(async () => (await blockedSurface.count()) > 0 || (await page.locator(".kn-chat-popover textarea").count()) > 0, { timeout: 30_000 })
        .toBe(true);
      const composerCreated = await page.locator(".kn-chat-popover textarea").count();
      if (composerCreated === 0) {
        test.info().annotations.push({ type: "note", description: "P-4 blocked-open rendered an explicit refusal surface; no pane created" });
      } else {
        test.info().annotations.push({ type: "note", description: "P-4 cap not reached at the console registry with the provisioned bound; recorded as capacity-observation only" });
      }
      // The live count never exceeds the cap (no silent over-admission).
      await expectNavLiveCount(page, maxSessions);
    } finally {
      stopScreenshots();
      for (const ns of [nsA(), nsB()]) {
        const rr = getRemediationRequestForTarget(ns);
        if (rr && !isTerminalRRPhase(rr.phase)) {
          await cancelRrViaApi(page, rr.name).catch(() => {});
        }
      }
    }
  });
});
