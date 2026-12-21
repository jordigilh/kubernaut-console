/**
 * #358 Rev 1 — the pure chat-surface state machine (ADR-014 Rev 1 amendment,
 * maintainer-approved 2026-12-17; re-scope approved on #370 2026-12-18).
 *
 * The console's chat surface is the investigation panel (attached) plus ONE
 * floating chat popover (detached). Exactly one presenter and one
 * role="log" region exist at any moment (amendment rule 7): the mounted
 * route owns the log, and the window carries dialog semantics with the
 * transcript body as its polite log region.
 *
 * This module is the PURE transition core — no React, no DOM. The host
 * (`InvestigationChatHost`) feeds it session projections (from the #375
 * registry + owner handles) and consumes the resulting window state,
 * announcements and named focus targets. Pyramid invariant: UT here, IT on
 * the host/popover wiring.
 *
 * Rules implemented here (ADR-014 Rev 1 amendment numbering):
 * - R3  auto-pop-out on navigate-away for live sessions (streaming OR
 *       non-terminal with a pending decision); terminal sessions stay at
 *       their routes; announced, never focus-stealing.
 * - R4  sticky dismissal: "Return to case" suppresses auto-pop-out until
 *       the session's liveness CHANGES (a new terminal segment or a new
 *       decision request); after that it may reclaim the window once.
 * - R7  never-pop-the-mounted-route; route-vs-popover conflict resolves in
 *       favor of the mounted route (window closes with window-close
 *       semantics — no session close).
 * - R10 live-count projections (a projection, not a second window).
 */

/** Terminal phase pills (lowercased compare; PHASE_MAP-derived values). */
export const TERMINAL_PHASES = new Set(["complete", "completed", "failed", "timed_out", "cancelled", "canceled"]);

/** Non-terminal projection of one session, fed by the host per handle. */
export interface SessionLivenessInput {
  /** Current phase pill (already observed); absent = no phase yet. */
  phase?: string;
  /** The owner is streaming right now (a LIVE observation, not cached). */
  streaming: boolean;
  /** Incremented once per NEW terminal segment (host tracks transitions). */
  terminalEpoch: number;
  /** Incremented once per NEW approval/decision request. */
  decisionEpoch: number;
}

/** A session's liveness class per amendment rule 3. */
export type SessionLiveness = "terminal" | "live-streaming" | "live-pending-decision" | "background";

export function isTerminalPhase(phase: string | undefined): boolean {
  return phase !== undefined && TERMINAL_PHASES.has(phase.toLowerCase());
}

export function isDecisionPhase(phase: string | undefined): boolean {
  return phase !== undefined && phase.toLowerCase() === "decision";
}

/** The rule-3 liveness test: streaming OR non-terminal with a pending decision. */
export function liveForPopOut(input: SessionLivenessInput): boolean {
  if (isTerminalPhase(input.phase)) return false;
  return input.streaming || isDecisionPhase(input.phase);
}

/** Rule-10 live count: a session is "live" while non-terminal (still running). */
export function isLiveSession(input: SessionLivenessInput): boolean {
  return !isTerminalPhase(input.phase);
}

/** Sticky-dismissal bookkeeping per session (amendment rule 4). */
interface DismissalRecord {
  /** Epochs at dismissal time; a change in either re-arms pop-out. */
  terminalEpoch: number;
  decisionEpoch: number;
  /** Rule 4: the window may be reclaimed ONCE after a liveness change. */
  reclaimed: boolean;
}

/** The single popover window's state. */
export interface PopoverWindowState {
  /** The session occupying the window; null = closed. */
  sessionId: string | null;
  /** Rule 2: collapse-to-titlebar. */
  collapsed: boolean;
  /** Sticky-dismissal records, keyed by session id. */
  dismissed: Record<string, DismissalRecord>;
}

export const initialPopoverWindow: PopoverWindowState = {
  sessionId: null,
  collapsed: false,
  dismissed: {},
};

/** Events the host dispatches into the machine. */
export type SurfaceEvent =
  /** The mounted investigation route changed away from `fromSessionId`. */
  | { type: "navigate-away"; fromSessionId: string | null; toRouteSessionId: string | null }
  /** The operator explicitly pops the session out (manual detach). */
  | { type: "manual-pop-out"; sessionId: string }
  /** Rule 5: the word-labelled window close — sticky dismissal. */
  | { type: "return-to-case" }
  /** Rule 5: "Open panel →" — navigate to the session's route, attached. */
  | { type: "open-panel"; sessionId: string }
  /** A route mounted (an investigation route, or null for other screens). */
  | { type: "route-mounted"; sessionId: string | null }
  /** A session's observed liveness advanced (epochs may have moved). */
  | { type: "liveness"; sessionId: string; input: SessionLivenessInput }
  /** A reload-restored pending-decision session claims the window (no focus steal). */
  | { type: "restore-landed"; sessionId: string }
  /** An investigation route mounted with no registered chat session (R7). */
  | { type: "route-conflict" }
  /** A session was closed (discard + abandonment) or signed out. */
  | { type: "session-closed"; sessionId: string }
  /** #373 cutover (plan v6): an operator-opened session claims the window. */
  | { type: "session-opened"; sessionId: string };

/** Context the machine needs to decide transitions. */
export interface SurfaceContext {
  /** The session whose investigation route is currently mounted (R7). */
  mountedRouteSessionId: string | null;
  /**
   * #373 cutover: the RAW mounted-route id (the workspace rrId), BEFORE the
   * owner's async rrId report resolves it to a pane id. Every window CLAIM
   * gates on this id (restore-landing discipline): the resolved pane id is
   * null during the route-mount vs rrId-report lag, and gating on it would
   * let a claim open the window over a mounted route.
   */
  rawMountedRouteSessionId: string | null;
  /**
   * #373 cutover (P2 reclaim): sessions whose handle has reported no rrId,
   * oldest-first. A case-less session has no route to return to, so when the
   * window frees (occupant closed) the oldest never-dismissed candidate
   * reclaims it — announced politely, never focus-stealing.
   */
  caseLessSessionIds: readonly string[];
  /** Per-session liveness projections. */
  sessions: Record<string, SessionLivenessInput>;
}

/** What the host should do after a transition (rule 8 named focus targets). */
export type SurfaceFocusTarget = "none" | "window-composer" | "panel-composer";

export interface SurfaceTransition {
  window: PopoverWindowState;
  /** Polite live-region announcement text (R3: announce, never steal focus). */
  announcement: string | null;
  /** Rule-8 focus target for this transition. */
  focus: SurfaceFocusTarget;
}

const NO_CHANGE: SurfaceTransition = { window: null as unknown as PopoverWindowState, announcement: null, focus: "none" };

/** Sticky dismissal: suppressed until a liveness change (R4). */
export function suppressedForPopOut(window: PopoverWindowState, sessionId: string, input: SessionLivenessInput): boolean {
  const record = window.dismissed[sessionId];
  if (!record) return false;
  return record.terminalEpoch === input.terminalEpoch && record.decisionEpoch === input.decisionEpoch;
}

/** Rule-10 projections: the live count and the "N more live" titlebar suffix. */
export function projectLiveCounts(
  sessions: Record<string, SessionLivenessInput>,
  occupyingSessionId: string | null,
): { liveCount: number; moreLive: number } {
  let liveCount = 0;
  let moreLive = 0;
  for (const [sessionId, input] of Object.entries(sessions)) {
    if (!isLiveSession(input)) continue;
    liveCount += 1;
    if (occupyingSessionId === null || sessionId !== occupyingSessionId) moreLive += 1;
  }
  return { liveCount, moreLive };
}

/**
 * The pure transition core. Every branch maps to an amendment rule; the
 * comment above each branch cites it. Always returns a NEW window state
 * object (the host feeds it to useReducer-style state).
 */
export function surfaceTransition(
  window: PopoverWindowState,
  event: SurfaceEvent,
  ctx: SurfaceContext,
): SurfaceTransition {
  const sessions = ctx.sessions;
  const inputOf = (sessionId: string): SessionLivenessInput =>
    sessions[sessionId] ?? { phase: undefined, streaming: false, terminalEpoch: 0, decisionEpoch: 0 };

  switch (event.type) {
    // R3: navigating away from a live session detaches it into the window,
    // announced through a polite live region. Terminal or suppressed
    // sessions stay at their routes (backgrounded, still reachable).
    case "navigate-away": {
      const from = event.fromSessionId;
      if (from === null || from === event.toRouteSessionId) return { ...NO_CHANGE, window };
      // R7: the session whose route is CURRENTLY mounted is never popped —
      // navigate-away means that route unmounted, so `from` is fair game.
      if (window.sessionId !== null && window.sessionId !== from) {
        // Another session already occupies the window; the from-session
        // stays backgrounded (single window, R2).
        return { ...NO_CHANGE, window };
      }
      const input = inputOf(from);
      if (!liveForPopOut(input) || suppressedForPopOut(window, from, input)) {
        return { ...NO_CHANGE, window };
      }
      // CodeRabbit #382 (delta round): navigate-away is an AUTOMATIC reopen
      // and shares the liveness path's per-dismissal-cycle allowance — a
      // cycle whose reclaim was already spent (reclaimed: true) does not
      // reopen here; a first automatic reopen spends the allowance. Only
      // "Return to case" starts a fresh cycle.
      const record = window.dismissed[from];
      if (record?.reclaimed) {
        return { ...NO_CHANGE, window };
      }
      const dismissed = record
        ? { ...window.dismissed, [from]: { ...record, terminalEpoch: input.terminalEpoch, decisionEpoch: input.decisionEpoch, reclaimed: true } }
        : window.dismissed;
      return {
        window: { sessionId: from, collapsed: false, dismissed },
        announcement: "A live investigation moved to the chat window.",
        // R3/R8: auto-pop-out announces, never steals focus.
        focus: "none",
      };
    }

    // R2/manual detach: the operator explicitly pops the session out.
    case "manual-pop-out": {
      if (ctx.mountedRouteSessionId === event.sessionId) {
        // R7: never pop the mounted route.
        return { ...NO_CHANGE, window };
      }
      // R2: exactly ONE window. A pop-out for a different session never
      // displaces the occupant (the occupant returns to its route only by
      // the operator's own action) — and the refusal is ANNOUNCED, never a
      // silent dead end (the ADR §6 honesty discipline).
      if (window.sessionId !== null && window.sessionId !== event.sessionId) {
        return { ...NO_CHANGE, window, announcement: "The chat window is showing another investigation." };
      }
      return {
        window: { ...window, sessionId: event.sessionId, collapsed: false },
        announcement: null,
        // R8: manual pop-out focuses the window composer.
        focus: "window-composer",
      };
    }

    // Restore landing (maintainer decision, 2026-12-18, point 2): the
    // reload-restored owner seeds in the background; a restored
    // pending-decision session claims the window. R3/R8: announced, NEVER
    // focus-stealing — the landing is not a user action.
    case "restore-landed": {
      if (window.sessionId !== null || ctx.mountedRouteSessionId === event.sessionId) {
        return { ...NO_CHANGE, window };
      }
      return {
        window: { sessionId: event.sessionId, collapsed: false, dismissed: window.dismissed },
        announcement: null, // the host supplies the restore-specific wording
        focus: "none",
      };
    }

    // R4/R5: "Return to case" closes the WINDOW (sticky) — the session
    // returns to its route, still live. Not a session close.
    case "return-to-case": {
      if (window.sessionId === null) return { ...NO_CHANGE, window };
      const sessionId = window.sessionId;
      const input = inputOf(sessionId);
      return {
        window: {
          sessionId: null,
          collapsed: false,
          dismissed: { ...window.dismissed, [sessionId]: { terminalEpoch: input.terminalEpoch, decisionEpoch: input.decisionEpoch, reclaimed: false } },
        },
        announcement: "The chat window closed. The investigation continues at its route.",
        // R8: window close → the panel composer when an investigation route
        // is mounted; the host resolves the "else" branches (trigger control
        // or primary landmark) at the call site.
        focus: "panel-composer",
      };
    }

    // R5: "Open panel →" navigates to the investigation screen with the
    // chat re-attached — the window closes, the session is NOT closed.
    case "open-panel": {
      if (window.sessionId === null) return { ...NO_CHANGE, window };
      return {
        window: { ...window, sessionId: null, collapsed: false },
        announcement: null,
        focus: "panel-composer",
      };
    }

    // R7: the mounted route wins. Opening another investigation's route
    // while a session occupies the window closes the window with
    // window-close semantics (the occupying session returns to its own
    // route, still live). Mounting the OCCUPYING session's own route
    // re-attaches it (same as "Open panel →").
    case "route-mounted": {
      const id = event.sessionId;
      // Leaving to a non-investigation screen (id null) never displaces: the
      // auto-pop-out raised by the preceding navigate-away must survive —
      // this event is emitted right after it by the same route-change.
      if (id === null) return { ...NO_CHANGE, window };
      if (window.sessionId === null || id === window.sessionId) {
        // Re-attach: the window closes and the session presents at its
        // route. No dismissal record — this is not "Return to case".
        if (id !== null && window.sessionId === id) {
          return { window: { ...window, sessionId: null, collapsed: false }, announcement: null, focus: "panel-composer" };
        }
        return { ...NO_CHANGE, window };
      }
      // Displacement: the newly mounted route becomes the single chat
      // surface; the occupying session stays live at its own route. No
      // sticky record (the operator did not dismiss it).
      return { window: { ...window, sessionId: null, collapsed: false }, announcement: null, focus: "panel-composer" };
    }

    // R4: a liveness CHANGE (new terminal segment or new decision request)
    // clears the sticky dismissal and may reclaim the window — once.
    case "liveness": {
      const { sessionId } = event;
      const input = inputOf(sessionId);
      const record = window.dismissed[sessionId];
      if (!record) return { ...NO_CHANGE, window };
      const changed = input.terminalEpoch !== record.terminalEpoch || input.decisionEpoch !== record.decisionEpoch;
      if (!changed) return { ...NO_CHANGE, window };
      // R11: terminal while (previously) detached — the pill flips, nothing
      // is discarded; a terminal session never (re)claims the window.
      // F1 (adversarial review): a BLOCKED reclaim (already reclaimed this
      // cycle, terminal, an occupant exists, or the session is mounted at
      // its route) leaves the record COMPLETELY unchanged. Refreshing the
      // epochs there would keep the stale suppression alive (the record
      // would claim the operator dismissed the NEW liveness state) and burn
      // the cycle's one-reclaim bound. The record only advances when the
      // window actually opens for this change.
      if (record.reclaimed || !liveForPopOut(input) || window.sessionId !== null || ctx.mountedRouteSessionId === sessionId) {
        return { ...NO_CHANGE, window };
      }
      // Rule 4's "once" is per dismissal cycle: each "Return to case"
      // re-arms the bound (a FRESH record), and a single liveness change
      // can reclaim at most once — a dismissed-again session waits for the
      // NEXT change.
      const next: DismissalRecord = { ...record, terminalEpoch: input.terminalEpoch, decisionEpoch: input.decisionEpoch, reclaimed: true };
      return {
        window: { sessionId, collapsed: false, dismissed: { ...window.dismissed, [sessionId]: next } },
        announcement: "An investigation needs attention in the chat window.",
        focus: "none",
      };
    }

    // R7 (F7): an investigation route mounted with NO registered chat
    // session still wins the surface — the window closes with window-close
    // semantics (the occupying session stays live at its own route).
    case "route-conflict": {
      if (window.sessionId === null) return { ...NO_CHANGE, window };
      return { window: { ...window, sessionId: null, collapsed: false }, announcement: null, focus: "panel-composer" };
    }

    // R13/window hygiene: a closed or signed-out session vacates the window
    // and ALWAYS drops its dismissal record (a backgrounded, dismissed
    // session would otherwise leak its record for the page lifetime).
    case "session-closed": {
      const dismissed = { ...window.dismissed };
      delete dismissed[event.sessionId];
      if (window.sessionId !== event.sessionId) return { ...NO_CHANGE, window: { ...window, dismissed } };
      // P2 (#373 cutover, plan v6): the window freed because its occupant
      // was CLOSED (an operator discard from the panel, a sign-out, or a
      // superseded workspace open) — not because the operator closed the
      // window (return-to-case never reclaims; an operator window-close
      // dismisses the WINDOW, not just the occupant). The oldest
      // never-dismissed case-less session reclaims it: a fresh session has
      // no route to return to, so without this path it would be stranded
      // invisible while rule 10 still counts it live. Announced politely,
      // never focus-stealing (R3 parity). The dying session itself is
      // NEVER the candidate (its record was just deleted above — only the
      // explicit exclusion keeps it out of a stale same-tick projection),
      // and candidates absent from the session projections are skipped
      // (same-tick staleness — never seat a ghost occupant). Gated on the
      // RAW route id: the window never claims over a mounted route (R7),
      // including the rrId-report lag.
      const candidate = ctx.caseLessSessionIds.find((id) =>
        id !== event.sessionId && dismissed[id] === undefined && ctx.sessions[id] !== undefined);
      if (candidate !== undefined && ctx.rawMountedRouteSessionId === null) {
        return {
          window: { sessionId: candidate, collapsed: false, dismissed },
          announcement: "A conversation moved to the chat window.",
          focus: "none",
        };
      }
      return { window: { sessionId: null, collapsed: false, dismissed }, announcement: null, focus: "none" };
    }

    // R1 (#373 cutover, plan v6): an operator-opened session (Investigations
    // list affordance) claims the window — the entry point Rev 1 replaces
    // with the dropped FAB. The claim gates on the RAW mounted-route id: a
    // workspace-opened session attaches at the panel seat through the
    // host's pendingRouteAttach and must never open a window over the
    // mounted route (R7), including the route-mount vs rrId-report lag.
    case "session-opened": {
      if (ctx.rawMountedRouteSessionId !== null) return { ...NO_CHANGE, window };
      if (window.sessionId === event.sessionId) return { ...NO_CHANGE, window };
      // R7-parity displacement: an occupied window is freed with
      // window-close semantics (ADR-014 Rev 1 rule 7's route-conflict
      // wording applied to the operator's own open action — the displaced
      // session returns to its route, still live). No dismissal record:
      // displacement is not operator dismissal, so a displaced case-less
      // session remains a reclaim candidate. Exactly one occupant results
      // (the new session) — reclaim never runs inside this branch.
      return {
        window: { sessionId: event.sessionId, collapsed: false, dismissed: window.dismissed },
        announcement: null,
        // R8: an operator open focuses the window composer (manual pop-out parity).
        focus: "window-composer",
      };
    }
  }
}

/**
 * Restore-landing projection (maintainer decision 2026-12-18, point 2):
 * reload-restore always seeds the owner mounted in the background; the
 * window opens ONLY when the restored session passes rule 3's liveness
 * test. Restored content is CACHED (D10) — it can never project
 * live-streaming — so the only restored shape that opens the window is a
 * restored PENDING-DECISION phase (the "Needs decision" banner path, R6).
 */
export function restoredSessionOpensWindow(input: SessionLivenessInput): boolean {
  return !input.streaming && isDecisionPhase(input.phase);
}
