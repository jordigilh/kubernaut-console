import type { ComponentType, ReactNode } from "react";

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
 * Post-#377: `ChatOwnerHistory`/`PaneOwnerHandle` are imported and
 * RE-EXPORTED by identity from their single declaration (ChatContainer) —
 * the pre-#377 mirror is gone. The host still consumes them through this
 * module; the wiring file's typed assignment pins the component surface.
 */

/**
 * Per-session persistence + identity handed to the owner host (parity with
 * #377's ChatOwnerHistory).
 */
/**
 * Post-#377: the owner-history and owner-handle contracts are RE-EXPORTED
 * from their single source (ChatContainer) instead of mirrored here — the
 * pre-#377 mirror existed only to keep the build off that module.
 */
import type { ChatOwnerHistory, PaneOwnerHandle } from "./ChatContainer";
export type { ChatOwnerHistory, PaneOwnerHandle };

export interface ChatSurfacePresenterComponents {
  /** The single presenter (exactly one live-log region per ADR-014 Rev 1 rule 7). */
  Presenter: ComponentType;
  /** The always-mounted owner host wrapping the presenter per session. */
  OwnerHost: ComponentType<{
    paneId: string;
    history: ChatOwnerHistory | undefined;
    active: boolean;
    onHandle: (paneId: string, handle: PaneOwnerHandle) => void;
    children: ReactNode;
    /** Portal target for the boundary's error fallback (the visible seat). */
    fallbackTarget?: HTMLElement | null;
  }>;
}
