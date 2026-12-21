/**
 * #358 Rev 1 — pure chat-surface state machine tests (ADR-014 Rev 1
 * amendment rules 3, 4, 5, 7, 10, 11).
 *
 * Control objectives: WCAG 2.1.1/4.1.3 (window transitions announce through
 * a polite live region and never steal focus on auto-pop-out; named focus
 * targets per transition), OWASP ASVS V5.1 (retained/cached content is
 * labeled last-observed — a restored session never projects live), FedRAMP
 * AU-2/AU-3 (window close vs session close keep distinct evidence: "Return
 * to case" never discards).
 */
import { describe, expect, it } from "vitest";
import {
  initialPopoverWindow,
  isDecisionPhase,
  isTerminalPhase,
  liveForPopOut,
  projectLiveCounts,
  restoredSessionOpensWindow,
  suppressedForPopOut,
  surfaceTransition,
  type PopoverWindowState,
  type SessionLivenessInput,
  type SurfaceContext,
} from "./chat-surface-state";

const session = (overrides: Partial<SessionLivenessInput> = {}): SessionLivenessInput => ({
  phase: undefined,
  streaming: false,
  terminalEpoch: 0,
  decisionEpoch: 0,
  ...overrides,
});

const ctx = (
  sessions: Record<string, SessionLivenessInput>,
  mountedRouteSessionId: string | null = null,
  rawMountedRouteSessionId: string | null = mountedRouteSessionId,
  caseLessSessionIds: readonly string[] = [],
): SurfaceContext => ({
  mountedRouteSessionId,
  sessions,
  rawMountedRouteSessionId,
  caseLessSessionIds: [...caseLessSessionIds],
});

function step(window: PopoverWindowState, event: Parameters<typeof surfaceTransition>[1], context: SurfaceContext) {
  return surfaceTransition(window, event, context);
}

describe("chat-surface-state (ADR-014 Rev 1 amendment)", () => {
  it("UT-CONSOLE-POPOVER-001 [WCAG 4.1.3]: navigate-away from a streaming session pops the window with a polite announcement and NO focus steal (R3/R8)", () => {
    const sessions = { s1: session({ streaming: true }) };
    const result = step(initialPopoverWindow, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx(sessions, null));
    expect(result.window.sessionId).toBe("s1");
    expect(result.announcement).toBeTruthy();
    expect(result.focus).toBe("none");
  });

  it("UT-CONSOLE-POPOVER-002 [ASVS V5.1]: navigate-away from a non-terminal session with a PENDING DECISION pops the window; plain non-terminal sessions do NOT (R3)", () => {
    const pending = { s1: session({ phase: "decision", decisionEpoch: 1 }) };
    expect(step(initialPopoverWindow, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx(pending)).window.sessionId).toBe("s1");

    const quiet = { s1: session({ phase: "investigating" }) };
    expect(step(initialPopoverWindow, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx(quiet)).window.sessionId).toBeNull();
  });

  it("UT-CONSOLE-POPOVER-003 [AU-2/AU-3]: terminal sessions stay at their routes — navigate-away never pops them (R3)", () => {
    const sessions = { s1: session({ phase: "complete", terminalEpoch: 1 }) };
    const result = step(initialPopoverWindow, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx(sessions));
    expect(result.window.sessionId).toBeNull();
    expect(result.announcement).toBeNull();
  });

  it("UT-CONSOLE-POPOVER-004 [WCAG 4.1.3]: manual pop-out focuses the window composer; the mounted route is never popped (R7/R8)", () => {
    const sessions = { s1: session({ streaming: true }), s2: session({ streaming: true }) };
    const mounted = step(initialPopoverWindow, { type: "manual-pop-out", sessionId: "s1" }, ctx(sessions, "s1"));
    expect(mounted.window.sessionId).toBeNull(); // never-pop-the-mounted-route

    const other = step(initialPopoverWindow, { type: "manual-pop-out", sessionId: "s2" }, ctx(sessions, "s1"));
    expect(other.window.sessionId).toBe("s2");
    expect(other.focus).toBe("window-composer");
  });

  it("UT-CONSOLE-POPOVER-005 [AU-2/AU-3]: 'Return to case' is a sticky WINDOW close — the session is NOT closed and re-pop-out is suppressed until liveness changes (R4/R5)", () => {
    const sessions = { s1: session({ streaming: true }) };
    const popped = step(initialPopoverWindow, { type: "manual-pop-out", sessionId: "s1" }, ctx(sessions)).window;
    const closed = step(popped, { type: "return-to-case" }, ctx(sessions));
    expect(closed.window.sessionId).toBeNull();
    expect(closed.focus).toBe("panel-composer");
    expect(suppressedForPopOut(closed.window, "s1", sessions.s1)).toBe(true);

    // Suppressed: a later navigate-away does not re-open (Gmail never
    // re-opens a minimized chat).
    const again = step(closed.window, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx(sessions));
    expect(again.window.sessionId).toBeNull();
  });

  it("UT-CONSOLE-POPOVER-006 [R4]: a liveness CHANGE (new decision request) re-arms pop-out and reclaims the window exactly ONCE", () => {
    const sessions = { s1: session({ streaming: true, decisionEpoch: 1 }) };
    const popped = step(initialPopoverWindow, { type: "manual-pop-out", sessionId: "s1" }, ctx(sessions)).window;
    const closed = step(popped, { type: "return-to-case" }, ctx(sessions)).window;

    // Liveness change: a new decision request arrives.
    const changed: SessionLivenessInput = { ...sessions.s1, phase: "decision", decisionEpoch: 2 };
    const reclaimed = step(closed, { type: "liveness", sessionId: "s1", input: changed }, ctx({ s1: changed }));
    expect(reclaimed.window.sessionId).toBe("s1");
    expect(reclaimed.announcement).toBeTruthy();
    expect(reclaimed.focus).toBe("none"); // announce, never steal

    // A SECOND liveness change after re-dismissal starts a NEW cycle and
    // may reclaim again — rule 4's "once" is bounded per dismissal cycle:
    // one reclaim per liveness change, never multiple per change
    // (interpretation flagged to the maintainer with this cell).
    const closed2 = step(reclaimed.window, { type: "return-to-case" }, ctx({ s1: changed })).window;
    const changed2: SessionLivenessInput = { ...changed, decisionEpoch: 3 };
    const reclaimed2 = step(closed2, { type: "liveness", sessionId: "s1", input: changed2 }, ctx({ s1: changed2 }));
    expect(reclaimed2.window.sessionId).toBe("s1");
    // Within ONE cycle a second change cannot double-reclaim: the window is
    // already occupied, so the change is blocked and leaves the record
    // untouched (F1 — no stale epoch advance, no spent bound).
    const changed3: SessionLivenessInput = { ...changed2, decisionEpoch: 4 };
    const occupied = step(reclaimed2.window, { type: "liveness", sessionId: "s1", input: changed3 }, ctx({ s1: changed3 }));
    expect(occupied.window.sessionId).toBe("s1");
    expect(occupied.window.dismissed.s1!.decisionEpoch).toBe(3);
  });

  it("UT-CONSOLE-POPOVER-007 [R4/R11]: a TERMINAL liveness change while dismissed clears suppression but never reclaims the window", () => {
    const sessions = { s1: session({ streaming: true }) };
    const popped = step(initialPopoverWindow, { type: "manual-pop-out", sessionId: "s1" }, ctx(sessions)).window;
    const closed = step(popped, { type: "return-to-case" }, ctx(sessions)).window;

    const terminal: SessionLivenessInput = { phase: "complete", streaming: false, terminalEpoch: 1, decisionEpoch: 0 };
    const result = step(closed, { type: "liveness", sessionId: "s1", input: terminal }, ctx({ s1: terminal }));
    expect(result.window.sessionId).toBeNull(); // terminal never reclaims (R11)
    // F1: a blocked reclaim leaves the record untouched — the dismissal
    // still describes the LIVE state the operator actually dismissed, so a
    // later live change (or navigate-away) is not masked by stale epochs.
    expect(suppressedForPopOut(result.window, "s1", sessions.s1)).toBe(true);
  });

  it("UT-CONSOLE-POPOVER-008 [R7]: a route-vs-popover conflict resolves in favor of the MOUNTED route — window closes with window-close semantics, no session close, no sticky record", () => {
    const sessions = { s1: session({ streaming: true }), s2: session({ phase: "investigating" }) };
    const popped = step(initialPopoverWindow, { type: "manual-pop-out", sessionId: "s1" }, ctx(sessions)).window;
    const displaced = step(popped, { type: "route-mounted", sessionId: "s2" }, ctx(sessions, "s2"));
    expect(displaced.window.sessionId).toBeNull();
    expect(displaced.window.dismissed.s1).toBeUndefined(); // not an operator dismissal
    // The displaced session can still pop on a later navigate-away.
    const later = step(displaced.window, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx({ s1: sessions.s1 }));
    expect(later.window.sessionId).toBe("s1");
  });

  it("UT-CONSOLE-POPOVER-008b [R3/R7]: the route-mounted(null) emitted right after a navigate-away never displaces the auto-pop-out", () => {
    const sessions = { s1: session({ streaming: true }) };
    const popped = step(initialPopoverWindow, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx(sessions));
    expect(popped.window.sessionId).toBe("s1");
    const afterLeave = step(popped.window, { type: "route-mounted", sessionId: null }, ctx(sessions, null));
    expect(afterLeave.window.sessionId).toBe("s1"); // leaving to a non-investigation screen keeps the window
    expect(afterLeave.announcement).toBeNull();
  });

  it("UT-CONSOLE-POPOVER-009 [R7]: mounting the OCCUPYING session's own route re-attaches it (Open panel semantics) and focuses the panel composer (R5/R8)", () => {
    const sessions = { s1: session({ streaming: true }) };
    const popped = step(initialPopoverWindow, { type: "manual-pop-out", sessionId: "s1" }, ctx(sessions)).window;
    const attached = step(popped, { type: "route-mounted", sessionId: "s1" }, ctx(sessions, "s1"));
    expect(attached.window.sessionId).toBeNull();
    expect(attached.focus).toBe("panel-composer");
    // Re-attach is not a dismissal: a later navigate-away pops again.
    const later = step(attached.window, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx(sessions));
    expect(later.window.sessionId).toBe("s1");
  });

  // F1 (review finding): a blocked reclaim (session mounted at its route,
  // or another session occupying the window) must NOT spend the cycle's
  // one-reclaim bound — a later navigate-away still auto-pops.
  it("UT-CONSOLE-POPOVER-030 [R4]: a liveness change while the session is MOUNTED does not spend the reclaim bound", () => {
    const sessions = { s1: session({ streaming: true }) };
    const popped = step(initialPopoverWindow, { type: "manual-pop-out", sessionId: "s1" }, ctx(sessions)).window;
    const closed = step(popped, { type: "return-to-case" }, ctx(sessions)).window;

    const decision: SessionLivenessInput = { ...sessions.s1, phase: "decision", decisionEpoch: 1 };
    const whileMounted = step(closed, { type: "liveness", sessionId: "s1", input: decision }, ctx({ s1: decision }, "s1"));
    expect(whileMounted.window.sessionId).toBeNull(); // never pop the mounted route
    expect(whileMounted.window.dismissed.s1!.reclaimed).toBe(false); // bound NOT spent

    // Operator navigates away: the live session auto-pops (the bound is
    // still available for this cycle).
    const away = step(whileMounted.window, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx({ s1: decision }));
    expect(away.window.sessionId).toBe("s1");
  });

  it("UT-CONSOLE-POPOVER-031 [R4]: a liveness change while ANOTHER session occupies the window does not spend the reclaim bound", () => {
    const sessions = { s1: session({ streaming: true }), s2: session({ streaming: true }) };
    const popped = step(initialPopoverWindow, { type: "manual-pop-out", sessionId: "s1" }, ctx(sessions)).window;
    const closed = step(popped, { type: "return-to-case" }, ctx(sessions)).window;
    const occupied: PopoverWindowState = { ...closed, sessionId: "s2" };

    const decision: SessionLivenessInput = { ...sessions.s1, phase: "decision", decisionEpoch: 1 };
    const blocked = step(occupied, { type: "liveness", sessionId: "s1", input: decision }, ctx({ s1: decision, s2: sessions.s2 }));
    expect(blocked.window.sessionId).toBe("s2"); // occupant preserved
    expect(blocked.window.dismissed.s1!.reclaimed).toBe(false);

    // The window frees: a NEW liveness change may reclaim.
    const freed: PopoverWindowState = { ...blocked.window, sessionId: null };
    const next: SessionLivenessInput = { ...decision, decisionEpoch: 2 };
    const reclaimed = step(freed, { type: "liveness", sessionId: "s1", input: next }, ctx({ s1: next }));
    expect(reclaimed.window.sessionId).toBe("s1");
  });

  // F7: a non-null investigation route with no registered session still
  // wins the surface.
  it("UT-CONSOLE-POPOVER-032 [R7]: mounting an investigation route with no chat session displaces the window", () => {
    const sessions = { s1: session({ streaming: true }) };
    const popped = step(initialPopoverWindow, { type: "manual-pop-out", sessionId: "s1" }, ctx(sessions)).window;
    const displaced = step(popped, { type: "route-conflict" }, ctx(sessions, null));
    expect(displaced.window.sessionId).toBeNull();
    expect(displaced.window.dismissed.s1).toBeUndefined(); // not an operator dismissal
  });

  // F4: the restore landing opens the window WITHOUT focus stealing.
  it("UT-CONSOLE-POPOVER-033 [R8]: restore-landed opens the window with focus none and no announcement of its own", () => {
    const sessions = { s1: session({ phase: "decision" }) };
    const landed = step(initialPopoverWindow, { type: "restore-landed", sessionId: "s1" }, ctx(sessions));
    expect(landed.window.sessionId).toBe("s1");
    expect(landed.focus).toBe("none");
    // The mounted route still wins (a landing never pops the mounted route).
    const mounted = step(initialPopoverWindow, { type: "restore-landed", sessionId: "s1" }, ctx(sessions, "s1"));
    expect(mounted.window.sessionId).toBeNull();
  });

  // F10: exactly one window — a pop-out for a different session never
  // displaces the occupant.
  it("UT-CONSOLE-POPOVER-034 [R2]: a second pop-out for a different session leaves the occupant in place", () => {
    const sessions = { s1: session({ streaming: true }), s2: session({ streaming: true }) };
    const occupied: PopoverWindowState = { ...initialPopoverWindow, sessionId: "s1" };
    const attempt = step(occupied, { type: "manual-pop-out", sessionId: "s2" }, ctx(sessions));
    expect(attempt.window.sessionId).toBe("s1");
    expect(attempt.focus).toBe("none");
    // F4 (round 2): the refusal is ANNOUNCED — never a silent dead end.
    expect(attempt.announcement).toMatch(/showing another investigation/i);
  });

  // F15: closing a BACKGROUNDED session drops its dismissal record (no leak).
  it("UT-CONSOLE-POPOVER-035 [R13]: closing a backgrounded dismissed session drops its record", () => {
    const sessions = { s1: session({ streaming: true }) };
    const popped = step(initialPopoverWindow, { type: "manual-pop-out", sessionId: "s1" }, ctx(sessions)).window;
    const closed = step(popped, { type: "return-to-case" }, ctx(sessions)).window;
    expect(closed.dismissed.s1).toBeDefined();
    const gone = step(closed, { type: "session-closed", sessionId: "s1" }, ctx(sessions));
    expect(gone.window.dismissed.s1).toBeUndefined();
  });

  // CodeRabbit #382 (delta round): navigate-away shares the dismissal
  // cycle's ONE automatic-reopen allowance with the liveness path.
  it("UT-CONSOLE-POPOVER-036 [R4]: navigate-away spends the reclaim allowance once and honors a spent one", () => {
    const sessions = { s1: session({ streaming: true, decisionEpoch: 1 }) };
    const popped = step(initialPopoverWindow, { type: "manual-pop-out", sessionId: "s1" }, ctx(sessions)).window;
    const closed = step(popped, { type: "return-to-case" }, ctx(sessions)).window; // cycle 1 begins

    // A NEW decision (epoch change) — the FIRST automatic reopen may come
    // from navigate-away, and it SPENDS the allowance.
    const changed: SessionLivenessInput = { ...sessions.s1, phase: "decision", decisionEpoch: 2 };
    const away = step(closed, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx({ s1: changed }));
    expect(away.window.sessionId).toBe("s1");
    expect(away.window.dismissed.s1!.reclaimed).toBe(true);

    // Re-attach (window close WITHOUT starting a new cycle), then a second
    // epoch change: the spent allowance blocks the second automatic reopen.
    const attached = step(away.window, { type: "route-mounted", sessionId: "s1" }, ctx({ s1: changed }, "s1"));
    expect(attached.window.sessionId).toBeNull();
    const changed2: SessionLivenessInput = { ...changed, decisionEpoch: 3 };
    const away2 = step(attached.window, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx({ s1: changed2 }));
    expect(away2.window.sessionId).toBeNull();

    // Only "Return to case" resets the allowance: a fresh cycle reopens.
    const popped2 = step(away2.window, { type: "manual-pop-out", sessionId: "s1" }, ctx({ s1: changed2 })).window;
    const closed2 = step(popped2, { type: "return-to-case" }, ctx({ s1: changed2 })).window;
    const changed3: SessionLivenessInput = { ...changed2, decisionEpoch: 4 };
    const away3 = step(closed2, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx({ s1: changed3 }));
    expect(away3.window.sessionId).toBe("s1");
  });

  // No dismissal record = ordinary auto-pop-out, allowance untouched.
  it("UT-CONSOLE-POPOVER-036b [R3]: navigate-away for a never-dismissed session is the ordinary auto-pop-out", () => {
    const sessions = { s1: session({ streaming: true }) };
    const away = step(initialPopoverWindow, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx(sessions));
    expect(away.window.sessionId).toBe("s1");
    expect(away.window.dismissed.s1).toBeUndefined();
  });

  it("UT-CONSOLE-POPOVER-009b [R5]: Open panel with no occupying session is a no-op (no announcement, no focus)", () => {
    const result = step(initialPopoverWindow, { type: "open-panel", sessionId: "s1" }, ctx({ s1: session({ streaming: true }) }));
    expect(result.window).toEqual(initialPopoverWindow);
    expect(result.announcement).toBeNull();
    expect(result.focus).toBe("none");
  });

  it("UT-CONSOLE-POPOVER-010 [R10]: live-count projections — the nav count counts non-terminal sessions; 'N more live' excludes the occupant", () => {
    const sessions = {
      s1: session({ streaming: true }),
      s2: session({ phase: "decision" }),
      s3: session({ phase: "complete", terminalEpoch: 1 }),
    };
    expect(projectLiveCounts(sessions, null)).toEqual({ liveCount: 2, moreLive: 2 });
    expect(projectLiveCounts(sessions, "s1")).toEqual({ liveCount: 2, moreLive: 1 });
  });

  it("UT-CONSOLE-POPOVER-011 [R13]: a closed or signed-out session vacates the window and drops its dismissal record", () => {
    const sessions = { s1: session({ streaming: true }) };
    const popped = step(initialPopoverWindow, { type: "manual-pop-out", sessionId: "s1" }, ctx(sessions)).window;
    const gone = step(popped, { type: "session-closed", sessionId: "s1" }, ctx(sessions));
    expect(gone.window.sessionId).toBeNull();
    expect(gone.window.dismissed.s1).toBeUndefined();
    // A close for a DIFFERENT session leaves the window untouched.
    expect(step(gone.window, { type: "session-closed", sessionId: "s9" }, ctx(sessions)).window).toEqual(gone.window);
  });

  it("UT-CONSOLE-POPOVER-012 [R2/R8]: collapse-to-titlebar state round-trips through return-to-case (reset on close)", () => {
    const sessions = { s1: session({ streaming: true }) };
    const collapsed: PopoverWindowState = { sessionId: "s1", collapsed: true, dismissed: {} };
    const closed = step(collapsed, { type: "return-to-case" }, ctx(sessions));
    expect(closed.window.sessionId).toBeNull();
    expect(closed.window.collapsed).toBe(false);
  });

  it("UT-CONSOLE-POPOVER-013 [ASVS V5.1]: phase helpers are case-insensitive and the restore-landing gate opens ONLY for restored pending-decision sessions", () => {
    expect(isTerminalPhase("Completed")).toBe(true);
    expect(isTerminalPhase("TIMED_OUT")).toBe(true);
    expect(isTerminalPhase("investigating")).toBe(false);
    expect(isTerminalPhase(undefined)).toBe(false);
    expect(isDecisionPhase("Decision")).toBe(true);
    expect(liveForPopOut(session({ phase: "complete" }))).toBe(false);
    // Maintainer decision (2026-12-18, point 2): restored content is cached
    // (D10) — never live-streaming — so only a restored decision phase opens
    // the window on reload.
    expect(restoredSessionOpensWindow(session({ phase: "decision" }))).toBe(true);
    expect(restoredSessionOpensWindow(session({ streaming: true }))).toBe(false);
    expect(restoredSessionOpensWindow(session({ phase: "investigating" }))).toBe(false);
  });

  it("UT-CONSOLE-POPOVER-014 [R3]: when another session already occupies the window, a navigate-away does not displace it (single window, R2)", () => {
    const sessions = { s1: session({ streaming: true }), s2: session({ streaming: true }) };
    const occupied: PopoverWindowState = { sessionId: "s2", collapsed: false, dismissed: {} };
    const result = step(occupied, { type: "navigate-away", fromSessionId: "s1", toRouteSessionId: null }, ctx(sessions));
    expect(result.window.sessionId).toBe("s2");
    expect(result.announcement).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // #373 cutover window policy (plan v6, adversarial-review rounds 1-5):
  // operator-opened sessions claim the window (R1 list/workspace entry), the
  // case-less reclaim recovers displaced/un-presented fresh sessions, and
  // every claim gates on the RAW mounted route id (restore-landing
  // discipline: the resolved pane id lags the owner's rrId report).
  // ---------------------------------------------------------------------------

  it("UT-CONSOLE-POPOVER-040 [R1/R8]: an operator-opened session claims the empty window on a non-investigation screen and focuses the window composer (no announcement — the operator acted)", () => {
    const sessions = { s1: session() };
    const result = step(initialPopoverWindow, { type: "session-opened", sessionId: "s1" }, ctx(sessions, null, null));
    expect(result.window.sessionId).toBe("s1");
    expect(result.window.collapsed).toBe(false);
    expect(result.announcement).toBeNull();
    expect(result.focus).toBe("window-composer");
  });

  it("UT-CONSOLE-POPOVER-041 [R7]: session-opened NEVER claims over a mounted route — the RAW route id gates the claim, including the route-mount vs rrId-report lag (resolved id null, raw id non-null)", () => {
    const sessions = { s1: session() };
    // The lag: an investigation route is mounted (raw id non-null) but no
    // session's handle has reported that rrId yet (resolved id null). A
    // reclaim or claim here would open the window OVER the mounted route.
    const result = step(initialPopoverWindow, { type: "session-opened", sessionId: "s1" }, ctx(sessions, null, "rr-1"));
    expect(result.window.sessionId).toBeNull();
    expect(result.focus).toBe("none");
  });

  it("UT-CONSOLE-POPOVER-042 [R7-parity/R2]: session-opened DISPLACES an occupied window with window-close semantics — exactly one occupant (the new session), NO dismissal record for the displaced session (it becomes a reclaim candidate)", () => {
    const sessions = { s1: session(), s2: session() };
    const occupied: PopoverWindowState = { sessionId: "s1", collapsed: true, dismissed: {} };
    const result = step(occupied, { type: "session-opened", sessionId: "s2" }, ctx(sessions, null, null));
    expect(result.window.sessionId).toBe("s2");
    expect(result.window.collapsed).toBe(false);
    expect(result.window.dismissed.s1).toBeUndefined();
    expect(result.focus).toBe("window-composer");
  });

  it("UT-CONSOLE-POPOVER-042b [R2]: session-opened for the session already occupying the window is a no-op", () => {
    const sessions = { s1: session() };
    const occupied: PopoverWindowState = { sessionId: "s1", collapsed: true, dismissed: {} };
    const result = step(occupied, { type: "session-opened", sessionId: "s1" }, ctx(sessions, null, null));
    expect(result.window).toBe(occupied);
  });

  it("UT-CONSOLE-POPOVER-043 [R10/AU-2]: closing the window's occupant hands the window to the OLDEST never-dismissed case-less session — announced politely, never focus-stealing; the just-closed session is NEVER the reclaim candidate (ghost exclusion)", () => {
    const sessions = { s1: session(), s2: session(), s3: session() };
    const occupied: PopoverWindowState = { sessionId: "s1", collapsed: false, dismissed: {} };
    // s3 is older-listed-but-dismissed; s2 is the oldest never-dismissed candidate.
    const dismissedOccupied: PopoverWindowState = { sessionId: "s1", collapsed: false, dismissed: { s3: { terminalEpoch: 0, decisionEpoch: 0, reclaimed: false } } };
    const result = step(occupied, { type: "session-closed", sessionId: "s1" }, ctx(sessions, null, null, ["s3", "s2"]));
    expect(result.window.sessionId).toBe("s3");
    expect(result.announcement).toBeTruthy();
    expect(result.focus).toBe("none");
    const dismissedResult = step(dismissedOccupied, { type: "session-closed", sessionId: "s1" }, ctx(sessions, null, null, ["s3", "s2"]));
    expect(dismissedResult.window.sessionId).toBe("s2");
  });

  it("UT-CONSOLE-POPOVER-044 [R10]: reclaim skips candidates absent from the session projections (stale/dead ids from the same-tick close ordering) and never selects the dying session itself", () => {
    const sessions = { s1: session(), s2: session() };
    const occupied: PopoverWindowState = { sessionId: "s1", collapsed: false, dismissed: {} };
    // caseLessSessionIds is a same-tick stale projection: s2 has not landed
    // in sessions yet — reclaim must skip it rather than seat a ghost.
    const result = step(occupied, { type: "session-closed", sessionId: "s1" }, ctx(sessions, null, null, ["s1", "s2"]));
    expect(result.window.sessionId).toBe("s2");
    const stale = step(occupied, { type: "session-closed", sessionId: "s1" }, ctx({ s1: session() }, null, null, ["s1", "s2"]));
    expect(stale.window.sessionId).toBeNull();
  });

  it("UT-CONSOLE-POPOVER-045 [R5/R4]: return-to-case, open-panel and route-conflict free the window WITHOUT reclaim — an operator window-close and a route win are deliberate non-triggers", () => {
    const sessions = { s1: session({ streaming: true }), s2: session() };
    const occupied: PopoverWindowState = { sessionId: "s1", collapsed: false, dismissed: {} };
    const closed = step(occupied, { type: "return-to-case" }, ctx(sessions, null, null, ["s2"]));
    expect(closed.window.sessionId).toBeNull();
    const opened = step(occupied, { type: "open-panel", sessionId: "s1" }, ctx(sessions, null, null, ["s2"]));
    expect(opened.window.sessionId).toBeNull();
    const conflicted = step(occupied, { type: "route-conflict" }, ctx(sessions, null, null, ["s2"]));
    expect(conflicted.window.sessionId).toBeNull();
  });

  it("UT-CONSOLE-POPOVER-046 [R7]: reclaim NEVER fires over a mounted route — gated on the RAW route id even when the resolved id lags", () => {
    const sessions = { s1: session(), s2: session() };
    const occupied: PopoverWindowState = { sessionId: "s1", collapsed: false, dismissed: {} };
    const result = step(occupied, { type: "session-closed", sessionId: "s1" }, ctx(sessions, null, "rr-1", ["s2"]));
    expect(result.window.sessionId).toBeNull();
  });
});
