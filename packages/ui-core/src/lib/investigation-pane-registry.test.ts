import { beforeEach, describe, expect, it } from "vitest";
import {
  activatePane,
  closePane,
  createPaneRegistryState,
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
