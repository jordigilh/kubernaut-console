import type { ComponentType, ReactNode } from "react";
import type { ChatHistoryKeys, ChatHistoryScope, RestoredChatHistory } from "../lib/chat-history-store";

/**
 * PRESENTER SEAM (#358 Rev 1 fresh start, #370 2026-12-18).
 *
 * The chat-surface host consumes the presenter layer (#377 — ChatPresenter,
 * PaneChatOwnerHost and their ChatOwnerHistory/PaneOwnerHandle contracts)
 * EXCLUSIVELY through this seam. The host never imports ChatContainer, so
 * this branch compiles against main alone; the concrete wiring —
 * `export const chatContainerPresenter: ChatSurfacePresenterComponents =
 * { Presenter: ChatPresenter, OwnerHost: PaneChatOwnerHost }` — lands with
 * the post-#377 rebase as one thin file next to this one.
 *
 * The types below mirror #377's exports exactly (verified against
 * feat-358-d-presenter@36757bc); they are re-declared here ONLY to keep the
 * build path clean — the wiring file re-exports the real ones, and a drift
 * between the two fails the wiring file's typecheck at the rebase.
 */

/**
 * Per-session persistence + identity handed to the owner host (parity with
 * #377's ChatOwnerHistory).
 */
export interface ChatOwnerHistory {
  /** The #368/#379 conversation-keyed drawer store; absent = page-memory (D2). */
  store?: ReturnType<typeof import("../lib/chat-history-store").createChatHistoryStore>;
  /** Seeded restore content (D7/D10); null for fresh sessions. */
  restored: RestoredChatHistory | null;
  /** The open-time derived keys (a page-memory session keeps them for sign-out fencing). */
  keys?: ChatHistoryKeys;
  conversationId: string;
  scope?: ChatHistoryScope;
  /** The Investigations-list prompt seeds the composer draft (carried). */
  seedDraft?: string;
  degraded: boolean;
  /** Sign-out sweep hook (M-7): wipes this principal's namespace. */
  sweepOnSignOut: () => void;
}

/** Liveness/state handle the owner host reports per session (parity with #377's PaneOwnerHandle). */
export interface PaneOwnerHandle {
  phase?: string;
  rrId?: string;
  streaming?: boolean;
  lastAgentText?: string;
  restored?: boolean;
  /** The owner's armed abandonment dispatch (pagehide-equivalent, called on session close). */
  abandon: () => void;
}

/**
 * TRANSCRIPT SCROLL OWNERSHIP (rule 8, "scroll lands at the BOTTOM on
 * re-attach"): the presenter owns its transcript's scroll. The host mounts a
 * FRESH presenter at the destination seat on every attach/detach move
 * (the accepted remount), and the presenter's own mount discipline lands the
 * transcript at the bottom — the host must not manipulate transcript scroll
 * (it has no access to the log element by design: single role="log" region,
 * owned by the presenter). Verified at the #377 wiring lane when the real
 * presenter joins; the presentational move is pinned by POPOVER-009/010.
 *
 * The injected presenter components (#377). */
export interface ChatSurfacePresenterComponents {
  /** The single presenter (exactly one live-log region per ADR-014 Rev 1 rule 7). */
  Presenter: ComponentType;
  /** The always-mounted owner host wrapping the presenter per session. */
  OwnerHost: ComponentType<{
    paneId: string;
    history: ChatOwnerHistory;
    active: boolean;
    onHandle: (paneId: string, handle: PaneOwnerHandle) => void;
    children?: ReactNode;
  }>;
}
