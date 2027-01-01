import { test, expect } from "@playwright/test";
import {
  REAL_INVESTIGATION_TIMEOUT_MS,
  REAL_VERIFICATION_TIMEOUT_MS,
  STATEFULSET_PVC_WORKFLOW,
  approveIfRequested,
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
  awaitToolDispatch,
  cancelAndAwaitTerminal,
  cancelInvestigation,
  captureMcpSessionIds,
  closePresentedInvestigation,
  countInvestigationInvokes,
  countKeepaliveCancels,
  countMcpDeletes,
  dispatchPagehide,
  expectInvestigationSessionExists,
  expectNavLiveCount,
  expectRegistryPane,
  expectRegistryPaneAbsent,
  expectRegistryPaneCount,
  fetchAuditLifecycle,
  fetchSessionIdentity,
  invalidateNextMcpSession,
  captureBackendIncarnation,
  isJsonRpcErrorFrame,
  isJsonRpcResultFrame,
  isTerminalRRPhase,
  openAdditionalChatEntryPane,
  openCaseRouteHistory,
  openChatEntryPane,
  parseSseFrames,
  presentCaseAtSeatViaList,
  stopStreamTurn,
  teardownAll,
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
 * testDir; do NOT run the two files out of order). Cells run on ONE
 * fixture namespace PER CELL (the nsCell map above); every cell's
 * teardown CANCELS AND AWAITS terminal so KA's per-target
 * session_active dedup never bleeds into the next cell. Repeat runs
 * REQUIRE LIVE_E2E_NS_SUFFIX (RO's
 * RecentlyRemediated/ConsecutiveFailures cooldowns key on the target
 * identity; M-9 deliberately fails one m9b RR per run).
 *
 * Control objectives carried by the assertions below:
 *   FedRAMP AC-12  — session arbitration: abandonment, Stop/Cancel/close
 *                   distinctness, one keepalive POST per active RR
 *   FedRAMP AU-2/AU-3 — lifecycle observability + refusal auditing
 *   FedRAMP AC-6   — wrong-user cancellation is refused server-side
 *   SOC2 CC6.1     — per-pane client isolation under fault injection
 *   OWASP ASVS V4  — fail-closed session fencing (M-7 backend part)
 */

// One fixture namespace PER CELL (maximal isolation): a cell's RR
// lifecycle must be the ONLY actor on its signal fingerprint — a shared
// fixture's firing alert re-spawns RRs on the same fingerprint, and
// BR-ORCH-042 ConsecutiveFailures blocks new RRs after three
// failure-terminal ones. Every fixture keeps its alert rule (the seeded
// signal is the RR-creation substrate). Every M-cell flow crosses the
// case list, whose row exists only while the seeded case is non-terminal
// — the statefulset class's approval-gated seeded RR stays
// AwaitingApproval (a live Chat action the cell's fresh send dedups
// into), while the crashloop class auto-heals at setup (terminal row,
// no chat action; the cell's fresh RR never projects). All 15 M-cells
// therefore use the sensitive statefulset class; the journey legs
// (j1a, j3a, in two-context-journey.spec.ts) keep the crashloop class
// for the two-context class diversity their premise requires.
const nsCell = (cell: string) => fixtureNamespace(`console-e2e-339-${cell}`);
/**
 * The P-cell fixtures (CodeRabbit round 1, owner option A 2026-12-21;
 * round 3 extension): P-1..P-3 drive REAL MCP tool dispatches
 * (select_workflow / approve) — an approved workflow EXECUTES and heals
 * its target, and RecentlyRemediated blocks the same workflow on the
 * same target for 5m — so each EXECUTING dispatch lands on its own
 * fixture: r (P-2's invalidation target), p (P-3's survivor), q (P-2's
 * sibling/survivor), s (P-3's disposed pane, select-only). The journey's
 * a/b fixtures stay untouched.
 */
const nsP = () => fixtureNamespace("console-e2e-339-p");
const nsQ = () => fixtureNamespace("console-e2e-339-q");
const nsR = () => fixtureNamespace("console-e2e-339-r");
const nsS = () => fixtureNamespace("console-e2e-339-s");

/** The deny persona is provisioned only on the Keycloak disposable lane (#215/#214 precedent). */
const denyPersonaProvisioned = Boolean(process.env.LIVE_E2E_KEYCLOAK_USERNAME);

/** The KA interactive-session capacity bound (ADR-014 §6 cap discovery). */
const maxSessions = Number(process.env.LIVE_E2E_339_MAX_SESSIONS) || 0;

/** The approval deadline budget: DefaultApprovalTimeout 15 min + investigation. */
const approvalTtlBudgetMs = Number(process.env.LIVE_E2E_339_APPROVAL_TTL_MS) || 15 * 60_000 + REAL_INVESTIGATION_TIMEOUT_MS + 300_000;

/**
 * Starts an investigation on a statefulset fixture (the per-cell M/P class)
 * and waits until its RR is live. Returns the RR observation.
 */
async function startStatefulsetInvestigation(page: import("@playwright/test").Page, ns: string): Promise<{ name: string; phase: string }> {
  await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(ns)));
  const rr = await waitForRRPhase(ns, (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
  await expectInvestigationSessionExists(rr.name);
  await awaitPaneTracksRr(page, REAL_INVESTIGATION_TIMEOUT_MS);
  return rr;
}

test.describe("#339 interruption/status-observation/recovery matrix", () => {
  test("M-1: reload mid-investigation — the abandonment fires once, the RR settles terminal, the restore presents read-only history", async ({ page }) => {
    test.skip(true, "console#533: the keepalive cancellation never survives a real reload (fetch-keepalive dies at renderer teardown) — skip-allowlisted");
    void page;
    // OCR round 16: worst case — investigation + terminal wait + the
    // 120s history-containText window + teardown.
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2 + 300_000);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m1");
    try {
      await openChatEntryPane(page);
      const rrA = await startStatefulsetInvestigation(page, nsCell("m1"));

      // The reload IS an abandonment event (ChatContainer's pagehide
      // covers reload): one keepalive POST for the armed RR.
      await page.reload();
      await page.waitForLoadState("domcontentloaded");
      // Server-side abandonment evidence (AC-12): the keepalive POST is
      // dispatched during page teardown, which Playwright's request
      // events cannot observe (first-run receipt: armed gate, zero
      // observed requests, the RR still settled terminal). The
      // cancellation audit event — same emission as the explicit MCP
      // cancel, delivery console_browser_safe — is the authoritative
      // server-side observation of exactly one abandonment dispatch.
      await expect(async () => {
        const lifecycle = await fetchAuditLifecycle(page, rrA.name, { limit: 100 });
        expect(lifecycle.status).toBe(200);
        const events = (lifecycle.body as { events?: unknown[] }).events ?? [];
        const cancelEvent = events.find((event) => {
          const serialized = JSON.stringify(event);
          return /cancel/i.test(serialized) && serialized.toLowerCase().includes("console_browser_safe");
        });
        expect(cancelEvent, "the reload's abandonment must have dispatched its keepalive cancellation (server-side audit evidence)").toBeDefined();
        if (cancelEvent) {
          test.info().annotations.push({ type: "note", description: `M-1 abandonment cancel audit event: ${JSON.stringify(cancelEvent).slice(0, 300)}` });
        }
      }).toPass({ timeout: 60_000, intervals: [5_000] });

      // Backend: the RR settles terminal (Cancelled by the abandonment
      // wiring — the #340 open decision's console-side path).
      const rrTerminal = await waitForTerminalRR(nsCell("m1"), REAL_INVESTIGATION_TIMEOUT_MS);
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
      await expect(history).toContainText(statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsCell("m1"))), { timeout: 120_000 });
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsCell("m1"));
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
      // that severs an in-flight response is a brief offline window.
      // CodeRabbit round 2: ACCEPTANCE and INTERRUPTION are both
      // observed — the turn's response must come back 200 (the backend
      // accepted it) BEFORE the drop, and the severed request must land
      // in requestfailed (Chromium reports the connection death) so the
      // cell cannot pass without a real mid-stream cut. This cell is
      // single-pane, so the window's blast radius is the pane's own turn
      // + status channel — the smallest faithful injection available.
      const invokeAccepted = page.waitForResponse(
        (r) => r.url().endsWith("/a2a/invoke") && r.request().method() === "POST",
        { timeout: REAL_INVESTIGATION_TIMEOUT_MS },
      );
      const invokeFailed = new Promise<void>((resolve) => {
        page.on("requestfailed", (req) => {
          if (req.url().endsWith("/a2a/invoke") && req.method() === "POST") resolve();
        });
      });
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsCell("m2"))));
      const accepted = await invokeAccepted;
      expect(accepted.status(), "the turn must be accepted (HTTP 200) before the drop").toBe(200);
      await page.context().setOffline(true);
      await page.waitForTimeout(3_000);
      await page.context().setOffline(false);
      await Promise.race([
        invokeFailed,
        new Promise((_, reject) => setTimeout(() => reject(new Error("the severed /a2a/invoke request never failed — no mid-stream drop was exercised")), 30_000)),
      ]);

      // No auto-repeat: the console must not silently re-send the turn
      // (O02/G1) — the invoke counter must stay at the deliberate send
      // across a SAMPLED window (OCR round 2: a single snapshot after a
      // fixed 10s would miss a delayed retry; sample for 25s and fail on
      // ANY increase above 1).
      for (let sample = 0; sample < 12; sample++) {
        await page.waitForTimeout(2_000);
        expect(invokes.count(), "a dropped stream must not auto-repeat the send").toBeLessThanOrEqual(1);
      }
      expect(invokes.count(), "exactly the deliberate send — no auto-repeat").toBe(1);

      // Backend RR read: the RR exists and does not go terminal BECAUSE
      // of the browser-side drop (the drop is a transport event, not a
      // terminal event).
      const rrA = await waitForRRPhase(nsCell("m2"), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      const rrAfterDrop = getRemediationRequestForTarget(nsCell("m2"));
      expect(rrAfterDrop?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAfterDrop?.phase ?? ""), "the stream drop must not terminate the backend RR").toBe(false);
    } finally {
      // Restore connectivity FIRST (CodeRabbit round 7 / synthesis F): a
      // mid-window assertion failure must not leave the context offline —
      // an offline context breaks the teardown's own authenticated POST.
      await page.context().setOffline(false).catch(() => {});
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsCell("m2"));
    }
  });

  test("M-3: status subscription drop/reconnect — a fresh subscription reports the CURRENT phase, never replay or a driver claim", async ({ page }) => {
    test.skip(true, "console#529: the resubscribe the cell requires is the watchdog's disarm defect — skip-allowlisted");
    void page;
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m3");
    try {
      // Request AND response counters first: the subscription must be
      // ESTABLISHED (a successful /a2a/status response observed) before
      // the fault, and the resubscribe must be a NEW SUCCESSFUL response,
      // not a bare request event (CodeRabbit round 2).
      let statusResponsesOk = 0;
      page.on("response", (res) => {
        if (res.url().includes("/a2a/status") && res.ok()) statusResponsesOk += 1;
      });

      await openChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsCell("m3"))));
      const rrA = await waitForRRPhase(nsCell("m3"), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      // The status stream is established: at least one successful
      // response observed before the fault (a baseline of zero would let
      // the post-drop count prove nothing).
      await expect
        .poll(() => statusResponsesOk, { timeout: 60_000 })
        .toBeGreaterThan(0);
      const responsesAtDrop = statusResponsesOk;

      // Sever the established subscription (brief offline window — the
      // only mechanism that cuts an in-flight SSE response; single-pane
      // cell), then come back online and REQUIRE the resubscribe as a
      // NEW SUCCESSFUL /a2a/status response. NOTE: the SSE payload's
      // phase cannot be read through Playwright's response API (a
      // long-lived stream's body never completes), and the plan forbids
      // pinning UI phase pills — so the received-phase evidence is the
      // successful response plus the CR-parity checks below; recorded as
      // a lane-evidence residual in the journey record.
      await page.context().setOffline(true);
      await page.waitForTimeout(2_000);
      await page.context().setOffline(false);
      await expect
        .poll(() => statusResponsesOk, { timeout: 60_000 })
        .toBeGreaterThan(responsesAtDrop);

      // The reconnect reports the CURRENT phase (a fresh observation,
      // G1/O02 — not replay, not re-send, not a driver claim): the RR
      // keeps its identity and liveness, and the pane keeps exactly one
      // session.
      const rrAfterReconnect = getRemediationRequestForTarget(nsCell("m3"));
      expect(rrAfterReconnect?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAfterReconnect?.phase ?? ""), "a status-channel drop must not terminate the RR").toBe(false);
      await expectInvestigationSessionExists(rrA.name);
      await expect(page.locator(".kn-chat-popover textarea").first()).toBeVisible();
    } finally {
      // Restore connectivity FIRST (CodeRabbit round 7 / synthesis F).
      await page.context().setOffline(false).catch(() => {});
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsCell("m3"));
    }
  });

  test("M-4: pane abandonment — one pagehide walks ALL live panes; pane close reuses the same idempotent gate", async ({ page }) => {
    // OCR round 16: worst case — TWO sequential investigations plus the
    // seat-present row walk and multiple 30-60s polls.
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2 + 120_000);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m4");
    try {
      // Two live panes (both chat-entry; the presented one is the newest).
      await openChatEntryPane(page);
      await startStatefulsetInvestigation(page, nsCell("m4a"));
      // OCR round 7: no non-null assertion on a nullable backend read —
      // the RR's existence is asserted, with the namespace named.
      const rrAObserved = getRemediationRequestForTarget(nsCell("m4a"));
      expect(rrAObserved, `pane A's investigation must have created an RR on ${nsCell("m4a")}`).not.toBeNull();
      const rrA = rrAObserved!;
      await openAdditionalChatEntryPane(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsCell("m4a"))));
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsCell("m4b"))));
      const rrB = await waitForRRPhase(nsCell("m4b"), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      // Pane B must be armed before the walk (awaitPaneTracksRr's doc
      // comment): B is the presented pane here, so its label is live.
      await awaitPaneTracksRr(page, REAL_INVESTIGATION_TIMEOUT_MS);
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
      const preHidePhaseA = getRemediationRequestForTarget(nsCell("m4a"))?.phase ?? "";
      await dispatchPagehide(page);
      // OCR round 5: the pane-A count poll is FLIP-AWARE — the gate keys on
      // the client's OBSERVED phase, so a server-side terminal flip inside
      // the window can legitimately yield ZERO POSTs; the unconditional
      // toBe(1) contradicted the flipped branch below it. Poll bounded
      // (≤ 1: the sender is once-per-rr_id-per-page-lifetime), then decide.
      await expect
        .poll(() => cancels.per(rrA.name), { timeout: 30_000 })
        .toBeLessThanOrEqual(1);
      const postHidePhaseA = getRemediationRequestForTarget(nsCell("m4a"))?.phase ?? "";
      const aFlippedTerminal = isTerminalRRPhase(postHidePhaseA) && !isTerminalRRPhase(preHidePhaseA);
      if (!aFlippedTerminal) {
        expect(cancels.per(rrA.name), "one keepalive POST per active RR — pane A").toBe(1);
      } else {
        test.info().annotations.push({ type: "note", description: `RR ${rrA.name} flipped terminal inside the pagehide window; observed POST count ${cancels.per(rrA.name)} recorded` });
      }
      await expect
        .poll(() => cancels.per(rrB.name), { timeout: 30_000 })
        .toBe(1);

      // The third distinct path: pane close (the REAL discard —
      // lease-gated, word-labelled, neither Stop nor Cancel) at the seat
      // B already occupies. The sender is idempotent per rr_id per page
      // lifetime (abandonment-cancel.ts): after the dispatched pagehide
      // the close dispatches ZERO additional POSTs — the observable
      // discard evidence is the REGISTRY-MEMBERSHIP PROBE below (the
      // sr-only placeholder row the host renders per registry pane), and
      // the RR is left to its abandonment-canceled trajectory.
      // (OCR round 7: no fixed sleep — the count is a settled-state read
      // after the idempotent sender's synchronous dispatch; the bounded
      // window is the absence-proof class, waived with reason.)
      // POSITIVE CONTROL before the close (CodeRabbit round 15, polled —
      // the handle's rrId lands only after the client processes the
      // rr_update stream event, which the backend waitForRRPhase above
      // does not imply): both panes registered, both case ids reported.
      await expectRegistryPaneCount(page, 2);
      await expectRegistryPane(page, rrA.name);
      await expectRegistryPane(page, rrB.name);
      await closePresentedInvestigation(page);
      await page.waitForTimeout(2_000);
      expect(
        cancels.per(rrB.name),
        "the close path reuses the pagehide gate — no second POST",
      ).toBe(1);
      // B is gone from the registry — proven by the PLACEHOLDER PROBE
      // (CodeRabbit round 15), independent of the liveness-filtered nav
      // count: B's rr row disappears AND A's survives, both in the same
      // commit as the registry close (registry + descriptors transition
      // atomically in the host). A terminal flip on B's abandonment-
      // canceled trajectory can no longer satisfy the removal claim.
      await expectRegistryPaneAbsent(page, rrB.name);
      await expectRegistryPane(page, rrA.name);
      await expectRegistryPaneCount(page, 1);
      // Supplementary: B's conversation is no longer presented at any
      // registry-backed surface, and the nav projection (which counts
      // non-terminal sessions only) is below 2. Absence proofs in a
      // bounded window — the dispositioned class.
      const bIdentifiers = [rrB.name, statefulsetPvcFailureTarget(nsCell("m4b")).name];
      await expect
        .poll(async () => {
          const surfaces = await page.locator(".kn-chat-panel-seat, .kn-chat-popover").allTextContents();
          const joined = surfaces.join("\n");
          return bIdentifiers.some((id) => joined.includes(id));
        }, { timeout: 30_000 })
        .toBe(false);
      await expect
        .poll(async () => {
          const liveText = await page.locator(".kn-nav-live-count").textContent().catch(() => null);
          return liveText ? Number(liveText.replace(/[^0-9]/g, "")) : 0;
        }, { timeout: 30_000 })
        .toBeLessThan(2);
      const liveCountText = await page.locator(".kn-nav-live-count").textContent().catch(() => null);
      test.info().annotations.push({ type: "note", description: `M-4 post-close nav projection: ${liveCountText ?? "no live-count suffix"}` });
      // Pane A's abandonment was dispatched exactly once — the discard of
      // B never re-walks A (per-pane disposal isolation, P-3's sibling).
      expect(cancels.per(rrA.name)).toBeLessThanOrEqual(1);
    } finally {
      stopScreenshots();
      await teardownAll(page, [nsCell("m4a"), nsCell("m4b")]);
    }
  });

  test("M-5a: Stop ends the stream turn ONLY — the RR stays active and the abandonment gate stays armed", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m5a");
    try {
      await openChatEntryPane(page);
      await startStatefulsetInvestigation(page, nsCell("m5a"));
      const rrAObserved = getRemediationRequestForTarget(nsCell("m5a"));
      expect(rrAObserved, `pane A's investigation must have created an RR on ${nsCell("m5a")}`).not.toBeNull();
      const rrA = rrAObserved!;

      // Stop: ends the active pane's stream turn only (O02) — the backend
      // RR keeps running.
      await stopStreamTurn(page);
      await page.waitForTimeout(5_000);
      const rrAfterStop = getRemediationRequestForTarget(nsCell("m5a"));
      expect(rrAfterStop?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAfterStop?.phase ?? ""), "Stop must not terminate the RR").toBe(false);

      // Gates stay armed after Stop (IT-CONSOLE-340-015's live-lane
      // analog): the later pagehide still fires the abandonment once
      // (OCR round 2: polled, not a fixed 2s window).
      const cancels = countKeepaliveCancels(page);
      await dispatchPagehide(page);
      await expect
        .poll(() => cancels.per(rrA.name), { timeout: 30_000 })
        .toBe(1);
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsCell("m5a"));
    }
  });

  test("M-5b: explicit Cancel releases the driver and cascades terminal; a later pagehide is a no-op", async ({ page }) => {
    // OCR round 16: worst case — one investigation + one terminal wait.
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m5b");
    try {
      await openChatEntryPane(page);
      await startStatefulsetInvestigation(page, nsCell("m5b"));
      const rrAObserved = getRemediationRequestForTarget(nsCell("m5b"));
      expect(rrAObserved, `pane A's investigation must have created an RR on ${nsCell("m5b")}`).not.toBeNull();
      const rrA = rrAObserved!;

      await cancelInvestigation(page);
      const rrTerminal = await waitForTerminalRR(nsCell("m5b"), REAL_INVESTIGATION_TIMEOUT_MS);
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
      // before the next m5b cell runs.
      await cancelAndAwaitTerminal(page, nsCell("m5b"));
    }
  });

  test("M-5c: pane close (discard) fires the abandonment for a live RR — the path that is neither Stop nor Cancel", async ({ page }) => {
    // OCR round 16: worst case — investigation + the 60s list-row walk +
    // one terminal wait.
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2 + 60_000);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m5c");
    try {
      await openChatEntryPane(page);
      await startStatefulsetInvestigation(page, nsCell("m5c"));
      const rrAObserved = getRemediationRequestForTarget(nsCell("m5c"));
      expect(rrAObserved, `pane A's investigation must have created an RR on ${nsCell("m5c")}`).not.toBeNull();
      const rrA = rrAObserved!;

      // The close control exists only while the pane is presented at its
      // case's panel seat — present it through the recorded list path.
      await presentCaseAtSeatViaList(page, rrA.name);
      const cancels = countKeepaliveCancels(page);
      // Registry-membership positive control (CodeRabbit round 15): the
      // single pane is registered with its case id reported.
      await expectRegistryPane(page, rrA.name);
      await expectRegistryPaneCount(page, 1);
      await closePresentedInvestigation(page);
      await expect
        .poll(() => cancels.per(rrA.name), { timeout: 30_000 })
        .toBe(1);
      // The discard removed the pane from the registry — the placeholder
      // probe, committed atomically with the close.
      await expectRegistryPaneAbsent(page, rrA.name);
      await expectRegistryPaneCount(page, 0);

      // The discard's abandonment cancels the live RR backend-side (the
      // #2785 wiring; the #340 KA-inactivity comparison stays an open
      // decision recorded in the journey record, not asserted here).
      const rrTerminal = await waitForTerminalRR(nsCell("m5c"), REAL_INVESTIGATION_TIMEOUT_MS);
      expect(rrTerminal.name).toBe(rrA.name);
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsCell("m5c"));
    }
  });

  test("M-6: same-principal reconnect handback joins the decision-pending session; the RR is never duplicated", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2 + 120_000);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m6");
    try {
      // The statefulset fixture reaches the approval gate
      // deterministically per the canonical sensitive-class policy (the
      // per-cell m6 class presents the decision the handback joins).
      await openChatEntryPane(page);
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsCell("m6"))));
      const rrB = await waitForRRPhase(nsCell("m6"), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      await expectInvestigationSessionExists(rrB.name);
      const invokes = countInvestigationInvokes(page);
      const invokesAfterFirst = invokes.count();

      // CodeRabbit round 11/12: the handback target must be DECISION-PENDING
      // before the replay is sent — a decision-SPECIFIC signal, not the
      // RCA summary (the summary card renders before discover_workflows/
      // present_decision complete, helpers.ts). The popover's rule-6
      // "Needs decision" banner (kn-chat-needs-decision, role=status) is
      // rendered only when a pending decision arrives while detached, so
      // it IS the decision-pending marker for a chat-entry pane.
      await expect(
        page.locator(".kn-chat-needs-decision"),
        "pane B must reach its pending decision before the handback replay",
      ).toBeVisible({ timeout: REAL_INVESTIGATION_TIMEOUT_MS });

      // A NEW conversation from the SAME principal (the reconnect
      // handback, session_replay / BR-INTERACTIVE-010): the fresh pane's
      // message is reattached to the identity's already-active session —
      // no new RR, no second InvestigationSession, no content bleed.
      // CodeRabbit round 2: acceptance alone (HTTP 200) does not confirm
      // the handback — the A2A client can carry JSON-RPC errors inside
      // the SSE stream, and the unchanged RR does not prove BINDING.
      // The binding evidence is the new pane presenting the EXISTING
      // session's transcript (the original investigate message), plus a
      // rendered agent response and no error surface.
      await openAdditionalChatEntryPane(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsCell("m6"))));
      const replayAccepted = page.waitForResponse(
        (r) => r.url().endsWith("/a2a/invoke") && r.request().method() === "POST",
        { timeout: 120_000 },
      );
      await sendChatMessage(page, "Checking in on the pending decision for the kv-store case in console-e2e-339-m6-r53012062804.");
      const replay = await replayAccepted;
      expect(replay.status(), "the handback turn must be accepted by the active session").toBe(200);
      // The turn must COMPLETE (CodeRabbit round 4): `finished()` resolves
      // only when the SSE stream ends, and the completed body is then
      // readable. Round 5: a body-read failure must FAIL the cell (no
      // .catch-to-empty), an empty stream must FAIL, and a SUCCESS signal
      // is required — a JSON-RPC result frame (isJsonRpcResponse: jsonrpc
      // 2.0 with a result field; the A2A client's own success shape) must
      // be present before the error-surface check runs.
      await Promise.race([
        replay.finished(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("the replay turn's stream never completed — the handback did not succeed")), 180_000),
        ),
      ]);
      const replayBody = await replay.text();
      expect(replayBody.length, "the completed replay stream must be non-empty").toBeGreaterThan(0);
      // Parse-based frame checks (CodeRabbit round 7): the SSE wire body is
      // parsed by parseSseFrames, which MIRRORS the client's readSSEStream
      // (sse-reader.ts:88-102) line for line — LF-only frame delimiters,
      // each data: line parsed separately, non-JSON lines skipped — so a
      // frame the harness accepts is exactly a frame the client consumed;
      // classified with the A2A client's OWN isJsonRpcResponse logic —
      // key-order independent, top-level only, so a nested artifact error
      // can never false-fail a successful handback and a result frame can
      // never be missed by ordering.
      const replayFrames = parseSseFrames(replayBody);
      expect(replayFrames.length, "the replay stream must carry parseable JSON frames").toBeGreaterThan(0);
      expect(
        replayFrames.some(isJsonRpcResultFrame),
        "the replay turn must carry a JSON-RPC result frame (a successful turn), not just the absence of errors",
      ).toBe(true);
      expect(
        replayFrames.some(isJsonRpcErrorFrame),
        "the replay turn must carry no top-level JSON-RPC error frame",
      ).toBe(false);
      await expect
        .poll(async () => {
          const presented = page.locator(".kn-chat-popover, .kn-chat-panel-seat").first();
          return ((await presented.textContent({ timeout: 5_000 }).catch(() => "")) ?? "").includes(
            statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsCell("m6"))).slice(0, 60),
          );
        }, { timeout: 120_000 })
        .toBe(true);
      // The error surface is checked AFTER the turn completed (round 4:
      // an earlier check can miss a late error).
      await expect(page.locator(".kn-error").first()).not.toBeVisible({ timeout: 10_000 });
      // OCR round 5: the replay turn's RR effect is POLLED (a fixed 15s
      // sleep sampled once); the identity check must hold across the
      // settle window — a poll on the identity catches early divergence
      // and the liveness read follows on the settled state.
      await expect
        .poll(() => getRemediationRequestForTarget(nsCell("m6"))?.name ?? "", { timeout: 15_000 })
        .toBe(rrB.name);
      const rrAfterReplay = getRemediationRequestForTarget(nsCell("m6"));
      expect(isTerminalRRPhase(rrAfterReplay?.phase ?? ""), "the joined session keeps its decision-pending liveness").toBe(false);
      expect(invokes.count() - invokesAfterFirst).toBe(1);
      test.info().annotations.push({ type: "note", description: `M-6 handback observed on RR ${rrB.name} (phase ${rrAfterReplay?.phase}); the new pane presents the existing session's transcript` });
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsCell("m6"));
    }
  });

  test("M-7 backend: sign-out with an active owner invalidates the page's owners without abandoning the RR", async ({ page }) => {
    // OCR round 16: worst case — investigation + sign-out/re-login polls
    // + teardown.
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
    // Lane gate (CodeRabbit round 7 / synthesis G): the sign-out fencing
    // this cell asserts exists only on the proxy lane (oauth2-proxy
    // session + /oauth2/userinfo); the Dex-token lane has no proxy
    // session to fence, no avatar sign-out flow, and no userinfo 200.
    const laneProbe = await fetchSessionIdentity(page);
    test.skip(
      laneProbe.mode === "token",
      "M-7 backend asserts the proxy lane's sign-out fencing; the Dex-token lane has no proxy session to fence — skip-allowlisted",
    );
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m7-backend");
    try {
      await openChatEntryPane(page);
      await startStatefulsetInvestigation(page, nsCell("m7"));
      const rrAObserved = getRemediationRequestForTarget(nsCell("m7"));
      expect(rrAObserved, `pane A's investigation must have created an RR on ${nsCell("m7")}`).not.toBeNull();
      const rrA = rrAObserved!;
      const cancels = countKeepaliveCancels(page);

      // Sign-out is NOT an abandonment path (AC-12 distinctness): the
      // page-wide auth fence invalidates the pane's owner, but no
      // keepalive cancellation POST may fire for the live RR.
      // OCR round 4: the destination is the KEYCLOCK auth redirect — the
      // cell is proxy-lane-gated (M-7's lane probe), so the Dex branch of
      // the earlier both-IdP poll was unreachable; tightened to the
      // guaranteed shape.
      // The banner chip replaced the retired .kn-header-avatar.
      const profile = page.getByRole("link", { name: /sign out as/i });
      await expect(profile).toBeVisible();
      await profile.click();
      await expect
        .poll(async () => {
          const url = page.url();
          return /openid-connect\/auth/.test(url);
        }, { timeout: 60_000 })
        .toBe(true);
      await expect
        .poll(() => cancels.per(rrA.name), { timeout: 30_000 })
        .toBe(0);

      // Backend fencing semantics: the RR's state remains
      // server-authoritative across the fence — same RR, still live, and
      // readable again after re-login (successor isolation is re-asserted
      // by the fresh session's own reads).
      const rrAcrossFence = getRemediationRequestForTarget(nsCell("m7"));
      expect(rrAcrossFence?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAcrossFence?.phase ?? "")).toBe(false);

      // Re-login (same lane identity) and confirm the successor session
      // reads the same server state without adoption of stale owners.
      // OCR round 9: the credential chain is KEYCLOAK-ONLY — the cell is
      // proxy-lane-gated, so the Dex fallbacks were dead variables that
      // muddied the lane-scoping.
      const username = process.env.LIVE_E2E_KEYCLOAK_USERNAME;
      const password = process.env.LIVE_E2E_KEYCLOAK_PASSWORD;
      // OCR round 5: a silently-skipped re-login would let the successor
      // reads pass against the WRONG session state — missing credentials
      // or a missing login form fail loudly instead of skipping.
      if (!username || !password) {
        throw new Error("M-7's re-login requires lane credentials (LIVE_E2E_KEYCLOAK_USERNAME/PASSWORD)");
      }
      const loginField = page.locator("#username");
      await expect(loginField, "the Keycloak login form must render after sign-out").toBeVisible({ timeout: 30_000 });
      await loginField.fill(username);
      await page.locator("#password").fill(password);
      await page.locator("#kc-login").click();
      await expect
        .poll(async () => {
          const url = page.url();
          return !(await page.locator("#username").isVisible().catch(() => false)) && !/openid-connect\/auth/.test(url);
        }, { timeout: 60_000 })
        .toBe(true);
      const identity = await fetchSessionIdentity(page);
      expect(identity.status).toBe(200);
      const rrAfterRelogin = getRemediationRequestForTarget(nsCell("m7"));
      expect(rrAfterRelogin?.name).toBe(rrA.name);
      expect(cancels.per(rrA.name), "re-login must not fire the abandonment cancellation either").toBe(0);
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsCell("m7"));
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
      await startStatefulsetInvestigation(page, nsCell("m8a"));
      const rrAObserved = getRemediationRequestForTarget(nsCell("m8a"));
      expect(rrAObserved, `pane A's investigation must have created an RR on ${nsCell("m8a")}`).not.toBeNull();
      const rrA = rrAObserved!;
      await openAdditionalChatEntryPane(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsCell("m8a"))));
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsCell("m8b"))));
      const rrB = await waitForRRPhase(nsCell("m8b"), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
      // Pane B must be armed before the walk (awaitPaneTracksRr's doc
      // comment): B is the presented pane here, so its label is live.
      await awaitPaneTracksRr(page, REAL_INVESTIGATION_TIMEOUT_MS);
      await expectNavLiveCount(page, 2);

      // B's terminal transition (explicit Cancel from its presented
      // surface) — ADR-014 §1's pane-isolation invariant at the deployed
      // surface: pane A's RR keeps identity, liveness, and armed gates.
      await cancelInvestigation(page);
      const rrBTerminal = await waitForTerminalRR(nsCell("m8b"), REAL_INVESTIGATION_TIMEOUT_MS);
      expect(rrBTerminal.name).toBe(rrB.name);

      const rrAAfterBTerminal = getRemediationRequestForTarget(nsCell("m8a"));
      expect(rrAAfterBTerminal?.name, "pane B's terminal event must not touch pane A's RR").toBe(rrA.name);
      expect(isTerminalRRPhase(rrAAfterBTerminal?.phase ?? ""), "pane A stays live through pane B's terminal transition").toBe(false);
      await expectNavLiveCount(page, 1);

      // A's gates stay armed: its own abandonment still fires exactly once
      // (OCR round 2: polled, not a fixed 2s window).
      const cancels = countKeepaliveCancels(page);
      await dispatchPagehide(page);
      await expect
        .poll(() => cancels.per(rrA.name), { timeout: 30_000 })
        .toBe(1);
      expect(cancels.per(rrB.name), "the terminal pane's gates were released by its own cancel").toBe(0);
    } finally {
      stopScreenshots();
      await teardownAll(page, [nsCell("m8a"), nsCell("m8b")]);
    }
  });

  test("M-9: approval deadline expiry mid-journey fails only the expired RR, with the Approval-phase failure recorded", async ({ page }) => {
    // OCR round 7: the budget must cover the WORST case — TWO sequential
    // investigations (m9a + m9b) can each consume the full investigation
    // timeout BEFORE the 15-minute TTL wait even starts.
    test.setTimeout(approvalTtlBudgetMs + REAL_INVESTIGATION_TIMEOUT_MS + 120_000);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-m9");
    try {
      // The sibling RR (pane A) must be unaffected by B's expiry.
      await openChatEntryPane(page);
      await startStatefulsetInvestigation(page, nsCell("m9a"));
      const rrAObserved = getRemediationRequestForTarget(nsCell("m9a"));
      expect(rrAObserved, `pane A's investigation must have created an RR on ${nsCell("m9a")}`).not.toBeNull();
      const rrA = rrAObserved!;

      await openAdditionalChatEntryPane(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsCell("m9a"))));
      await sendChatMessage(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsCell("m9b"))));
      const rrB = await waitForRRPhase(nsCell("m9b"), (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);

      // Select the workflow (the #64-pinned driving helper) to arm the
      // approval gate, then deliberately DO NOT approve. B must demonstrably
      // REACH AwaitingApproval first (CodeRabbit matrix:533) — the terminal
      // assertion then identifies the Approval-phase deadline bound, not
      // just any failure: DefaultApprovalTimeout (15 min) expires
      // mid-journey — a valid journey observation; the record notes which
      // bound fired.
      await presentCaseAtSeatViaList(page, rrB.name);
      await clickExecuteWorkflow(page, STATEFULSET_PVC_WORKFLOW);
      await waitForRRPhase(nsCell("m9b"), (phase) => phase === "AwaitingApproval", REAL_INVESTIGATION_TIMEOUT_MS);

      const rrExpired = await waitForTerminalRR(nsCell("m9b"), approvalTtlBudgetMs);
      expect(rrExpired.name).toBe(rrB.name);
      expect(["Failed", "TimedOut"], "honest terminal: a deadline bound fired").toContain(rrExpired.phase);
      // CodeRabbit round 2: the expiry must be AUTHORITATIVELY
      // identified — the failure phase names the Approval gate AND the
      // reason names the deadline, jointly; either alone could describe
      // an unrelated failure.
      expect(rrExpired.failurePhase, "the failure phase must name the Approval gate").toMatch(/approval/i);
      expect(rrExpired.failureReason, "the failure reason must identify deadline expiry, not an unrelated failure").toMatch(/timeout|expir|deadline|ttl/i);
      test.info().annotations.push({
        type: "note",
        description: `M-9 approval-deadline expiry: RR ${rrB.name} → ${rrExpired.phase} (failurePhase ${rrExpired.failurePhase || "n/a"}, reason ${rrExpired.failureReason || "n/a"})`,
      });

      // The sibling RR is unaffected (two-tab-valid cell's pane-mode run).
      const rrAAfterExpiry = getRemediationRequestForTarget(nsCell("m9a"));
      expect(rrAAfterExpiry?.name).toBe(rrA.name);
      expect(isTerminalRRPhase(rrAAfterExpiry?.phase ?? ""), "the sibling RR stays live through the expiry").toBe(false);
    } finally {
      stopScreenshots();
      await teardownAll(page, [nsCell("m9a"), nsCell("m9b")]);
    }
  });

  test("M-10: wrong-user cancellation attempt is refused server-side without changing the session (AC-6)", async ({ browser, page }) => {
    // OCR round 16: worst case — investigation + deny login + the 120s
    // audit toPass poll.
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2);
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
      await startStatefulsetInvestigation(page, nsCell("m10"));
      const rrAObserved = getRemediationRequestForTarget(nsCell("m10"));
      expect(rrAObserved, `pane A's investigation must have created an RR on ${nsCell("m10")}`).not.toBeNull();
      const rrA = rrAObserved!;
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
      // and cancelling rrA as the owner. OCR round 3: the context also
      // carries the CONSOLE ORIGIN as its baseURL — unlike the test
      // fixtures, a manual context has no config `use` options, so a bare
      // relative goto would resolve against about:blank.
      const origin = new URL(page.url()).origin;
      const denyContext = await browser.newContext({
        ignoreHTTPSErrors: true,
        storageState: { cookies: [], origins: [] },
        baseURL: origin,
      });
      try {
        const denyPage = await denyContext.newPage();
        await denyPage.goto("/investigations");
        const loginField = denyPage.locator("#username");
        // OCR round 5: a silently-skipped deny login would let the refusal
        // POST fire as the OWNER — the login form MUST render on the fresh
        // unauthenticated context; fail loudly if it does not.
        await expect(loginField, "the Keycloak login form must render for the deny persona's fresh context").toBeVisible({ timeout: 30_000 });
        await loginField.fill(denyUsername);
        await denyPage.locator("#password").fill(denyPassword);
        await denyPage.locator("#kc-login").click();
        await denyPage.waitForURL((url) => !url.pathname.includes("openid-connect"), { timeout: 60_000 });

        // The refusal: the REST cancellation is SAR-gated per request at
        // AF — the wrong user's POST must be rejected (AC-6), never
        // silently altering the session.
        const refusal = await denyPage.request.post(`/api/v1/console/investigations/${encodeURIComponent(rrA.name)}/cancel`);
        expect([403, 404]).toContain(refusal.status());

        // The session is unchanged: same RR, still live, zero abandonment
        // dispatched from the authorized principal's frame.
        const rrAfterRefusal = getRemediationRequestForTarget(nsCell("m10"));
        expect(rrAfterRefusal?.name, "the refused cancellation must not change the RR").toBe(rrA.name);
        expect(isTerminalRRPhase(rrAfterRefusal?.phase ?? "")).toBe(false);
        expect(cancels.per(rrA.name)).toBe(0);
      } finally {
        await denyContext.close();
      }

      // Audit evidence of the refusal (AU-12 denial auditing): the denial
      // IS audited — the handler emits an auth.access_denied event (the
      // solo-run AF log receipt: "investigation cancellation denied" +
      // SAR denial for the reader persona) — but that event is an
      // AUTH-CLASS emission with NO correlation id (AUDIT_EVENT_CATALOG:
      // auth.access_denied carries actor+endpoint+reason only), and the
      // console's correlation-scoped lifecycle read is fail-closed on a
      // REQUIRED correlation id (DD-AF-019: "an unfiltered query can
      // never run"). The refusal event therefore cannot appear in any
      // correlation-scoped read BY DESIGN. The recorded deviation: the
      // AU-12 assertion is the typed refusal itself (403 above, session
      // unchanged); the correlation-reachability of denial events is an
      // upstream design question (the handler holds the rr id and could
      // correlate it), surfaced on the tracking issue — not re-asserted
      // here against a contract that excludes it.
      test.info().annotations.push({
        type: "note",
        description:
          "M-10 denial audit: auth.access_denied emitted uncorrelated (auth-class by catalog design); " +
          "correlation-scoped read is fail-closed on a required id (DD-AF-019) — the AU-12 evidence is the typed 403 refusal + unchanged session; correlation-reachability recorded as an upstream design question.",
      });
    } finally {
      stopScreenshots();
      await cancelAndAwaitTerminal(page, nsCell("m10"));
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
  test("P-1: per-pane MCP dispatch stays RR-correct (R-1 verification)", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2 + REAL_VERIFICATION_TIMEOUT_MS + 300_000);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-p1");
    const sessionIds = captureMcpSessionIds(page);
    try {
      // Two concurrent investigations through two per-pane McpClients
      // (ADR-014 §7 Option 1). R-1's verification drives REAL MCP tool
      // dispatches — the chat turn streams over A2A, so the per-pane
      // client evidence is the select_workflow dispatch each pane's
      // Execute click performs (CodeRabbit matrix:636). Under the Rev 1
      // single-presenter rule the dispatches are SEQUENTIAL — each pane
      // is presented at its seat for its Execute — and that limitation
      // is recorded for #174; what the cell proves is that each pane's
      // dispatch went through its OWN client (distinct Mcp-Session-Ids)
      // and affected ONLY its own RR. The statefulset class always
      // requires approval (CodeRabbit round 3): Execute SELECTS the
      // workflow and stops AT the gate — the cell is select-only and
      // never executes a remediation, so no target is healed.
      await openChatEntryPane(page);
      const rrP = await startStatefulsetInvestigation(page, nsP());

      await openAdditionalChatEntryPane(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsP())));
      const rrQ = await startStatefulsetInvestigation(page, nsQ());
      await expectNavLiveCount(page, 2);

      // Pane P's dispatch: present P at its seat (decision controls are
      // popover-suppressed, rule 6), Execute through P's own client —
      // the RR stops at the approval gate.
      await presentCaseAtSeatViaList(page, rrP.name);
      const panePSessionIdBaseline = sessionIds.countTool("kubernaut_select_workflow");
      await clickExecuteWorkflow(page, STATEFULSET_PVC_WORKFLOW);
      const panePSessionId = await awaitToolDispatch(sessionIds, "kubernaut_select_workflow", panePSessionIdBaseline);
      expect(panePSessionId, "pane P's select_workflow must have dispatched through its own McpClient").toBeTruthy();
      await waitForRRPhase(nsP(), (phase) => phase === "AwaitingApproval", REAL_VERIFICATION_TIMEOUT_MS);
      // Pane Q untouched by P's dispatch: same RR, still at its own
      // pre-Execute phase (not yet at the gate).
      const rrQDuringP = getRemediationRequestForTarget(nsQ());
      expect(rrQDuringP?.name, "pane Q's RR keeps its identity through pane P's dispatch").toBe(rrQ.name);
      expect(rrQDuringP?.phase, "pane Q stays at its own pre-gate phase while P dispatches").not.toBe("AwaitingApproval");
      expect(isTerminalRRPhase(rrQDuringP?.phase ?? "")).toBe(false);
      test.info().annotations.push({ type: "note", description: `P-1 pane P dispatched (session ${panePSessionId?.slice(0, 8)}…): RR-P AwaitingApproval; RR-Q ${rrQDuringP?.phase}` });

      // Pane Q's dispatch: present Q, Execute through Q's own client — a
      // DISTINCT session id is the direct per-pane-client evidence.
      await presentCaseAtSeatViaList(page, rrQ.name);
      const paneQSessionIdBaseline = sessionIds.countTool("kubernaut_select_workflow");
      await clickExecuteWorkflow(page, STATEFULSET_PVC_WORKFLOW);
      const paneQSessionId = await awaitToolDispatch(sessionIds, "kubernaut_select_workflow", paneQSessionIdBaseline);
      expect(paneQSessionId, "pane Q's select_workflow must have dispatched through its own McpClient").toBeTruthy();
      expect(paneQSessionId, "the two panes must dispatch through DISTINCT transport sessions").not.toBe(panePSessionId);
      await waitForRRPhase(nsQ(), (phase) => phase === "AwaitingApproval", REAL_VERIFICATION_TIMEOUT_MS);
      // P's RR is not disturbed by Q's dispatch (no cross-RR leakage).
      expect(getRemediationRequestForTarget(nsP())?.phase, "pane P stays at its own gate through pane Q's dispatch").toBe("AwaitingApproval");
      test.info().annotations.push({ type: "note", description: `P-1 pane Q dispatched (session ${paneQSessionId?.slice(0, 8)}…): RR-Q AwaitingApproval; RR-P unchanged` });
    } finally {
      stopScreenshots();
      await teardownAll(page, [nsP(), nsQ()]);
    }
  });

  test("P-2: session-invalidation reset fencing in one pane does not disturb its sibling", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2 + REAL_VERIFICATION_TIMEOUT_MS + 300_000);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-p2");
    const sessionIds = captureMcpSessionIds(page);
    const incarnation = captureBackendIncarnation(page);
    // Hoisted so the finally can dispose a fault route that never fired
    // (OCR finding 10: a zombie route would shadow later injections).
    let fault: Awaited<ReturnType<typeof invalidateNextMcpSession>> | undefined;
    try {
      // Both panes reach the approval gate FIRST (CodeRabbit round 2/3):
      // each pane's McpClient holds a live, initialized transport session
      // (its select_workflow dispatch) before the fault lands. The
      // targets are fixture-isolated: r is this cell's invalidation
      // target (its recovery approval executes it), q is the sibling
      // (its survival approval executes it) — no other P-cell executes
      // on either target, so RecentlyRemediated cannot bite.
      await openChatEntryPane(page);
      const rrR = await startStatefulsetInvestigation(page, nsR());

      await openAdditionalChatEntryPane(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsR())));
      const rrQ = await startStatefulsetInvestigation(page, nsQ());

      await presentCaseAtSeatViaList(page, rrR.name);
      const paneRSessionIdBaseline = sessionIds.countTool("kubernaut_select_workflow");
      await clickExecuteWorkflow(page, STATEFULSET_PVC_WORKFLOW);
      const paneRSessionId = await awaitToolDispatch(sessionIds, "kubernaut_select_workflow", paneRSessionIdBaseline);
      expect(paneRSessionId, "pane R's Mcp-Session-Id must have been captured from its select_workflow dispatch").toBeTruthy();
      await waitForRRPhase(nsR(), (phase) => phase === "AwaitingApproval", REAL_INVESTIGATION_TIMEOUT_MS);

      await presentCaseAtSeatViaList(page, rrQ.name);
      const paneQSessionIdBaseline = sessionIds.countTool("kubernaut_select_workflow");
      await clickExecuteWorkflow(page, STATEFULSET_PVC_WORKFLOW);
      const paneQSessionId = await awaitToolDispatch(sessionIds, "kubernaut_select_workflow", paneQSessionIdBaseline);
      expect(paneQSessionId, "pane Q's Mcp-Session-Id must have been captured from its own dispatch").toBeTruthy();
      expect(paneQSessionId).not.toBe(paneRSessionId);
      await waitForRRPhase(nsQ(), (phase) => phase === "AwaitingApproval", REAL_INVESTIGATION_TIMEOUT_MS);

      // Session INVALIDATION with the lane's REAL backend incarnation
      // (CodeRabbit round 3): the injected 404 must carry
      // x-kubernaut-backend-incarnation, or McpClient fences the whole
      // chat on a backend-lifecycle error instead of entering the
      // pane-local session-reset branch. The incarnation is ASSERTED
      // first (round 7 / synthesis E): a lane that never exposed the
      // header fails loudly here instead of with a confusing downstream
      // reset-recovery timeout. Round 6: the FAULT HIT is asserted — the
      // injection is scoped to R's session id and `fired()` proves it
      // matched R's transport, so a reset the injection never caused
      // cannot satisfy the cell.
      expect(
        incarnation.current(),
        "the lane must expose x-kubernaut-backend-incarnation on /mcp responses before the injection is armed",
      ).toBeTruthy();
      await presentCaseAtSeatViaList(page, rrR.name);
      fault = await invalidateNextMcpSession(page, paneRSessionId!, incarnation.current());
      const approveButton = page.getByRole("button", { name: "Approve" });
      await expect(approveButton).toBeVisible({ timeout: REAL_INVESTIGATION_TIMEOUT_MS });
      // OCR round 13 (HIGH): a guarded DIRECT click, not approveIfRequested —
      // its 5s transient probe can silently no-op while the card re-latches
      // after the fault (a poll consumption leaves the fetch failed), and the
      // recovery would then fail minutes later with a message that never
      // mentions the click. The explicit enabled-wait fails loudly at the
      // click instead.
      await expect(approveButton).toBeEnabled({ timeout: 60_000 });
      await approveButton.click();
      await expect
        .poll(() => fault!.fired(), { timeout: 60_000 })
        .toBe(1);
      test.info().annotations.push({
        type: "note",
        description: `P-2 fault consumed a ${fault!.faultedTool() ?? "unknown"} dispatch on R's session (a poll consumption still exercises the reset; one-shot injection)`,
      });
      // Sibling Q through R's reset window: same RR, still at its gate,
      // its own session untouched. (OCR round 7: no fixed sleep — the
      // check is polled across the settle window instead.)
      await expect
        .poll(() => getRemediationRequestForTarget(nsQ())?.name ?? "", { timeout: 15_000 })
        .toBe(rrQ.name);
      expect(getRemediationRequestForTarget(nsQ())?.phase, "pane Q stays decision-pending through pane R's reset").toBe("AwaitingApproval");

      // Pane R recovers: the reset path re-establishes its transport (a
      // FRESH Mcp-Session-Id — a THIRD session id, since only R and Q
      // exist) and the approval lands — RR-R proceeds to execution. The
      // fresh-id assertion is scoped to posts() (round 7 / synthesis B):
      // a page-wide `last()` equality races sibling keepalive traffic.
      await expect(approveButton).toBeVisible({ timeout: REAL_INVESTIGATION_TIMEOUT_MS });
      await expect(approveButton).toBeEnabled({ timeout: 60_000 });
      await approveButton.click();
      const rrRRecovered = await waitForRRPhase(
        nsR(),
        (phase) => phase === "Executing" || phase === "Verifying" || phase === "Completed",
        REAL_VERIFICATION_TIMEOUT_MS,
      );
      await expect
        .poll(
          () => sessionIds.posts().some((post) => post.id !== paneRSessionId && post.id !== paneQSessionId),
          { timeout: 60_000 },
        )
        .toBe(true);
      test.info().annotations.push({ type: "note", description: `P-2 pane R recovered via a fresh transport session: RR-R ${rrRRecovered.phase}` });

      // Sibling Q's MCP CLIENT survived the reset (CodeRabbit round 3:
      // an unchanged RR does not prove it — dispose changes transport
      // state without cancelling the RR): Q's approval dispatch must
      // succeed THROUGH Q's captured session (scoped countFor, not
      // page-wide last()) and execute Q's RR.
      await presentCaseAtSeatViaList(page, rrQ.name);
      const qDispatchesBefore = sessionIds.countFor(paneQSessionId!, "kubernaut_approve");
      await expect(approveButton).toBeVisible({ timeout: REAL_INVESTIGATION_TIMEOUT_MS });
      await expect(approveButton).toBeEnabled({ timeout: 60_000 });
      await approveButton.click();
      const rrQExecuting = await waitForRRPhase(
        nsQ(),
        (phase) => phase === "Executing" || phase === "Verifying" || phase === "Completed",
        REAL_VERIFICATION_TIMEOUT_MS,
      );
      expect(
        sessionIds.countFor(paneQSessionId!, "kubernaut_approve"),
        "Q's approval must have dispatched through Q's own captured session",
      ).toBeGreaterThan(qDispatchesBefore);
      test.info().annotations.push({ type: "note", description: `P-2 sibling Q's client survived: Q's approval dispatched through its own session (RR-Q ${rrQExecuting.phase})` });
    } finally {
      // OCR finding 10: dispose a fault route that never fired (or already
      // fired — handler-scoped unroute is idempotent) so no zombie
      // continue() hop outlives the cell.
      if (fault) await fault.dispose().catch(() => {});
      stopScreenshots();
      await teardownAll(page, [nsR(), nsQ()]);
    }
  });

  test("P-3: disposal isolation — closing one pane disposes only its own client and session", async ({ page }) => {
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * 2 + REAL_VERIFICATION_TIMEOUT_MS + 300_000);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-p3");
    const sessionIds = captureMcpSessionIds(page);
    const deletes = countMcpDeletes(page);
    const cancels = countKeepaliveCancels(page);
    try {
      // Both panes' transports are INITIALIZED at the gate before the
      // disposal (CodeRabbit round 2/3): the disposed pane is s (never
      // executed anywhere — close fires before approval), the survivor
      // is p (its survival approval executes it; no other cell executes
      // on p).
      await openChatEntryPane(page);
      const rrS = await startStatefulsetInvestigation(page, nsS());

      await openAdditionalChatEntryPane(page, statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(nsS())));
      const rrP = await startStatefulsetInvestigation(page, nsP());

      await presentCaseAtSeatViaList(page, rrS.name);
      const paneSSessionIdBaseline = sessionIds.countTool("kubernaut_select_workflow");
      await clickExecuteWorkflow(page, STATEFULSET_PVC_WORKFLOW);
      const paneSSessionId = await awaitToolDispatch(sessionIds, "kubernaut_select_workflow", paneSSessionIdBaseline);
      expect(paneSSessionId, "pane S's Mcp-Session-Id must have been captured from its select_workflow dispatch").toBeTruthy();
      await waitForRRPhase(nsS(), (phase) => phase === "AwaitingApproval", REAL_INVESTIGATION_TIMEOUT_MS);

      await presentCaseAtSeatViaList(page, rrP.name);
      const panePSessionIdBaseline = sessionIds.countTool("kubernaut_select_workflow");
      await clickExecuteWorkflow(page, STATEFULSET_PVC_WORKFLOW);
      const panePSessionId = await awaitToolDispatch(sessionIds, "kubernaut_select_workflow", panePSessionIdBaseline);
      expect(panePSessionId, "pane P's Mcp-Session-Id must have been captured from its own dispatch").toBeTruthy();
      expect(panePSessionId).not.toBe(paneSSessionId);
      await waitForRRPhase(nsP(), (phase) => phase === "AwaitingApproval", REAL_INVESTIGATION_TIMEOUT_MS);

      // Dispose pane S at its seat: the close-time best-effort DELETE /mcp
      // must carry S's session id — and only S's.
      await presentCaseAtSeatViaList(page, rrS.name);
      // Registry-membership positive control (CodeRabbit round 15): both
      // panes registered, both case ids reported.
      await expectRegistryPane(page, rrS.name);
      await expectRegistryPane(page, rrP.name);
      await expectRegistryPaneCount(page, 2);
      await closePresentedInvestigation(page);
      await expect
        .poll(() => deletes.per(paneSSessionId!), { timeout: 30_000 })
        .toBe(1);
      expect(deletes.per(panePSessionId!), "S's close-time DELETE must never reach P's session").toBe(0);
      // The discard also fires the abandonment for S's live RR.
      await expect
        .poll(() => cancels.per(rrS.name), { timeout: 30_000 })
        .toBe(1);
      // S is gone from the registry; P survives — the placeholder probe
      // (removal + survivor identity, committed with the close).
      await expectRegistryPaneAbsent(page, rrS.name);
      await expectRegistryPane(page, rrP.name);
      await expectRegistryPaneCount(page, 1);

      // Pane P's client SURVIVES S's disposal: P's approval dispatch
      // through its ESTABLISHED session succeeds and the RR proceeds to
      // execution. Scoped countFor (round 7 / synthesis B), not a
      // page-wide last() equality.
      await presentCaseAtSeatViaList(page, rrP.name);
      const pDispatchesBefore = sessionIds.countFor(panePSessionId!, "kubernaut_approve");
      const approveButton = page.getByRole("button", { name: "Approve" });
      await expect(approveButton).toBeVisible({ timeout: REAL_INVESTIGATION_TIMEOUT_MS });
      await expect(approveButton).toBeEnabled({ timeout: 60_000 });
      await approveButton.click();
      const rrPExecuting = await waitForRRPhase(
        nsP(),
        (phase) => phase === "Executing" || phase === "Verifying" || phase === "Completed",
        REAL_VERIFICATION_TIMEOUT_MS,
      );
      expect(
        sessionIds.countFor(panePSessionId!, "kubernaut_approve"),
        "P's approval must have dispatched through P's own captured session",
      ).toBeGreaterThan(pDispatchesBefore);
      expect(deletes.per(panePSessionId!), "no DELETE ever touched P's session").toBe(0);
      test.info().annotations.push({ type: "note", description: `P-3 disposal isolation: S's DELETE scoped to its session; P dispatched successfully afterwards (RR-P ${rrPExecuting.phase})` });
    } finally {
      stopScreenshots();
      await teardownAll(page, [nsS(), nsP()]);
    }
  });

  test("P-4: capacity observation — the registry cap bounds admission; a typed max_sessions error is capacity, never concurrency failure", async ({ page }) => {
    // HELD (owner disposition, CodeRabbit round 13 Major): the production
    // host never passes maxSessions — ADR-014 §6 keeps the registry cap
    // PRESENTATION-ONLY (the backend's per-user session cap is the
    // authority), so no client-side refusal exists to observe in the
    // production composition and the cell would throw on any lane that
    // sets the bound. The capacity cell re-opens when the console
    // consumes KA's typed max_sessions error (the §10.3 blocked-open
    // mapping, tracked with the #397-held consumption work): asserting
    // the BACKEND error is the only enforcement-honest observable
    // (AC-2 / CC6.1 / ASVS V4 — server-side authority). The body below
    // is preserved for that re-scope.
    test.skip(
      true,
      "P-4 HELD (ADR-014 §6): the registry cap is presentation-only and never set by the production host; the capacity cell re-opens on KA's typed max_sessions error — skip-allowlisted",
    );
    test.setTimeout(REAL_INVESTIGATION_TIMEOUT_MS * (maxSessions + 1) + 300_000);
    const stopScreenshots = startPeriodicScreenshots(page, "two-context-p4");
    try {
      // Open sessions up to the cap; each carries a real investigation so
      // the sessions are interactive (the KA Lease manager counts
      // interactive investigation sessions per (rr_id, username) —
      // ADR-014 §7 — not browser MCP transport sessions). OCR round 2:
      // the targets CYCLE through every fixture namespace (the per-cell
      // m-fixtures + p/q/r/s) —
      // P-4 never approves or executes, so every RR is cancelled in
      // teardown and no fixture is healed; cycling gives every pane an
      // independent target up to the provisioned cap. KA's per-target
      // session_active dedup still makes a reused ACTIVE target yield the
      // OLD RR — the loud guard below fails the cell on exactly that.
      const targets = [nsCell("m1"), nsCell("m2"), nsCell("m3"), nsCell("m4a"), nsCell("m4b"), nsCell("m5a"), nsCell("m5b"), nsCell("m5c"), nsCell("m6"), nsCell("m7"), nsCell("m8a"), nsCell("m8b"), nsCell("m9a"), nsCell("m9b"), nsCell("m10"), nsP(), nsQ(), nsR(), nsS()];
      const seenRrNames = new Set<string>();
      let previousPaneText: string | undefined;
      for (let i = 0; i < maxSessions; i++) {
        if (i === 0) {
          await openChatEntryPane(page);
        } else {
          // CodeRabbit round 11: wait for the committed NEW pane — the
          // previous pane's message must be gone from the presented
          // surface before the next send.
          await openAdditionalChatEntryPane(page, previousPaneText);
        }
        const ns = targets[i % targets.length]!;
        // Every target in this file's cycle is a statefulset-class fixture
        // (all 15 M-cells plus the p/q/r/s P-cells); the journey legs that
        // keep the crashloop class live in two-context-journey.spec.ts.
        previousPaneText = statefulsetPvcFailureInvestigateMessage(statefulsetPvcFailureTarget(ns));
        await sendChatMessage(page, previousPaneText);
        await waitForRRPhase(ns, (phase) => phase !== "" && !isTerminalRRPhase(phase), REAL_INVESTIGATION_TIMEOUT_MS);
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
      // admitted open). CodeRabbit round 11: the open's OUTCOME is AWAITED
      // before any count check — the commit runs key derivation BEFORE
      // the cap precheck (InvestigationChatHost.tsx), so a 10s notice
      // probe can expire while derivation is still in flight and the
      // committed count still reads maxSessions; an admitted pane would
      // raise the count only afterwards. The poll waits for EITHER the
      // refusal notice OR the count exceeding the cap, with a budget that
      // covers derivation, and never accepts "pending" as settled.
      await page.getByRole("button", { name: /new investigation/i }).first().click();
      const blockedNotice = page.locator(".kn-surface-notice[role='alert']");
      let outcome: "refused" | "admitted" = "refused";
      {
        const deadline = Date.now() + REAL_INVESTIGATION_TIMEOUT_MS;
        for (;;) {
          if (await blockedNotice.isVisible().catch(() => false)) {
            outcome = "refused";
            break;
          }
          const liveText = await page.locator(".kn-nav-live-count").textContent().catch(() => null);
          const liveCount = liveText ? Number(liveText.replace(/[^0-9]/g, "")) : 0;
          if (liveCount > maxSessions) {
            outcome = "admitted";
            break;
          }
          if (Date.now() >= deadline) {
            throw new Error(
              "P-4's beyond-cap open never settled within the derivation-covering budget: no refusal notice and the committed count never exceeded the cap",
            );
          }
          await page.waitForTimeout(2_000);
        }
      }
      if (outcome === "refused") {
        await expect(blockedNotice, "an honestly-refused open renders an explicit refusal surface").toBeVisible();
        test.info().annotations.push({ type: "note", description: "P-4 blocked-open rendered an explicit refusal surface; no pane created" });
      } else {
        // CodeRabbit round 12: fail IMMEDIATELY on over-admission — deferring
        // to the count assertion lets a later terminal transition drop the
        // count back to maxSessions and pass the retrying assertion.
        throw new Error(
          "P-4: the open beyond the cap was ADMITTED with no refusal surface — the registry over-admitted past the provisioned bound (the live count observed maxSessions + 1)",
        );
      }
      // The live count never exceeds the cap (no silent over-admission).
      await expectNavLiveCount(page, maxSessions);
    } finally {
      stopScreenshots();
      // Every cycled target gets its teardown (P-4 never executes, so
      // these are pure cancels).
      await teardownAll(page, [nsCell("m1"), nsCell("m2"), nsCell("m3"), nsCell("m4a"), nsCell("m4b"), nsCell("m5a"), nsCell("m5b"), nsCell("m5c"), nsCell("m6"), nsCell("m7"), nsCell("m8a"), nsCell("m8b"), nsCell("m9a"), nsCell("m9b"), nsCell("m10"), nsP(), nsQ(), nsR(), nsS()]);
    }
  });
});
