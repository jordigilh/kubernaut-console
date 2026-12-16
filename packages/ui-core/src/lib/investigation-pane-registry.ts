/**
 * #358 / ADR-014: the pure pane-registry state machine and snippet
 * projection for the investigation dock.
 *
 * One ACTIVE chat panel; opening a new investigation minimizes the currently
 * active one into a dock entry. Minimized panes are NOT torn down — the
 * React layer keeps their owners mounted; this module owns only pane order,
 * focus, lifecycle transitions and the per-pane snippet projection.
 *
 * Deliberately simpler than simultaneous presenters (ADR-014 §1): one live
 * region, one focus model. Pane isolation is structural — every projection
 * input comes from exactly one pane's owner; nothing here reads across panes.
 *
 * Honesty rules (ADR-014 §4, D10): a minimized or restored pane's snippet is
 * CACHED content — the projection labels it, and it must never present as a
 * live stream or a replay.
 */

export interface PaneEntry {
  /** Stable pane id (registry-assigned; independent of the conversation id). */
  id: string;
  /** Display label: the case label or a generated "New investigation" title. */
  label: string;
  /** Only the active pane is un-minimized; exactly zero or one at a time. */
  minimized: boolean;
}

export interface PaneRegistryState {
  /** Dock order: oldest first, matching the dock row's visual order. */
  panes: PaneEntry[];
  /** The single active pane id; null when every pane is minimized or none exist. */
  activeId: string | null;
  /**
   * Presentation-only precondition for the honest blocked-open refusal
   * (ADR-014 §6): the backend's per-user session cap remains the authority;
   * the console never fabricates a count it cannot observe.
   */
  maxPanes: number | null;
}

export function createPaneRegistryState(options?: { maxPanes?: number | null }): PaneRegistryState {
  return { panes: [], activeId: null, maxPanes: options?.maxPanes ?? null };
}

/**
 * #358 (review finding 4): a UUIDv4 conversation id with a graceful
 * fallback — non-secure contexts lack crypto.randomUUID (and possibly
 * crypto.subtle), and a pane open must never crash on that (D2: fail-open
 * for the operator, fail-closed for the data).
 */
export function generateConversationId(): string {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (typeof uuid === "string") return uuid;
  } catch {
    /* fall through to the manual generator */
  }
  const bytes = new Uint8Array(16);
  const cryptoObj = globalThis.crypto as Crypto | undefined;
  if (cryptoObj?.getRandomValues) {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export type OpenResult =
  | { status: "opened"; state: PaneRegistryState; message: null }
  | { status: "blocked"; state: PaneRegistryState; message: string };

/**
 * Opens (or focuses) a pane. Opening a NEW pane minimizes the currently
 * active one — nothing tears down. At the cap the open is REFUSED with an
 * explicit message (honest refusal; no silent failure, no auto-minimize and
 * retry) and the state is returned unchanged.
 */
export function openPane(state: PaneRegistryState, pane: { id: string; label: string }): OpenResult {
  const existing = state.panes.find((p) => p.id === pane.id);
  if (!existing && state.maxPanes !== null && state.panes.length >= state.maxPanes) {
    return {
      status: "blocked",
      state,
      message: `Session limit reached: at most ${state.maxPanes} active investigations per user. Close an investigation first — nothing was started.`,
    };
  }
  if (existing) return { status: "opened", state: activatePane(state, pane.id), message: null };
  const panes = state.panes.map((p) => (p.id === state.activeId ? { ...p, minimized: true } : p));
  panes.push({ id: pane.id, label: pane.label, minimized: false });
  return { status: "opened", state: { ...state, panes, activeId: pane.id }, message: null };
}

/** Focuses a pane: the outgoing active pane is minimized in place. */
export function activatePane(state: PaneRegistryState, id: string): PaneRegistryState {
  const target = state.panes.find((p) => p.id === id);
  if (!target) throw new Error(`activatePane: unknown pane ${id}`);
  const panes = state.panes.map((p) =>
    p.id === id ? { ...p, minimized: false } : (p.id === state.activeId ? { ...p, minimized: true } : p),
  );
  return { ...state, panes, activeId: id };
}

/**
 * Minimizes the active pane. The pane's owner stays mounted (state is kept
 * by the React layer); only the presenter unmounts. A no-op with no active
 * pane — identical state reference, so React skips the re-render.
 */
export function minimizeActivePane(state: PaneRegistryState): PaneRegistryState {
  if (state.activeId === null) return state;
  const panes = state.panes.map((p) => (p.id === state.activeId ? { ...p, minimized: true } : p));
  return { ...state, panes, activeId: null };
}

/**
 * Closes (discards) a pane. ADR-014: closing is NOT Stop and NOT Cancel —
 * the React layer fires the abandonment dispatch for a live RR from the
 * owner's own gate state; this module only removes the entry. The
 * last-OPENED remaining pane becomes active (review finding 11: open
 * order, not recency — v1 wording; a recency reorder can ride with the
 * qualification work if operators expect it).
 */
export function closePane(state: PaneRegistryState, id: string): PaneRegistryState {
  const target = state.panes.find((p) => p.id === id);
  if (!target) throw new Error(`closePane: unknown pane ${id}`);
  const panes = state.panes.filter((p) => p.id !== id);
  let activeId = state.activeId;
  if (activeId === id) {
    activeId = panes.length > 0 ? panes[panes.length - 1].id : null;
    if (activeId !== null) {
      const idx = panes.findIndex((p) => p.id === activeId);
      panes[idx] = { ...panes[idx], minimized: false };
    }
  }
  return { ...state, panes, activeId };
}

// ---------------------------------------------------------------------------
// Snippet projection (ADR-014 §1/§4)
// ---------------------------------------------------------------------------

/** Bounded excerpt: a dock row must not grow with transcript length. */
export const PANE_SNIPPET_EXCERPT_MAX = 96;

const STREAMING_EXCERPT = "Streaming response…";
const EMPTY_EXCERPT = "No agent messages yet";

/** D10 provenance: who vouches for this content being current. */
export type PaneSnippetProvenance = "live" | "cached";

export interface PaneSnippet {
  paneId: string;
  title: string;
  rrId: string | undefined;
  /** Phase-pill value derived from the pane's own owner (never another pane's). */
  phase: string | undefined;
  streaming: boolean;
  excerpt: string;
  provenance: PaneSnippetProvenance;
}

export interface PaneSnippetInput {
  label: string;
  rrId: string | undefined;
  phase: string | undefined;
  streaming: boolean;
  /** Last agent-message text from THIS pane's transcript only. */
  lastAgentText: string | undefined;
  /** Only the active pane renders live content. */
  active: boolean;
  /** A reload-restored pane is cached content, live-looking or not (D10). */
  restored: boolean;
}

/**
 * Projects one pane's dock-entry snippet. Pure per-pane: computed from the
 * pane's own owner state only (pane isolation, M-8 analog). D10 honesty:
 * `cached` whenever the content is minimized or restored — the dock row
 * renders it with last-observed wording, never as a live stream.
 * Round 16 R16-17 (CodeRabbit re-review): the streaming excerpt and pill
 * are LIVE signals — a cached entry (minimized or restored, including a
 * reactivation whose streaming flag never changed) shows the last observed
 * excerpt with no streaming indicators; active panes with live provenance
 * keep them.
 */
export function projectPaneSnippet(paneId: string, input: PaneSnippetInput): PaneSnippet {
  const live = input.active && !input.restored;
  const streaming = input.streaming && live;
  const excerpt = streaming
    ? STREAMING_EXCERPT
    : input.lastAgentText === undefined || input.lastAgentText.length === 0
      ? EMPTY_EXCERPT
      : input.lastAgentText.length > PANE_SNIPPET_EXCERPT_MAX
        ? `${input.lastAgentText.slice(0, PANE_SNIPPET_EXCERPT_MAX)}…`
        : input.lastAgentText;
  return {
    paneId,
    title: input.label,
    rrId: input.rrId,
    phase: input.phase,
    streaming,
    excerpt,
    provenance: live ? "live" : "cached",
  };
}
