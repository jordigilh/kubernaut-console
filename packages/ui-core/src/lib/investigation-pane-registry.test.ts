import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activatePane,
  closePane,
  createPaneRegistryState,
  generateConversationId,
  minimizeActivePane,
  openPane,
  projectPaneSnippet,
  PANE_SNIPPET_EXCERPT_MAX,
  type PaneRegistryState,
} from "./investigation-pane-registry";

// ADR-014 §0/§1: one active panel; opening minimizes the current one; the
// registry is the multi-pane-aware owner of pane order and focus.
//
// Control objectives (FedRAMP AC-12 / OWASP ASVS V4.7): the concurrency cap
// is an honest refusal — the operator is told the limit and the remedy,
// never silently dropped; pane close is an explicit operator action whose
// semantics (abandonment dispatch, state discard) stay distinct from Stop
// and Cancel (O02/M-5 distinctness, AU-2/AU-3 evidence separation).
describe("UT-CONSOLE-PANE-001: pane lifecycle state machine", () => {
  let state: PaneRegistryState;
  beforeEach(() => { state = createPaneRegistryState(); });

  it("opens a pane as active and minimizes the previously active one", () => {
    state = opened(openPane(state, { id: "pane-1", label: "crashloop · payments-api" }));
    expect(state.activeId).toBe("pane-1");
    expect(state.panes.map((p) => p.id)).toEqual(["pane-1"]);
    state = opened(openPane(state, { id: "pane-2", label: "memory-eater · checkout" }));
    // Exactly one active pane; pane-1 stays docked, minimized.
    expect(state.activeId).toBe("pane-2");
    expect(state.panes.map((p) => p.id)).toEqual(["pane-1", "pane-2"]);
    expect(state.panes.find((p) => p.id === "pane-1")?.minimized).toBe(true);
    expect(state.panes.find((p) => p.id === "pane-2")?.minimized).toBe(false);
  });

  it("opening an existing id focuses it instead of duplicating (idempotent open)", () => {
    state = opened(openPane(state, { id: "pane-1", label: "a" }));
    state = opened(openPane(state, { id: "pane-2", label: "b" }));
    state = opened(openPane(state, { id: "pane-1", label: "a" }));
    expect(state.panes).toHaveLength(2);
    expect(state.activeId).toBe("pane-1");
    expect(state.panes.find((p) => p.id === "pane-1")?.minimized).toBe(false);
    expect(state.panes.find((p) => p.id === "pane-2")?.minimized).toBe(true);
  });

  it("activate minimizes the outgoing pane and restores the target in place (order preserved)", () => {
    state = opened(openPane(state, { id: "pane-1", label: "a" }));
    state = opened(openPane(state, { id: "pane-2", label: "b" }));
    state = activatePane(state, "pane-1");
    expect(state.activeId).toBe("pane-1");
    expect(state.panes.map((p) => p.id)).toEqual(["pane-1", "pane-2"]);
    expect(state.panes.find((p) => p.id === "pane-2")?.minimized).toBe(true);
    expect(() => activatePane(state, "pane-missing")).toThrow(/unknown pane/i);
  });

  // The dock renders the active entry's button too (aria-current): clicking
  // the already-active pane must not minimize it.
  it("activating the ALREADY-active pane is a stable no-op — it never minimizes itself", () => {
    state = opened(openPane(state, { id: "pane-1", label: "a" }));
    const reactivated = activatePane(state, "pane-1");
    expect(reactivated.activeId).toBe("pane-1");
    expect(reactivated.panes.find((p) => p.id === "pane-1")?.minimized).toBe(false);
  });

  // With 3+ panes a non-target pane is neither the target nor the outgoing
  // active pane — it must stay byte-identical (D10: cached state untouched).
  it("activating one pane leaves an unrelated third pane untouched", () => {
    state = opened(openPane(state, { id: "pane-1", label: "a" }));
    state = opened(openPane(state, { id: "pane-2", label: "b" }));
    state = opened(openPane(state, { id: "pane-3", label: "c" }));
    const before = state.panes.find((p) => p.id === "pane-2");
    state = activatePane(state, "pane-1");
    expect(state.panes.find((p) => p.id === "pane-2")).toEqual(before);
    expect(state.panes.find((p) => p.id === "pane-3")?.minimized).toBe(true);
  });

  // Two docked panes: minimizing the active one leaves the already-minimized
  // sibling byte-identical (D10: its cached state is untouched by the move).
  it("minimizing with a second docked pane leaves the minimized sibling untouched", () => {
    state = opened(openPane(state, { id: "pane-1", label: "a" }));
    state = opened(openPane(state, { id: "pane-2", label: "b" }));
    const before = state.panes.find((p) => p.id === "pane-1");
    state = minimizeActivePane(state);
    expect(state.activeId).toBeNull();
    expect(state.panes.find((p) => p.id === "pane-1")).toEqual(before);
    expect(state.panes.find((p) => p.id === "pane-2")?.minimized).toBe(true);
  });

  it("minimize clears the active pane without discarding any state", () => {
    state = opened(openPane(state, { id: "pane-1", label: "a" }));
    state = minimizeActivePane(state);
    expect(state.activeId).toBeNull();
    expect(state.panes).toHaveLength(1);
    expect(state.panes[0].minimized).toBe(true);
    // Minimizing with no active pane is a no-op.
    expect(minimizeActivePane(state)).toBe(state);
  });

  it("close discards the pane; the most recent remaining pane becomes active; registry can empty", () => {
    state = opened(openPane(state, { id: "pane-1", label: "a" }));
    state = opened(openPane(state, { id: "pane-2", label: "b" }));
    state = closePane(state, "pane-2");
    expect(state.panes.map((p) => p.id)).toEqual(["pane-1"]);
    expect(state.activeId).toBe("pane-1");
    state = closePane(state, "pane-1");
    expect(state.panes).toHaveLength(0);
    expect(state.activeId).toBeNull();
    expect(() => closePane(state, "pane-1")).toThrow(/unknown pane/i);
  });

  // Issue #369 seam: the successor is the LAST-OPENED remaining pane and it
  // is restored (un-minimized), not merely pointed at. Also: closing an
  // INACTIVE pane never moves focus — the active pane keeps its live state.
  it("close of the active pane un-minimizes the last-opened successor; close of an inactive pane keeps focus", () => {
    state = opened(openPane(state, { id: "p1", label: "a" }));
    state = opened(openPane(state, { id: "p2", label: "b" }));
    state = opened(openPane(state, { id: "p3", label: "c" }));
    state = closePane(state, "p3");
    expect(state.activeId).toBe("p2");
    expect(state.panes.find((p) => p.id === "p2")?.minimized).toBe(false);
    expect(state.panes.find((p) => p.id === "p1")?.minimized).toBe(true);
    state = closePane(state, "p1");
    expect(state.activeId).toBe("p2");
    expect(state.panes.map((p) => p.id)).toEqual(["p2"]);
  });
});

/** Unwraps an open that must have succeeded (fail-loud test helper). */
function opened(result: ReturnType<typeof openPane>): PaneRegistryState {
  if (result.status !== "opened") throw new Error(`expected an open, got: ${result.message}`);
  return result.state;
}

describe("UT-CONSOLE-PANE-002: concurrency cap — honest refusal, never silent", () => {
  let state: PaneRegistryState;
  beforeEach(() => { state = createPaneRegistryState({ maxPanes: 3 }); });

  it("refuses the open at the cap with an explicit message naming the limit and the remedy", () => {
    state = opened(openPane(state, { id: "p1", label: "a" }));
    state = opened(openPane(state, { id: "p2", label: "b" }));
    state = opened(openPane(state, { id: "p3", label: "c" }));
    const refusal = openPane(state, { id: "p4", label: "d" });
    if (refusal.status !== "blocked") throw new Error("expected a blocked open");
    expect(refusal.state).toBe(state); // nothing changed
    expect(refusal.message).toMatch(/3/);
    expect(refusal.message).toMatch(/close an investigation/i);
    // Under the cap the open succeeds and reports the message as null.
    state = closePane(state, "p1");
    const openedBelowCap = openPane(state, { id: "p4", label: "d" });
    if (openedBelowCap.status !== "opened") throw new Error("expected an open");
    expect(openedBelowCap.message).toBeNull();
    expect(openedBelowCap.state.activeId).toBe("p4");
  });

  it("a blocked open never minimizes the active pane or creates an entry", () => {
    state = opened(openPane(state, { id: "p1", label: "a" }));
    state = opened(openPane(state, { id: "p2", label: "b" }));
    state = opened(openPane(state, { id: "p3", label: "c" }));
    const before = state;
    const refusal = openPane(state, { id: "p4", label: "d" });
    if (refusal.status !== "blocked") throw new Error("expected a blocked open");
    expect(refusal.state.panes.map((p) => p.id)).toEqual(["p1", "p2", "p3"]);
    expect(refusal.state.panes.find((p) => p.id === "p2")?.minimized).toBe(true);
    expect(before.panes.find((p) => p.id === "p2")?.minimized).toBe(true);
  });
});

// #358 (review round-1 finding 4 / round-2 coverage plan): the D2
// non-secure-context cell — a pane open must never crash when
// crypto.randomUUID (or crypto entirely) is unavailable. Every fallback
// path produces a valid RFC4122 v4 id. Control objectives: availability of
// the operator surface (fail-open for the operator, fail-closed for the
// data), the same discipline as the drawer-store degradation.
describe("UT-CONSOLE-PANE-004: generateConversationId (D2 non-secure-context fallbacks)", () => {
  const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  afterEach(() => { vi.unstubAllGlobals(); });

  it("returns the native crypto.randomUUID when available (preferred path)", () => {
    vi.stubGlobal("crypto", { randomUUID: () => "stubbed-native-uuid" });
    expect(generateConversationId()).toBe("stubbed-native-uuid");
  });

  it("falls back to getRandomValues when randomUUID throws (non-secure context)", () => {
    vi.stubGlobal("crypto", {
      randomUUID: () => { throw new Error("non-secure context"); },
      getRandomValues: (arr: Uint8Array) => { arr.fill(7); return arr; },
    });
    expect(generateConversationId()).toMatch(V4);
  });

  it("falls back to getRandomValues when randomUUID is absent", () => {
    vi.stubGlobal("crypto", { getRandomValues: (arr: Uint8Array) => { arr.fill(3); return arr; } });
    expect(generateConversationId()).toMatch(V4);
  });

  it("falls back to the Math.random loop when crypto has no getRandomValues at all", () => {
    vi.stubGlobal("crypto", {});
    const a = generateConversationId();
    const b = generateConversationId();
    expect(a).toMatch(V4);
    expect(b).toMatch(V4);
    expect(a).not.toBe(b);
  });
});

// Control objectives: D10 snippet honesty enforces ASVS V5.1-style
// presentation integrity — cached content is labeled, never presented as
// live (SOC 2 CC7.2 monitoring accuracy: the operator sees provenance, not
// a fabricated live state). Pane isolation (M-8 analog) is structural:
// every projection input comes from exactly one pane.
describe("UT-CONSOLE-PANE-003: snippet projection (D10 honesty, per-pane isolation)", () => {
  it("projects the maintainer-approved candidate fields for the ACTIVE pane as live", () => {
    const snippet = projectPaneSnippet("pane-1", {
      label: "crashloop · payments-api",
      rrId: "rr-9",
      phase: "awaiting-approval",
      streaming: false,
      lastAgentText: "Workflow 'restart-rollout' selected; waiting for operator approval.",
      active: true,
      restored: false,
    });
    expect(snippet.paneId).toBe("pane-1");
    expect(snippet.title).toBe("crashloop · payments-api");
    expect(snippet.rrId).toBe("rr-9");
    expect(snippet.phase).toBe("awaiting-approval");
    expect(snippet.streaming).toBe(false);
    expect(snippet.excerpt).toBe("Workflow 'restart-rollout' selected; waiting for operator approval.");
    // D10: the active pane's live content is NOT labeled last-observed.
    expect(snippet.provenance).toBe("live");
  });

  it("a MINIMIZED pane projects cached provenance — content never presents as live", () => {
    const snippet = projectPaneSnippet("pane-1", {
      label: "a", rrId: "rr-1", phase: "executing", streaming: false,
      lastAgentText: "restarting deployment", active: false, restored: false,
    });
    expect(snippet.provenance).toBe("cached");
  });

  it("a RESTORED pane projects cached provenance even while active (reload restore is not a live stream or replay)", () => {
    const snippet = projectPaneSnippet("pane-1", {
      label: "a", rrId: "rr-1", phase: "investigating", streaming: false,
      lastAgentText: "restored content", active: true, restored: true,
    });
    expect(snippet.provenance).toBe("cached");
  });

  it("streaming overrides the excerpt with the streaming indicator text", () => {
    const snippet = projectPaneSnippet("pane-1", {
      label: "a", rrId: "rr-1", phase: undefined, streaming: true,
      lastAgentText: "stale chunk", active: true, restored: false,
    });
    expect(snippet.streaming).toBe(true);
    expect(snippet.excerpt).toMatch(/streaming/i);
  });

  it("bounds the excerpt and falls back to an honest placeholder when no agent message exists", () => {
    const long = "x".repeat(PANE_SNIPPET_EXCERPT_MAX + 50);
    const bounded = projectPaneSnippet("pane-1", {
      label: "a", rrId: "rr-1", phase: "investigating", streaming: false,
      lastAgentText: long, active: true, restored: false,
    });
    expect(bounded.excerpt.length).toBeLessThanOrEqual(PANE_SNIPPET_EXCERPT_MAX + 1); // ellipsis
    expect(bounded.excerpt.endsWith("…")).toBe(true);
    const empty = projectPaneSnippet("pane-1", {
      label: "a", rrId: undefined, phase: undefined, streaming: false,
      lastAgentText: undefined, active: true, restored: false,
    });
    expect(empty.excerpt).toMatch(/no agent messages yet/i);
    expect(empty.rrId).toBeUndefined();
  });
});
