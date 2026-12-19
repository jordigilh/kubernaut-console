import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PaneSnippet } from "../lib/investigation-pane-registry";
import type { PopoverWindowState } from "../lib/chat-surface-state";

/**
 * #358 Rev 1 — the single floating chat popover (ADR-014 Rev 1 amendment
 * rules 2, 5–7, 9, 11–14; fresh start per #370, 2026-12-18).
 *
 * ONE window per page (rule 2): draggable by pointer AND keyboard (WCAG
 * 2.1.1), collapsible to its titlebar, degrading to a full-width bottom
 * sheet on mobile (swipe-down or Escape closes; free drag is
 * desktop-only). The window carries dialog semantics; its body hosts the
 * presenter's transcript (the single polite role="log" region moves with
 * the presenter — rule 7 — so this body adds NO second log region).
 *
 * Decisions NEVER render in the window (rule 6): a pending decision shows
 * the dominant "Needs decision" banner + phase pill + "Open panel →" and
 * nothing else decision-shaped. The in-transcript decision controls are
 * suppressed by the same rule: the host marks the mount through
 * chat-surface-mode and AgentBubble hides its decision surfaces in popover
 * mode (pinned by IT-CONSOLE-POPOVER-043).
 *
 * "Return to case" (rule 5) is the word-labelled WINDOW close — sticky
 * dismissal handled by the host's state machine; ✕ stays reserved for the
 * panel's real discard, so one glyph means one thing.
 */

export interface ChatPopoverProps {
  /** The host's window state (occupant + collapse flag). */
  windowState: PopoverWindowState;
  /** The occupying session's projection (title, rrId, phase, streaming, provenance). */
  session: PaneSnippet;
  /** Rule 10: other live sessions exist ("N more live"). */
  moreLive: number;
  /** Rule 6: a pending decision while detached → the banner. */
  pendingDecision: boolean;
  /** Whether the presenter seam is wired (#377); false renders the unwired notice. */
  presenterWired: boolean;
  /** The transcript body mount (the host portals the presenter into it). */
  bodyRef: (node: HTMLDivElement | null) => void;
  onReturnToCase: () => void;
  onOpenPanel: () => void;
  onToggleCollapse: () => void;
}

const TITLE_ID = "kn-chat-popover-title";
const MOVE_STEP_PX = 10;
const MOBILE_MAX_WIDTH = 699;

export function ChatPopover({
  windowState,
  session,
  moreLive,
  pendingDecision,
  presenterWired,
  bodyRef,
  onReturnToCase,
  onOpenPanel,
  onToggleCollapse,
}: ChatPopoverProps) {
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const dragStartRef = useRef<{ pointerX: number; pointerY: number; originX: number; originY: number } | null>(null);
  const [isMobile, setIsMobile] = useState(() => typeof window !== "undefined" && window.innerWidth <= MOBILE_MAX_WIDTH);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const clamp = useCallback((x: number, y: number) => {
    // Rule 12: the window is re-clamped on viewport resize so it can never
    // end up unreachable off-screen.
    const root = rootRef.current;
    // jsdom (and a collapsed window) reports 0 — fall back to the design
    // size so the clamp always has real bounds.
    const width = root?.offsetWidth || 380;
    const height = root?.offsetHeight || 240;
    const maxX = Math.max(0, window.innerWidth - width);
    const maxY = Math.max(0, window.innerHeight - height);
    return { x: Math.min(Math.max(0, x), maxX), y: Math.min(Math.max(0, y), maxY) };
  }, []);

  // Default placement: bottom-right. F13: resolved in a LAYOUT effect so
  // the first paint is already placed; while unresolved the stylesheet keeps
  // the window invisible (never a corner flash).
  useLayoutEffect(() => {
    if (position === null && rootRef.current) {
      const root = rootRef.current;
      const width = root.offsetWidth || 380;
      const height = root.offsetHeight || 240;
      setPosition(clamp(window.innerWidth - width - 24, window.innerHeight - height - 24));
    }
  }, [position, clamp]);

  useEffect(() => {
    const onResize = () => {
      setIsMobile(window.innerWidth <= MOBILE_MAX_WIDTH);
      setPosition((prev) => (prev === null ? prev : clamp(prev.x, prev.y)));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [clamp]);

  // CodeRabbit #382 (delta round): re-clamp when the CONTENT changes the
  // rendered size — not only on viewport resize. clamp() preserves the
  // current position whenever the box still fits; the mobile sheet stays
  // bottom-anchored (isMobile path never carries a position).
  //
  // Two complementary mechanisms:
  //  - ResizeObserver (fresh-eyes): the REAL content-growth path — a
  //    streaming transcript growing inside the max-height-capped body
  //    changes the rendered height without any prop changing. Real
  //    browsers only; jsdom has no ResizeObserver.
  //  - The prop-keyed layout effect below: the deterministic fallback that
  //    also covers jsdom/tests (banner insert, expand, phase/excerpt).
  useLayoutEffect(() => {
    if (isMobile) return;
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      setPosition((prev) => (prev === null ? prev : clamp(prev.x, prev.y)));
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [isMobile, clamp]);
  useLayoutEffect(() => {
    setPosition((prev) => (prev === null || isMobile ? prev : clamp(prev.x, prev.y)));
    // Content-affecting inputs: the banner (pendingDecision + phase), the
    // streaming dot/excerpt growth, collapse, and the more-live suffix.
  }, [pendingDecision, session.phase, session.streaming, session.excerpt, moreLive, windowState.collapsed, isMobile, clamp]);

  const close = useCallback(() => {
    dragStartRef.current = null;
    onReturnToCase();
  }, [onReturnToCase]);

  // Escape closes the window (desktop AND the mobile sheet — rule 2).
  // F6: scoped — a modal/dialog stacked above the window (rule 12) owns its
  // own Escape; an already-handled key is never re-interpreted here.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      const owningDialog = target?.closest('[role="dialog"], [role="alertdialog"]');
      if (owningDialog && owningDialog !== rootRef.current) return;
      close();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [close]);

  const onTitlebarPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (isMobile || position === null) return; // free drag is desktop-only (rule 2)
    dragStartRef.current = { pointerX: event.clientX, pointerY: event.clientY, originX: position.x, originY: position.y };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onTitlebarPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    setPosition(clamp(start.originX + (event.clientX - start.pointerX), start.originY + (event.clientY - start.pointerY)));
  };
  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    dragStartRef.current = null;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* already released */ }
  };

  // Mobile sheet: swipe-down past the threshold closes (rule 2).
  const sheetStartYRef = useRef<number | null>(null);
  const onSheetPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!isMobile) return;
    sheetStartYRef.current = event.clientY;
  };
  const onSheetPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (sheetStartYRef.current === null) return;
    if (event.clientY - sheetStartYRef.current > 80) {
      sheetStartYRef.current = null;
      close();
    }
  };
  const onSheetPointerUp = () => { sheetStartYRef.current = null; };

  const onTitlebarKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (position === null) return;
    const moves: Record<string, [number, number]> = {
      ArrowUp: [0, -MOVE_STEP_PX],
      ArrowDown: [0, MOVE_STEP_PX],
      ArrowLeft: [-MOVE_STEP_PX, 0],
      ArrowRight: [MOVE_STEP_PX, 0],
    };
    const delta = moves[event.key];
    if (!delta) return;
    event.preventDefault(); // WCAG 2.1.1: keyboard-operable window move
    setPosition(clamp(position.x + delta[0], position.y + delta[1]));
  };

  const collapsed = windowState.collapsed;
  // F2 / rule 9: the RR id has its own titlebar slot — the title element
  // always carries the session's investigation label (and truncates first).
  const titleText = session.title;

  return (
    <div
      ref={rootRef}
      className="kn-chat-popover"
      data-mobile={isMobile ? "true" : undefined}
      data-positioned={position !== null || isMobile ? "true" : "false"}
      data-collapsed={collapsed ? "true" : undefined}
      data-phase={session.phase ? session.phase.toLowerCase() : undefined}
      role="dialog"
      aria-labelledby={TITLE_ID}
      style={position === null || isMobile ? undefined : { left: `${position.x}px`, top: `${position.y}px` }}
    >
      {isMobile && <div className="kn-chat-popover-sheet-handle" onPointerDown={onSheetPointerDown} onPointerMove={onSheetPointerMove} onPointerUp={onSheetPointerUp} aria-hidden="true" />}
      <div
        className="kn-chat-popover-titlebar"
        tabIndex={0}
        aria-label="Chat window titlebar. Drag or use arrow keys to move."
        onPointerDown={onTitlebarPointerDown}
        onPointerMove={onTitlebarPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={onTitlebarKeyDown}
      >
        {/* Rule 9: [phase pill] [RR id] [streaming dot] [title] [N more
         * live] — the RR id never truncates before the title does. */}
        {session.phase && <span className="kn-chat-phase-pill" data-phase={session.phase.toLowerCase()}>{session.phase}</span>}
        <span className="kn-chat-popover-rr" data-testid="popover-rr">{session.rrId ?? ""}</span>
        {session.streaming && <span className="kn-chat-streaming-dot" aria-label="Streaming" data-streaming="true" />}
        <h2 id={TITLE_ID} className="kn-chat-popover-title">{titleText}</h2>
        {moreLive > 0 && <span className="kn-chat-more-live">{moreLive} more live</span>}
        <button type="button" className="kn-chat-popover-btn" onClick={onToggleCollapse} aria-expanded={!collapsed}>
          {collapsed ? "Expand" : "Collapse"}
        </button>
      </div>
      {/* Rule 6: decisions stay on the panel — the window shows the banner
       * and the escape hatch, never decision controls. #373 cutover
       * (T7/plan v6): the escape hatch renders only when the session HAS a
       * case route to open — a case-less session has no route, and
       * navigating to its pane id would hard-404. */}
      {pendingDecision && (
        <div className="kn-chat-needs-decision" role="status">
          <strong>Needs decision</strong>
          <span>Decisions are reviewed on the investigation panel.</span>
          {session.rrId !== undefined && (
            <button type="button" className="kn-chat-popover-btn kn-chat-popover-btn-primary" onClick={onOpenPanel}>Open panel →</button>
          )}
        </div>
      )}
      {!collapsed && (
        <>
          <div
            className="kn-chat-popover-body"
            ref={bodyRef}
            data-provenance={session.provenance}
          >
            {/* Rule 9 / D10 / P3 (round 4): cached content is LABELED in
             * text, not only by an attribute — the window is the surface
             * most likely to present peripheral content as live. */}
            {session.provenance === "cached" && (
              <p className="kn-chat-provenance-note">Last observed — not live</p>
            )}
            {/* The presenter portals here (rule 7: the single role="log"
             * region moves with the presenter; this container adds no
             * second log region). */}
            {!presenterWired && <p className="kn-surface-notice" role="status">This conversation surface is not wired to the presenter yet.</p>}
          </div>
          <div className="kn-chat-popover-actions">
            <button type="button" className="kn-chat-popover-btn" onClick={close}>Return to case</button>
            {/* #373 cutover (T7/plan v6): a case-less session has no route
             * to open — the control renders only once the session's rrId
             * resolves (rule 1: every investigation has its route). */}
            {session.rrId !== undefined && (
              <button type="button" className="kn-chat-popover-btn" onClick={onOpenPanel}>Open panel →</button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
