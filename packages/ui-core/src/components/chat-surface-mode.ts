import { createContext, useContext } from "react";

/**
 * #358 Rev 1 / ADR-014 Rev 1 rule 6: DECISIONS STAY ON THE PANEL.
 *
 * The chat-surface host renders the single presenter in exactly one of two
 * mounts: the investigation panel's center column ("panel") or the floating
 * chat popover ("popover"). The presenter's transcript, composer and
 * provenance labels render identically in both mounts, but DECISION
 * CONTROLS (workflow cards, escape hatches, RAR approval cards) never
 * render in the popover — the window shows the "Needs decision" banner and
 * the "Open panel →" action instead.
 *
 * The host wraps the presenter in this context; AgentBubble consumes it
 * (the host's wiring lane pins the suppression). The default ("panel")
 * preserves the presenter's standalone behavior, so the presenter layer's
 * own tests and the legacy /chat surface are unaffected until the #373
 * cutover replaces them.
 */
export type ChatSurfaceMode = "panel" | "popover";

export const ChatSurfaceModeContext = createContext<ChatSurfaceMode>("panel");

export function useChatSurfaceMode(): ChatSurfaceMode {
  return useContext(ChatSurfaceModeContext);
}
