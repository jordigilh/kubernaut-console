// User-facing preferences. #294 (ADR-011): with the legacy no-session chat
// owner removed, the production page-lifetime/scoped owners hold the
// raw-thinking preference as owner-local page state
// (DEFAULT_SHOW_RAW_THINKING; see ChatContainer.tsx) and no longer read or write this
// localStorage key — the accessors below are the retained module seam whose
// non-use is asserted by the #170/#294 retirement pickets
// (IT-CONSOLE-170-009, E2E-CONSOLE-170-001: browser-stored preference
// content is never adopted and never rewritten by an owner).

const SHOW_RAW_THINKING_KEY = "kubernaut-console-show-raw-thinking";

// Raw thinking defaults OFF in the owner-local state (the page owner starts
// collapsed-safe: streaming deliberation is opt-in via the header toggle).
export const DEFAULT_SHOW_RAW_THINKING = false;

export function getShowRawThinking(): boolean {
  try {
    const raw = localStorage.getItem(SHOW_RAW_THINKING_KEY);
    if (raw === null) return DEFAULT_SHOW_RAW_THINKING;
    return raw === "true";
  } catch {
    return DEFAULT_SHOW_RAW_THINKING;
  }
}

export function setShowRawThinking(value: boolean): void {
  try {
    localStorage.setItem(SHOW_RAW_THINKING_KEY, String(value));
  } catch {
    // Storage unavailable -- preference just won't persist across reloads.
  }
}
