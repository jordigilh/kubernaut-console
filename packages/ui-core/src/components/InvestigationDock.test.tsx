import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { InvestigationDockProvider, useInvestigationDock } from "./InvestigationDock";
import { streamA2A } from "../lib/a2a-client";
import { subscribeRRStatus } from "../lib/a2a-status-client";
import { callMcpTool } from "../lib/mcp-client";
import { deriveChatHistoryKeys, type ChatHistoryScope } from "../lib/chat-history-store";

// CodeRabbit #360 round 3 (DOCK-013 determinism): gate the restore's
// scope-key derivation so a FAB pane provably registers BEFORE the restore
// commits. Passthrough when unarmed.
const restoreGate: { hold?: Promise<void>; release?: () => void } = {};
vi.mock("../lib/chat-history-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/chat-history-store")>();
  return {
    ...actual,
    deriveChatHistoryScopeKeys: (scope: Parameters<typeof actual.deriveChatHistoryScopeKeys>[0]) =>
      restoreGate.hold
        ? restoreGate.hold.then(() => actual.deriveChatHistoryScopeKeys(scope))
        : actual.deriveChatHistoryScopeKeys(scope),
  };
});

vi.mock("../lib/a2a-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/a2a-client")>(),
  buildStreamRequest: vi.fn((text: string, contextId?: string) => ({
    jsonrpc: "2.0" as const, id: "test", method: "message/stream", params: { message: { text, contextId } },
  })),
  streamA2A: vi.fn(),
}));
vi.mock("../lib/a2a-status-client", () => ({ subscribeRRStatus: vi.fn() }));
vi.mock("../lib/mcp-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/mcp-client")>(),
  callMcpTool: vi.fn(),
}));
vi.mock("../lib/auth-notifications", () => ({
  notifyAuthLifecycleChanged: vi.fn(),
  subscribeAuthLifecycleNotifications: vi.fn(() => () => {}),
}));

/**
 * #358 IT wiring tests for the investigation dock (ADR-014).
 *
 * Control objectives: FedRAMP AU-2/AU-3 (the abandonment dispatch and its
 * M-6 record are the audit-relevant terminal path — verified here to NOT
 * fire for restored/presentation-only rrIds, D10); OWASP ASVS V4 (the
 * workspace/cap gates fail closed — no pane without a qualified binding,
 * an honest refusal at the cap); ASVS V5.1 (restored/tampered content is
 * labeled last-observed, never live, and never drives operational
 * commands); WCAG 2.1.1 via ADR-014 §4 (keyboard-operable resize, roving
 * dock navigation contract).
 */
const CONVERSATION = "44444444-4444-4444-8444-444444444444";
const SCOPE: ChatHistoryScope = { source: "https://af-dock.example", principal: "issuer\u0000jane", session: "sess-dock" };

beforeEach(() => {
  localStorage.clear();
  // jsdom lacks smooth-scroll APIs the presenter's anchor effect uses.
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  // CI round 3 (unhandled NotFoundError from DOCK-010): jsdom's pointer
  // bookkeeping can drop an active pointer between the pointerdown that
  // captures it and the implicit capture events it fires afterwards —
  // the throw surfaced as an UNHANDLED error and failed the whole lane
  // even though every test passed. The drag logic never depends on real
  // capture (fireEvent dispatches move/up on the handle directly), so the
  // capture seam is stubbed out for determinism.
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
});

function seedDrawer() {
  return deriveChatHistoryKeys(SCOPE, CONVERSATION).then((derived) => {
    if (!derived) throw new Error("key derivation unavailable in test environment");
    // Backdated 1s: DOCK-013's savedAt-newer assertion compares this against
    // the FAB pane's real Date.now() save — backdating removes the same-ms
    // flake while staying far inside the TTL/skew windows.
    localStorage.setItem(derived.snapshot, JSON.stringify({
      version: 1,
      conversationId: CONVERSATION,
      savedAt: Date.now() - 1000,
      messages: [
        { id: "m1", role: "user", text: "Investigate the crashloop", timestamp: 1 },
        { id: "m2", role: "agent", text: "Investigation summary", timestamp: 2, rrId: "fixture/rr-dock-1", phase: "decision" },
      ],
      draft: "",
      phase: null,
      interruptedAtSave: false,
    }));
    return derived.snapshot;
  });
}

function renderDock(props?: { scope?: ChatHistoryScope; maxPanes?: number | null }) {
  return render(
    <InvestigationDockProvider scope={props?.scope ?? SCOPE} maxPanes={props?.maxPanes ?? null}>
      <main>console screen beneath the dock</main>
    </InvestigationDockProvider>,
  );
}

// ADR-014 §2: the most recently saved drawer reopens as the active pane.
it("IT-CONSOLE-DOCK-001: a saved drawer reopens as the active pane with restored content and a cached-provenance snippet", async () => {
  await seedDrawer();
  renderDock();
  await waitFor(() => expect(screen.getAllByText("Investigation summary").length).toBeGreaterThan(0));
  // Restored content renders (D7 projection) and the entry carries the
  // cached provenance attribute (D10: restored never presents as live —
  // the CSS renders the "Last observed ·" wording from it).
  const snippet = document.querySelector(".kn-dock-entry-snippet");
  expect(snippet?.getAttribute("data-provenance")).toBe("cached");
  // The console screen beneath the overlay is still rendered — no reflow.
  expect(screen.getByText("console screen beneath the dock")).toBeInTheDocument();
  // Restored rrIds stay presentation-only (D10): no status subscription.
  expect(subscribeRRStatus).not.toHaveBeenCalled();
});

// ADR-014 §2: no drawer → no pane; the dock row starts empty.
it("IT-CONSOLE-DOCK-002: with no saved drawer no pane opens and the dock row starts empty", async () => {
  renderDock();
  await waitFor(() => expect(screen.getByText("console screen beneath the dock")).toBeInTheDocument());
  await waitFor(() => expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true"));
  expect(document.querySelector(".kn-dock-entry")).toBeNull();
  // The FAB entry point is present on every screen.
  expect(screen.getByRole("button", { name: /new investigation/i })).toBeInTheDocument();
});

// ADR-014 §1: one active panel; opening a new pane minimizes the active one.
it("IT-CONSOLE-DOCK-003: the FAB opens a new pane, minimizes the restored one, and seeds the prompt as the composer draft", async () => {
  await seedDrawer();
  renderDock();
  await waitFor(() => expect(screen.getAllByText("Investigation summary").length).toBeGreaterThan(0));

  fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
  const composer = await screen.findByLabelText(/investigation prompt/i);
  fireEvent.change(composer, { target: { value: "Investigate the memory eater" } });
  fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));

  // Exactly one presenter mounts: the new pane's composer carries the prompt
  // as its draft (seedDraft), the old pane is minimized into an entry.
  await waitFor(() => {
    const inputs = screen.getAllByRole("textbox", { name: /type your message/i });
    expect(inputs).toHaveLength(1);
    expect((inputs[0] as HTMLTextAreaElement).value).toBe("Investigate the memory eater");
  });
  // The minimized pane's entry shows its last-observed snippet.
  const snippets = Array.from(document.querySelectorAll(".kn-dock-entry-snippet"));
  expect(snippets.some((el) => el.getAttribute("data-provenance") === "cached" && el.textContent?.includes("Investigation summary"))).toBe(true);
  // Single-log discipline: only the active presenter is mounted, so only one
  // transcript region exists.
  expect(document.querySelectorAll(".kn-chat").length).toBe(1);
});

// ADR-014 §6: honest refusal at the cap — explicit message, nothing started.
it("IT-CONSOLE-DOCK-004: a cap-blocked open shows the refusal, creates no pane, and keeps the active pane mounted", async () => {
  await seedDrawer();
  renderDock({ maxPanes: 1 });
  await waitFor(() => expect(screen.getAllByText("Investigation summary").length).toBeGreaterThan(0));

  fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
  const composer = await screen.findByLabelText(/investigation prompt/i);
  fireEvent.change(composer, { target: { value: "second investigation" } });
  fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));

  await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
  expect(screen.getByRole("alert").textContent).toMatch(/session limit reached/i);
  expect(screen.getByRole("alert").textContent).toMatch(/close an investigation/i);
  // Nothing was started: still exactly one presenter and one entry.
  expect(screen.getAllByRole("textbox", { name: /type your message/i })).toHaveLength(1);
  expect(document.querySelectorAll(".kn-dock-entry").length).toBe(1);
  // The FAB itself renders the disabled state discoverably.
  expect(screen.getByRole("button", { name: /new investigation unavailable/i })).toBeInTheDocument();
});

// ADR-014 §4 keyboard contract: the resize handle is operable by keyboard
// with the 24–75% height cap (WCAG 2.1.1 / ASVS V13 accessibility of the
// operator surface). Pointer paths are exercised through the same clamp.
it("IT-CONSOLE-DOCK-006: the resize handle is keyboard-operable with the height cap and live value", async () => {
  await seedDrawer();
  renderDock();
  await waitFor(() => expect(screen.getAllByText("Investigation summary").length).toBeGreaterThan(0));
  const handle = screen.getByRole("separator", { name: /resize investigation pane/i });
  expect(handle.getAttribute("aria-valuenow")).toBe("40");
  fireEvent.keyDown(handle, { key: "ArrowUp" });
  expect(handle.getAttribute("aria-valuenow")).toBe("45");
  fireEvent.keyDown(handle, { key: "End" });
  expect(handle.getAttribute("aria-valuenow")).toBe("75");
  fireEvent.keyDown(handle, { key: "ArrowUp" });
  expect(handle.getAttribute("aria-valuenow")).toBe("75"); // clamped at the cap
  fireEvent.keyDown(handle, { key: "Home" });
  // Round 15 M12 (review 6374708954): at this viewport (jsdom 768px) the
  // 260px pixel floor lifts the RENDERED pane above the raw 24vh state —
  // the announcement mirrors what is rendered (34%), not the clamp state.
  const floorVh = Math.round((260 / window.innerHeight) * 100);
  expect(handle.getAttribute("aria-valuenow")).toBe(String(floorVh));
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  expect(handle.getAttribute("aria-valuenow")).toBe(String(floorVh)); // the pixel floor holds
  expect(handle.getAttribute("aria-valuetext")).toBe(`${floorVh} percent of viewport height`);
  expect(handle.getAttribute("aria-valuemin")).toBe("24");
  expect(handle.getAttribute("aria-valuemax")).toBe("75");
});

// ADR-014 §1: minimize keeps every pane's state; the entry row survives.
it("IT-CONSOLE-DOCK-007: minimizing the active pane unmounts the presenter but keeps the docked entry live", async () => {
  await seedDrawer();
  renderDock();
  await waitFor(() => expect(screen.getAllByText("Investigation summary").length).toBeGreaterThan(0));
  fireEvent.click(screen.getByRole("button", { name: /minimize/i }));
  await waitFor(() => expect(screen.queryByRole("textbox", { name: /type your message/i })).not.toBeInTheDocument());
  // The entry remains with its cached snippet; reopening mounts the
  // presenter again (state survives by construction in the owner host).
  expect(document.querySelector(".kn-dock-entry")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /open in the active pane$/ }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument());
});

// ADR-014 §6: the refusal is dismissible and the FAB recovers — honest
// refusal, not a stuck state.
it("IT-CONSOLE-DOCK-008: a cap refusal is dismissed from the dock notice and the FAB re-enables", async () => {
  await seedDrawer();
  renderDock({ maxPanes: 1 });
  await waitFor(() => expect(screen.getAllByText("Investigation summary").length).toBeGreaterThan(0));
  fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
  fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
  await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: /dismiss/i }));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: /^new investigation$/i })).toBeInTheDocument();
});

// ADR-014 §4 (review round-2 coverage plan): the roving-tabindex keyboard
// contract — Arrow/Home/End traverse the flat group (each entry's main
// button then its close affordance), the strip is ONE tab stop, arrows
// clamp at the edges, and closing a focused entry moves focus to the
// successor (never to <body>). WCAG 2.1.1: the dock strip is fully
// keyboard-operable.
it("IT-CONSOLE-DOCK-015: keyboard roving traverses main+close affordances, clamps at edges, and close hands focus to the successor", async () => {
  renderDock();
  await waitFor(() => expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true"));
  const open = async (prompt: string) => {
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: prompt } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue(prompt));
  };
  await open("first investigation");
  await open("second investigation");
  // Flat group: [pane-1 main, pane-1 close, pane-2 main, pane-2 close].
  const entryButtons = () => Array.from(document.querySelectorAll<HTMLElement>(".kn-dock-entry-main"));
  const closeButtons = () => Array.from(document.querySelectorAll<HTMLElement>(".kn-dock-entry-close"));

  // Start focused on the ACTIVE pane's main button (the roving default).
  entryButtons()[1].focus();
  expect(document.activeElement).toBe(entryButtons()[1]);

  // ArrowRight: main → its close affordance.
  fireEvent.keyDown(entryButtons()[1], { key: "ArrowRight" });
  expect(document.activeElement).toBe(closeButtons()[1]);

  // ArrowRight at the END clamps (focus stays on the last affordance).
  fireEvent.keyDown(closeButtons()[1], { key: "ArrowRight" });
  expect(document.activeElement).toBe(closeButtons()[1]);

  // Home → the FIRST entry's main button; End → the LAST close affordance.
  fireEvent.keyDown(closeButtons()[1], { key: "Home" });
  expect(document.activeElement).toBe(entryButtons()[0]);
  fireEvent.keyDown(entryButtons()[0], { key: "End" });
  expect(document.activeElement).toBe(closeButtons()[1]);

  // ArrowLeft at the START clamps.
  fireEvent.keyDown(entryButtons()[0], { key: "Home" });
  fireEvent.keyDown(entryButtons()[0], { key: "ArrowLeft" });
  expect(document.activeElement).toBe(entryButtons()[0]);

  // Only the roving target is a tab stop — the strip is ONE tab stop.
  expect(entryButtons()[0].tabIndex).toBe(0);
  expect(closeButtons()[0].tabIndex).toBe(-1);
  expect(entryButtons()[1].tabIndex).toBe(-1);
  expect(closeButtons()[1].tabIndex).toBe(-1);

  // Closing a FOCUSED entry hands focus to the successor entry's main
  // button (never to <body>).
  closeButtons()[1].focus();
  fireEvent.click(closeButtons()[1]);
  await waitFor(() => {
    expect(document.querySelectorAll(".kn-dock-entry").length).toBe(1);
    expect(document.activeElement).toBe(entryButtons()[0]);
  });
});

// CodeRabbit #360 finding 4 (regression): with NO active pane the shell
// collapses — no full-height empty panel covers the console, no focusable
// resize handle exists, and the always-mounted minimized owners keep
// running behind the collapsed pane (the shell element persists with
// data-empty; CSS display:none collapses it).
it("IT-CONSOLE-DOCK-016: minimize and last-close collapse the pane shell — no empty overlay covers the console", async () => {
  renderDock();
  await waitFor(() => expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true"));
  // First load with no drawer: the shell exists but is collapsed.
  expect(document.querySelector(".kn-dock-pane")).toHaveAttribute("data-empty", "true");
  expect(screen.queryByRole("separator", { name: /resize investigation pane/i })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
  fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "pane one" } });
  fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
  await waitFor(() => {
    expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("pane one");
    expect(document.querySelector(".kn-dock-pane")).not.toHaveAttribute("data-empty");
  });

  // Minimize: the pane collapses (data-empty) but the entry stays and the
  // resize handle is gone.
  fireEvent.click(screen.getByRole("button", { name: /minimize/i }));
  await waitFor(() => expect(document.querySelector(".kn-dock-pane")).toHaveAttribute("data-empty", "true"));
  expect(screen.queryByRole("separator", { name: /resize investigation pane/i })).not.toBeInTheDocument();
  expect(document.querySelector(".kn-dock-entry")).not.toBeNull();

  // Last close: still collapsed, the entry gone, the FAB remains.
  fireEvent.click(screen.getByRole("button", { name: /close docked investigation/i }));
  await waitFor(() => expect(document.querySelector(".kn-dock-entry")).toBeNull());
  expect(document.querySelector(".kn-dock-pane")).toHaveAttribute("data-empty", "true");
  expect(screen.getByRole("button", { name: /^new investigation$/i })).toBeInTheDocument();
});

// CodeRabbit #360 finding 3 (regression): a storage ACCESS exception (not
// absence) during restore must never strand the dock unprepared — fail
// closed for the data (no restore), fail open for the operator (the FAB
// opens a page-memory pane).
it("IT-CONSOLE-DOCK-017: a storage access denial leaves the dock prepared and the FAB functional (page-memory pane)", async () => {
  await seedDrawer();
  const original = window.localStorage;
  const throwing = new Proxy(original, {
    get(target, prop) {
      if (prop === "length" || prop === "key" || prop === "getItem" || prop === "setItem" || prop === "removeItem") {
        throw new DOMException("denied", "SecurityError");
      }
      return Reflect.get(target, prop);
    },
  });
  vi.stubGlobal("localStorage", throwing);
  try {
    renderDock();
    await waitFor(() => expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true"));
    // Fail closed for the data: nothing restored.
    expect(document.querySelector(".kn-dock-entry")).toBeNull();
    // Fail open for the operator: the FAB opens a pane.
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "denied storage pane" } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("denied storage pane"));
    // The honest degradation notice is dock-discoverable.
    await waitFor(() => expect(screen.getByText(/browser storage is unavailable/i)).toBeInTheDocument());
  } finally {
    vi.unstubAllGlobals();
  }
});

// Review round-2 finding 2 (regression): after a cap refusal, the blocked
// FAB's own click dismisses the notice, and the subsequent successful open
// leaves no stale refusal behind. (CodeRabbit #360 round 3: the freed slot
// is proven — close a pane, wait for the drop — and the recovered open is
// waited for before the no-refusal assertion, so a late refusal cannot
// slip past a pre-existing count.)
it("IT-CONSOLE-DOCK-014: a successful open after a cap refusal leaves no stale notice", async () => {
  await seedDrawer();
  renderDock({ maxPanes: 2 });
  await waitFor(() => expect(screen.getAllByText("Investigation summary").length).toBeGreaterThan(0));
  // Fill the cap.
  fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
  fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "second" } });
  fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
  await waitFor(() => expect(document.querySelectorAll(".kn-dock-entry").length).toBe(2));
  // Refused at the cap: the disabled FAB announces the refusal.
  fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
  fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "third" } });
  fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
  await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
  expect(screen.getByRole("button", { name: /new investigation unavailable/i })).toBeInTheDocument();
  // Free a REAL slot and prove the count dropped.
  fireEvent.click(screen.getAllByRole("button", { name: /close docked investigation/i })[1]);
  await waitFor(() => expect(document.querySelectorAll(".kn-dock-entry").length).toBe(1));
  // Dismiss the stale refusal via the blocked FAB's own click…
  fireEvent.click(screen.getByRole("button", { name: /new investigation unavailable/i }));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  // …then the recovered open succeeds; wait for the replacement pane's
  // composer before asserting the notice is gone for good.
  fireEvent.click(screen.getByRole("button", { name: /^new investigation$/i }));
  fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "fourth" } });
  fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
  await waitFor(() => {
    expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("fourth");
    expect(document.querySelectorAll(".kn-dock-entry").length).toBe(2);
  });
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
});

// Pointer-drag resize (the same 24–75% clamp as the keyboard path) and the
// FAB Cancel contract: the prompt is discarded, nothing opens.
it("IT-CONSOLE-DOCK-010: pointer-drag resizes within the cap; FAB Cancel discards the prompt without opening a pane", async () => {
  await seedDrawer();
  renderDock();
  await waitFor(() => expect(screen.getAllByText("Investigation summary").length).toBeGreaterThan(0));
  const handle = screen.getByRole("separator", { name: /resize investigation pane/i });
  // Delta-drag semantics (CodeRabbit #360 round 3): a drag STARTS at a
  // position and applies movement — an upward move GROWS the pane.
  fireEvent.pointerDown(handle, { pointerId: 1, clientY: 500 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientY: 0 }); // +500px up: clamps at 75
  expect(handle.getAttribute("aria-valuenow")).toBe("75");
  fireEvent.pointerMove(handle, { pointerId: 1, clientY: 900 }); // down past start: floor
  // Round 15 M12: the rendered pane is pixel-floored — the announcement
  // mirrors it (34% at this viewport), not the raw 24vh clamp state.
  const floorVh = Math.round((260 / window.innerHeight) * 100);
  expect(handle.getAttribute("aria-valuenow")).toBe(String(floorVh));
  fireEvent.pointerUp(handle, { pointerId: 1 });
  // A cancelled touch disarms the drag (round 3): hover-moves never resize.
  fireEvent.pointerDown(handle, { pointerId: 2, clientY: 500 });
  fireEvent.pointerCancel(handle, { pointerId: 2 });
  fireEvent.pointerMove(handle, { pointerId: 2, clientY: 0 });
  expect(handle.getAttribute("aria-valuenow")).toBe(String(floorVh));

  fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
  const composer = await screen.findByLabelText(/investigation prompt/i);
  fireEvent.change(composer, { target: { value: "draft that must be discarded" } });
  fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
  expect(screen.queryByLabelText(/investigation prompt/i)).not.toBeInTheDocument();
  // No second pane was created.
  expect(screen.getAllByRole("textbox", { name: /type your message/i })).toHaveLength(1);
  // Reopening the popover starts from an empty prompt.
  fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
  expect((await screen.findByLabelText(/investigation prompt/i) as HTMLTextAreaElement).value).toBe("");
});

it("IT-CONSOLE-DOCK-009: a storage-denied scope degrades honestly — no restore, but a new pane opens page-memory", async () => {
  vi.stubGlobal("crypto", {
    ...globalThis.crypto,
    subtle: undefined,
    randomUUID: globalThis.crypto.randomUUID.bind(globalThis.crypto),
  });
  try {
    renderDock();
    await waitFor(() => expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true"));
    expect(document.querySelector(".kn-dock-entry")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "Investigate without storage" } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument());
    // Page-memory pane: nothing persisted.
    expect(localStorage.length).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

// ADR-014 §3: close is NOT Stop/Cancel — closing a pane discards the
// conversation, DELETES AND FENCES its drawer (review finding 2), and
// fires no abandonment without a live RR (D10: restored rrIds are
// presentation-only). Non-vacuous: the drawer key itself is asserted.
it("IT-CONSOLE-DOCK-005: closing a pane discards its conversation and drawer; no armed abandonment fires without a live RR", async () => {
  const drawerKey = await seedDrawer();
  // Round 15 M15 (review 6374708954): pane-close abandonment travels through
  // keepalive fetch, not callMcpTool — assert against the transport close
  // actually uses (DOCK-012 covers pagehide; this covers CLOSE).
  const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    renderDock();
    await waitFor(() => expect(screen.getAllByText("Investigation summary").length).toBeGreaterThan(0));
    expect(localStorage.getItem(drawerKey)).not.toBeNull();
    // Restored rrIds are presentation-only (D10): closing this restored pane
    // must not dispatch a cancellation.
    fireEvent.click(screen.getByRole("button", { name: /close docked investigation/i }));
    await waitFor(() => {
      expect(document.querySelector(".kn-dock-entry")).toBeNull();
      // The drawer is GONE — the closed conversation cannot resurrect.
      expect(localStorage.getItem(drawerKey)).toBeNull();
    });
    expect(callMcpTool).not.toHaveBeenCalled();
    // No cancellation request on the close path either (transport parity).
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/cancel"))).toHaveLength(0);
    expect(screen.queryByText("Investigation summary")).not.toBeInTheDocument();
    // A fresh mount restores nothing (CodeRabbit #360 round 3: unmount the
    // ORIGINAL provider first — the global readiness query can otherwise be
    // satisfied by the still-mounted first overlay).
    const first = renderDock();
    first.unmount();
    const second = render(
      <InvestigationDockProvider scope={SCOPE}>
        <main>second mount</main>
      </InvestigationDockProvider>,
    );
    await waitFor(() => {
      expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true");
    });
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText("Investigation summary")).not.toBeInTheDocument();
    expect(document.querySelector(".kn-dock-entry")).toBeNull();
    second.unmount();
  } finally {
    vi.unstubAllGlobals();
  }
});

// Round 15 A2 (review 6374708954): pane close maps the store's tri-state —
// a fresh PEER claim keeps the drawer and surfaces the peer-kept notice
// (probe 14: pre-check/store-gate race and notice correctness). Control
// objective: OWASP ASVS V5.1.
it("IT-CONSOLE-DOCK-022: closing a pane another tab owns keeps the drawer and explains why", async () => {
  const drawerKey = await seedDrawer();
  renderDock();
  await waitFor(() => expect(screen.getAllByText("Investigation summary").length).toBeGreaterThan(0));
  // A fresh peer claim from a different browsing tab (round 17: per-claim
  // key — the peer's EXCLUSIVE storage key).
  localStorage.setItem(`kubernaut-console-history-owners-v1:${drawerKey}:peer-tab-id`, String(Date.now()));
  fireEvent.click(screen.getByRole("button", { name: /close docked investigation/i }));
  await waitFor(() => {
    expect(document.querySelector(".kn-dock-entry")).toBeNull();
  });
  // The pane closed locally; the drawer was kept (neither deleted nor fenced).
  expect(localStorage.getItem(drawerKey)).not.toBeNull();
  expect(screen.getByText(/kept in browser storage because another tab/i)).toBeInTheDocument();
});

// Round 15 A3 (review 6374708954): a presenter crash in ONE pane must not
// cross the owner boundary — the pane-local PanePresenterBoundary degrades
// exactly that pane while sibling panes keep working, the owner stays
// mounted, and the dock strip keeps the pane closable. Control objectives:
// FedRAMP AC-12 (session availability across component failures), WCAG 4.1.3
// (status messages).
const presenterCrash = vi.hoisted(() => ({ enabled: false, thrown: false }));
vi.mock("./ChatContainer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ChatContainer")>();
  return {
    ...actual,
    ChatPresenter: () => {
      if (presenterCrash.enabled) throw new Error("presenter render failed");
      return actual.ChatPresenter();
    },
  };
});
afterEach(() => {
  presenterCrash.enabled = false;
  presenterCrash.thrown = false;
});

it("IT-CONSOLE-DOCK-023: a presenter crash degrades only its pane; siblings and the strip keep working", async () => {
  // Pane A's presenter throws on EVERY render (persistent) so React's
  // concurrent-recovery retry cannot "succeed" past the boundary; the flag
  // is disabled before pane B opens.
  presenterCrash.enabled = true;
  presenterCrash.thrown = false;
  renderDock();
    // Pane A opens via the FAB and crashes into the per-pane fallback.
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    const composer = await screen.findByLabelText(/investigation prompt/i);
    fireEvent.change(composer, { target: { value: "pane a" } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getByText("This conversation surface failed. Reload to retry.")).toBeInTheDocument());
    // A3 probes 2-3: the crash never crossed the owner boundary — the dock
    // overlay is NOT remounted (prepared stays set, the console children
    // beneath are the same tree) and the fallback is static (no reset loop).
    expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true");
    expect(screen.getByText("console screen beneath the dock")).toBeInTheDocument();
    // Pane B opens and renders its composer normally — no dock-wide reset.
    presenterCrash.enabled = false;
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    const composerB = await screen.findByLabelText(/investigation prompt/i);
    fireEvent.change(composerB, { target: { value: "pane b" } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument());
    // The strip keeps both entries; the crashed pane stays closable.
    expect(document.querySelectorAll(".kn-dock-entry").length).toBe(2);
    // Round 16 R16-10 probe: while pane A is INACTIVE (B holds the shell)
    // the failed fallback renders NOTHING — neither presenter nor error
    // surface; minimizing B too keeps it that way; reactivating A shows
    // the FAILED fallback again (the boundary was never remounted, so
    // there is no retry).
    await waitFor(() => expect(document.querySelector("[data-pane-surface-failed]")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /minimize/i }));
    await waitFor(() => expect(document.querySelector(".kn-dock-pane")).toHaveAttribute("data-empty", "true"));
    expect(document.querySelector("[data-pane-surface-failed]")).toBeNull();
    fireEvent.click(document.querySelectorAll<HTMLElement>(".kn-dock-entry-main")[0]);
    await waitFor(() => expect(screen.getByText("This conversation surface failed. Reload to retry.")).toBeInTheDocument());
    fireEvent.click(screen.getAllByRole("button", { name: /close docked investigation/i })[0]);
    await waitFor(() => expect(document.querySelectorAll(".kn-dock-entry").length).toBe(1));
});

// Round 15 M12 (review 6374708954): the resize separator announces the
// RENDERED pane height — the same 260px floor and 75vh cap the CSS applies.
// WCAG 4.1.2.
it("IT-CONSOLE-DOCK-024: the separator's announced value mirrors the rendered pane height at short viewports", async () => {
  renderDock();
  const open = async (prompt: string) => {
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: prompt } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue(prompt), { timeout: 5000 });
  };
  const originalHeight = window.innerHeight;
  // Short viewport (720×360): the 260px floor lifts the rendered pane to
  // ~72% — the announcement must say so, not the raw 40vh state.
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 360 });
  try {
    await open("short viewport pane");
    const separator = document.querySelector<HTMLElement>(".kn-dock-resize");
    expect(separator?.getAttribute("aria-valuenow")).toBe("72");
    expect(separator?.getAttribute("aria-valuetext")).toBe("72 percent of viewport height");
    // Tall viewport: no floor constraint — the announced value tracks the state.
    Object.defineProperty(window, "innerHeight", { configurable: true, value: originalHeight });
    act(() => { window.dispatchEvent(new Event("resize")); });
    await waitFor(() => expect(separator?.getAttribute("aria-valuenow")).toBe("40"));
    expect(separator?.getAttribute("aria-valuemin")).toBe("24");
    expect(separator?.getAttribute("aria-valuemax")).toBe("75");
  } finally {
    // Fresh-eyes round 1: restore the viewport even on failure — a leaked
    // 360px would poison every later test in this file.
    Object.defineProperty(window, "innerHeight", { configurable: true, value: originalHeight });
  }
}, 20000);

// Round 15 M13 (review 6374708954): closing the FAB prompt must not strand
// focus on <body> — Cancel returns to the FAB, Start lands in the new pane's
// composer. WCAG 2.4.3.
it("IT-CONSOLE-DOCK-025: the FAB prompt hands focus off on Cancel and Start", async () => {
  renderDock();
  const fab = screen.getByRole("button", { name: /new investigation/i });
  // Cancel: focus returns to the FAB (the invoking control's host).
  fireEvent.click(fab);
  const composer = await screen.findByLabelText(/investigation prompt/i);
  composer.focus();
  fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
  await waitFor(() => expect(document.activeElement).toBe(fab));
  // Start: focus lands in the new pane's composer once it mounts.
  fireEvent.click(fab);
  fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "focus target" } });
  fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
  await waitFor(() => {
    const input = screen.getByRole("textbox", { name: /type your message/i });
    expect(input).toHaveValue("focus target");
    expect(document.activeElement).toBe(input);
  });
}, 20000);

// Round 15 A2 (review 6374708954): the 45s heartbeat keeps idle-open panes
// live to another tab's destructive close. Control objective: OWASP ASVS
// V5.1.
it("IT-CONSOLE-DOCK-026: the heartbeat refreshes open drawers' claims and stops when no panes remain", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    renderDock();
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "heartbeat pane" } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("heartbeat pane"), { timeout: 5000 });
    // The heartbeat's immediate refresh wrote this tab's claim
    // (round 17: an EXCLUSIVE per-claim key, not a map).
    const ownersKey = "kubernaut-console-history-owners-v1";
    const claimKeyOf = () => {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && key.startsWith(`${ownersKey}:`)) return key;
      }
      return undefined;
    };
    await waitFor(() => expect(claimKeyOf()).toBeDefined());
    const ageClaim = () => localStorage.setItem(claimKeyOf()!, String(Date.now() - 91_000));
    ageClaim();
    await act(async () => { vi.advanceTimersByTime(46_000); });
    expect(Date.now() - Number(localStorage.getItem(claimKeyOf()!))).toBeLessThan(90_000);
    // Close the pane: the heartbeat stops with it. Plant a stale claim the
    // heartbeat WOULD refresh if it were still running (the real claim was
    // removed by the discard) and prove nothing touches it.
    fireEvent.click(screen.getByRole("button", { name: /close docked investigation/i }));
    await waitFor(() => expect(document.querySelectorAll(".kn-dock-entry").length).toBe(0));
    const planted = `${ownersKey}:gone-drawer:tab-gone`;
    localStorage.setItem(planted, String(Date.now() - 91_000));
    await act(async () => { vi.advanceTimersByTime(46_000); });
    expect(Date.now() - Number(localStorage.getItem(planted))).toBeGreaterThanOrEqual(91_000);
  } finally {
    vi.useRealTimers();
  }
}, 20000);

// Round 15 M13 (implementation review): a REFUSED open (cap) hands focus to
// the FAB, never an unrelated pane's composer.
it("IT-CONSOLE-DOCK-027: a refused Start focuses the FAB, not another pane's composer", async () => {
  render(<InvestigationDockProvider scope={SCOPE} maxPanes={1}><main>capped dock</main></InvestigationDockProvider>);
  await waitFor(() => expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true"));
  const fab = screen.getByRole("button", { name: /new investigation/i });
  // Open the one allowed pane.
  fireEvent.click(fab);
  fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "first pane" } });
  fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("first pane"), { timeout: 5000 });
  const input = screen.getByRole("textbox", { name: /type your message/i });
  // The second open is refused by the cap (precheck against committed
  // state): focus must return to the FAB, not stay/land in the existing
  // pane's composer.
  input.focus();
  fireEvent.click(fab);
  fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "second pane" } });
  fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
  await waitFor(() => {
    expect(screen.getByRole("alert")).toBeInTheDocument(); // honest cap refusal
    expect(document.activeElement).toBe(fab);
    expect(document.activeElement).not.toBe(input);
  }, { timeout: 5000 });
}, 20000);

// ADR-014 §1 (review finding 3): interleaved opens stay atomic — no
// orphaned descriptors, every entry activatable and closable.
it("IT-CONSOLE-DOCK-011: two rapid opens both register atomically; both entries activate and close without throwing", async () => {
  renderDock();
  await waitFor(() => expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true"));
  // Fire two opens without awaiting the first (the derivation race).
  const fab = screen.getByRole("button", { name: /new investigation/i });
  fireEvent.click(fab);
  const composer = await screen.findByLabelText(/investigation prompt/i);
  fireEvent.change(composer, { target: { value: "first" } });
  fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
  // The first pane's composer appears once its descriptor commits; open the
  // second immediately.
  fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
  fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "second" } });
  fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));

  await waitFor(() => expect(document.querySelectorAll(".kn-dock-entry").length).toBe(2));
  // Exactly one active presenter; both entries carry their own prompt title.
  expect(screen.getAllByRole("textbox", { name: /type your message/i })).toHaveLength(1);
  // Activate the first entry, then close both — no "unknown pane" throw.
  fireEvent.click(screen.getAllByRole("button", { name: /open in the active pane$/ })[0]);
  await waitFor(() => expect(screen.getAllByRole("textbox", { name: /type your message/i })).toHaveLength(1));
  const closeButtons = screen.getAllByRole("button", { name: /close docked investigation/i });
  fireEvent.click(closeButtons[0]);
  await waitFor(() => expect(document.querySelectorAll(".kn-dock-entry").length).toBe(1));
  fireEvent.click(screen.getByRole("button", { name: /close docked investigation/i }));
  await waitFor(() => expect(document.querySelectorAll(".kn-dock-entry").length).toBe(0));
});

// Review round-2 finding 1 (regression): a pane opened via the FAB INSIDE
// the async restore window must survive the restore — the restore APPENDS a
// DISTINCT drawer and must never replace the descriptor list (a replaced
// list would unmount a live owner without the abandonment dispatch and
// erase its dock entry). (CodeRabbit #360 round 3: the restore is GATED so
// the FAB pane provably registers BEFORE the restore commits.) Round 5
// (r4938944050): the FAB pane's own newer drawer WINS newest-wins discovery,
// so the discovered key is one an existing descriptor already owns — the
// restore must SKIP it, keeping ONE owner per drawer (two owners on one
// snapshot key would overwrite each other's saved state).
it("IT-CONSOLE-DOCK-013: a FAB pane's own drawer is never double-owned — the restore skips the duplicate, the pane survives", async () => {
  const seededKey = await seedDrawer();
  // The session's drawer segment: everything up to and including the last
  // ":" of the drawer key (the trailing part is the conversation hash).
  const drawerPrefixOf = (key: string) => key.slice(0, key.lastIndexOf(":") + 1);
  const drawerKeys = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
    .filter((k): k is string => k !== null && k.startsWith(drawerPrefixOf(seededKey)));
  // Arm the gate BEFORE render: the restore's scope-key derivation parks
  // until released, so the FAB pane provably registers first.
  restoreGate.hold = new Promise<void>((resolve) => { restoreGate.release = resolve; });
  try {
    renderDock();
    // The FAB renders immediately; the restore is held pending. Open a pane
    // WITH a prompt: its draft-only save during the gated window makes its
    // drawer the NEWEST under the session's segment.
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "racing pane" } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    // The FAB pane registers while the restore is still gated. The overlay
    // is still data-prepared=false (restore held), so the composer is
    // visibility-hidden — query with hidden:true.
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i, hidden: true })).toHaveValue("racing pane"));
    expect(document.querySelectorAll(".kn-dock-entry").length).toBe(1);

    // CodeRabbit #360 round 7 (r4939586752): prove the FAB pane's drawer is
    // SAVED and is the NEWEST under the segment — waitFor because the save
    // fires in the pane's mount effect and must not race effect flushing.
    // This is the precondition for discovery selecting the FAB key.
    const seededRaw = localStorage.getItem(seededKey);
    await waitFor(() => expect(drawerKeys()).toHaveLength(2));
    const fabKey = drawerKeys().find((k) => k !== seededKey);
    expect(fabKey).toBeDefined();
    const fabSnapshot = JSON.parse(String(localStorage.getItem(fabKey!))) as { draft: string; savedAt: number };
    const seededSnapshot = JSON.parse(String(seededRaw)) as { savedAt: number };
    expect(fabSnapshot.draft).toContain("racing pane");
    expect(fabSnapshot.savedAt).toBeGreaterThan(seededSnapshot.savedAt);

    // Release the restore: discovery selects the FAB pane's OWN drawer —
    // the duplicate-key skip fires, so still exactly ONE entry and ONE
    // owner. Nothing was replaced; the unused restored store is closed.
    restoreGate.release!();
    // CodeRabbit #360 round 7: the COMPLETION check — data-prepared flips
    // true only when the restore effect settles, so the count assertion
    // below can no longer pass before the restore ran.
    await waitFor(() => expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true"), { timeout: 8000 });
    expect(document.querySelectorAll(".kn-dock-entry").length).toBe(1);
    // Post-prepared hardening: the restore neither resurrected the seeded
    // drawer nor deleted the FAB one.
    expect(drawerKeys()).toHaveLength(2);
    expect(localStorage.getItem(seededKey)).toBe(seededRaw);
    expect(screen.getAllByRole("textbox", { name: /type your message/i, hidden: true })).toHaveLength(1);
    // Reactivating the FAB pane preserves its draft — it was never unmounted.
    const racingEntry = Array.from(document.querySelectorAll<HTMLElement>(".kn-dock-entry-main"))
      .find((el) => (el.textContent ?? "").includes("racing pane"));
    expect(racingEntry).toBeDefined();
    fireEvent.click(racingEntry!);
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("racing pane"));
    // The seeded drawer (older, distinct) was never restored: its content
    // mounts nowhere.
    expect(screen.queryByText("Investigation summary")).not.toBeInTheDocument();
  } finally {
    restoreGate.hold = undefined;
    restoreGate.release = undefined;
  }
}, 20000);

// CodeRabbit #360 round 5 (r4938944050) control: a DISTINCT drawer still
// APPENDS. An empty-prompt FAB pane persists nothing (SC-28: an empty
// conversation with no draft is not saved), so discovery finds only the
// seeded drawer — a key no descriptor owns — and the restore appends a
// second owner. Distinct conversation identities, not just entry counts.
it("IT-CONSOLE-DOCK-021: a restore of a DISTINCT drawer still appends a second owner", async () => {
  await seedDrawer();
  restoreGate.hold = new Promise<void>((resolve) => { restoreGate.release = resolve; });
  try {
    renderDock();
    // Empty prompt: the pane opens but its owner persists NOTHING — the
    // seeded drawer remains the session's only saved one.
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getAllByRole("textbox", { name: /type your message/i, hidden: true })).toHaveLength(1));
    expect(document.querySelectorAll(".kn-dock-entry").length).toBe(1);

    // Release the restore: the SEEDED drawer (distinct key) appends.
    restoreGate.release!();
    await waitFor(() => {
      expect(document.querySelectorAll(".kn-dock-entry").length).toBe(2);
    }, { timeout: 8000 });
    // Distinct identities: the restored entry carries the seeded
    // conversation's rr id and content (the entry title projects the
    // transcript's rrId, D10); the empty FAB pane keeps its own.
    const restoredEntry = Array.from(document.querySelectorAll<HTMLElement>(".kn-dock-entry-main"))
      .find((el) => (el.textContent ?? "").includes("fixture/rr-dock-1"));
    expect(restoredEntry).toBeDefined();
    fireEvent.click(restoredEntry!);
    await waitFor(() => expect(screen.getAllByText("Investigation summary").length).toBeGreaterThan(0));
    expect(screen.getAllByRole("textbox", { name: /type your message/i, hidden: true })).toHaveLength(1);
  } finally {
    restoreGate.hold = undefined;
    restoreGate.release = undefined;
  }
}, 20000);

// R18-5 (CodeRabbit #360 round 18, 4956070411): the duplicate-owner check
// must compare the discovered key against the pane's CURRENT key AND every
// RETAINED key — not only peekDiscardTargetKey() (the FIRST retained key).
// Construction: a FAB pane opened inside the gated restore window saves
// drawer A'; a fresh PEER claim on A' makes the pane's AUTOMATIC
// terminal-status rotation skip the deferred predecessor removal
// (removeCapturedSnapshot → lease skip → A' RETAINED, R16-13) while the
// successor save lands drawer B' as the NEWEST. Discovery then selects B',
// which the pane already owns as its CURRENT key — the old single-target
// peek returned the retained A' and MISSED B', mounting a SECOND owner for
// one drawer (mutual overwrite of the saved transcript). Control
// objectives: OWASP ASVS V5.1 (a pane's saved drawer is vouched for by
// exactly one owner — a second writer corrupts the record), FedRAMP
// AU-2/AU-3 (the transcript drawer is the local audit record of the
// investigation; the restore must not silently duplicate its writer).
it("IT-CONSOLE-DOCK-028: a rotated pane's retained predecessor never yields a second owner for its current drawer", async () => {
  const seededKey = await seedDrawer();
  const drawerPrefixOf = (key: string) => key.slice(0, key.lastIndexOf(":") + 1);
  const drawerKeys = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
    .filter((k): k is string => k !== null && k.startsWith(drawerPrefixOf(seededKey)));
  const streams: Array<Parameters<typeof streamA2A>[1]> = [];
  vi.mocked(streamA2A).mockImplementation(async (_req, opts) => {
    streams.push(opts);
    opts.onEvent?.({
      kind: "status-update",
      taskId: "t1",
      contextId: `ctx-${streams.length}`,
      status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating rr-dock-rot" }] } },
      metadata: { type: "rr_update", rr_id: "rr-dock-rot", phase: "Investigating", alert_name: "KubePodCrashLooping" },
    } as unknown as Parameters<NonNullable<Parameters<typeof streamA2A>[1]["onEvent"]>>[0]);
    opts.onComplete?.();
  });
  // The status subscription delivers the TERMINAL phase for the live RR —
  // the one-shot automatic rotation (resetContext) fires: capture A',
  // retarget B' with keepPredecessor, re-save under B', then the DEFERRED
  // removeCapturedSnapshot(A') hits the peer claim and RETAINS A'.
  vi.mocked(subscribeRRStatus).mockImplementation(async (_rrId, opts) => {
    opts.onPhaseChange?.("Completed", { outcome: "Remediated" });
    opts.onTerminal?.("Completed");
  });
  restoreGate.hold = new Promise<void>((resolve) => { restoreGate.release = resolve; });
  try {
    renderDock();
    // The FAB pane registers while the restore is gated; its draft-only
    // save makes its drawer A' the newest under the segment so far.
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "racing pane" } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i, hidden: true })).toHaveValue("racing pane"));
    await waitFor(() => expect(drawerKeys()).toHaveLength(2));
    const predecessorKey = drawerKeys().find((k) => k !== seededKey)!;
    // A fresh PEER claim on the predecessor (round 17: per-claim key — the
    // peer's EXCLUSIVE storage key): the rotation's deferred removal must
    // skip and RETAIN the key instead of deleting it.
    localStorage.setItem(`kubernaut-console-history-owners-v1:${predecessorKey}:peer-tab-id`, String(Date.now()));
    // A live message arms the RR; the terminal status then fires the
    // automatic rotation, whose successor save lands drawer B' (newest).
    fireEvent.change(screen.getByRole("textbox", { name: /type your message/i, hidden: true }), { target: { value: "go" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: /type your message/i, hidden: true }), { key: "Enter", code: "Enter" });
    await waitFor(() => expect(streams.length).toBe(1), { timeout: 8000 });
    await waitFor(() => expect(drawerKeys()).toHaveLength(3), { timeout: 8000 });
    const successorKey = drawerKeys().find((k) => k !== seededKey && k !== predecessorKey)!;
    const successorRaw = localStorage.getItem(successorKey);
    expect(successorRaw).toContain("rr-dock-rot");
    // Release the restore: discovery selects the pane's CURRENT drawer
    // (the successor, newest savedAt). The dedup check must match it
    // against the pane's CURRENT key via listDiscardTargetKeys() — the
    // old peekDiscardTargetKey() returned the RETAINED A' and missed.
    restoreGate.release!();
    await waitFor(() => expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true"), { timeout: 8000 });
    expect(document.querySelectorAll(".kn-dock-entry").length).toBe(1);
    // The unused restored store was CLOSED on the skip path: the successor
    // drawer is never re-saved by a second owner (byte-identical raw).
    await act(async () => { await Promise.resolve(); });
    expect(localStorage.getItem(successorKey)).toBe(successorRaw);
    // The retained predecessor stayed at rest (peer-kept + retained for
    // the next explicit discard) and the seeded drawer was untouched.
    expect(localStorage.getItem(predecessorKey)).not.toBeNull();
    expect(drawerKeys()).toHaveLength(3);
    expect(screen.getAllByRole("textbox", { name: /type your message/i, hidden: true })).toHaveLength(1);
  } finally {
    restoreGate.hold = undefined;
    restoreGate.release = undefined;
    vi.mocked(streamA2A).mockReset();
    vi.mocked(subscribeRRStatus).mockReset();
  }
}, 20000);

// ADR-014 §3 + FedRAMP AU-2/AU-3 (review finding 10, the N-pane cell): one
// pagehide with TWO armed panes dispatches ONE keepalive POST per live RR,
// and each pane's snippet shows its OWN rr_id (pane isolation, M-8 analog).
// (Long timeout: two full presenter mounts under a loaded parallel suite.)
it("IT-CONSOLE-DOCK-012: one pagehide dispatches one cancellation POST per armed pane; snippets stay per-pane isolated", async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const streams: Array<Parameters<typeof streamA2A>[1]> = [];
  const rrIds = ["rr-pane-one", "rr-pane-two"];
  let call = 0;
  vi.mocked(streamA2A).mockImplementation(async (_req, opts) => {
    streams.push(opts);
    opts.onEvent?.({
      kind: "status-update",
      taskId: "t1",
      contextId: `ctx-${call}`,
      status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: `Investigating ${rrIds[call]}` }] } },
      metadata: { type: "rr_update", rr_id: rrIds[call], phase: "Investigating", alert_name: "KubePodCrashLooping" },
    } as unknown as Parameters<NonNullable<Parameters<typeof streamA2A>[1]["onEvent"]>>[0]);
    call += 1;
    opts.onComplete?.();
  });
  vi.mocked(subscribeRRStatus).mockImplementation(() => new Promise(() => {}));

  try {
    renderDock();
    await waitFor(() => expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true"));
    // Pane 1: open, submit, stream delivers rr-pane-one.
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "first investigation" } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("first investigation"), { timeout: 5000 });
    fireEvent.change(screen.getByRole("textbox", { name: /type your message/i }), { target: { value: "go" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: /type your message/i }), { key: "Enter", code: "Enter" });
    await waitFor(() => expect(streams.length).toBe(1), { timeout: 8000 });
    // Pane 2 (pane 1 minimizes). The FAB prompt seeds the composer, so the
    // seeded value is the owner-mounted signal: submitting before the pane
    // finishes mounting silently drops the send (the round-2 flake root
    // cause — pane 2's stream never fired).
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "second investigation" } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("second investigation"), { timeout: 5000 });
    fireEvent.change(screen.getByRole("textbox", { name: /type your message/i }), { target: { value: "go" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: /type your message/i }), { key: "Enter", code: "Enter" });
    await waitFor(() => expect(streams.length).toBe(2), { timeout: 8000 });

    // Pane isolation (M-8 analog): each minimized entry shows its OWN rr_id.
    await waitFor(() => {
      const titles = Array.from(document.querySelectorAll(".kn-dock-entry-title")).map((el) => el.textContent ?? "");
      expect(titles.some((t) => t.includes("rr-pane-one"))).toBe(true);
      expect(titles.some((t) => t.includes("rr-pane-two"))).toBe(true);
    });

    // One pagehide: BOTH armed panes dispatch (one POST per live RR). The
    // gate ref updates in an effect, so under load the second dispatch can
    // land after pagehide — poll the live fetch mock, never a snapshot.
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    const cancelCallsOf = () => fetchMock.mock.calls.filter(([url, init]) =>
      String(url).includes("/api/v1/console/investigations/") && String(url).endsWith("/cancel") && (init as RequestInit | undefined)?.method !== "DELETE");
    await waitFor(() => expect(cancelCallsOf().length).toBe(2), { timeout: 8000 });
    const urls = cancelCallsOf().map(([url]) => String(url)).sort();
    expect(urls[0]).toContain("rr-pane-one");
    expect(urls[1]).toContain("rr-pane-two");
  } finally {
    vi.unstubAllGlobals();
  }
}, 20000);

// CodeRabbit #360 round 3 (r4937342935): EVERY path that minimizes a live
// pane must set its cached-until-new-content mark — the FAB's open, another
// pane's activation, and an explicit Minimize. Reactivating the pane then
// presents retained content as LAST OBSERVED (cached), never live, until a
// NEW live observation arrives; a pane already streaming when minimized
// keeps its mark until its text actually advances (the streaming flag
// alone is not a new observation). ASVS V5.1: content is labeled by who
// vouches for it.
it("IT-CONSOLE-DOCK-018: open and activate set the minimize mark — a streaming pane keeps it until its text advances", async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(streamA2A).mockReset();
  vi.mocked(subscribeRRStatus).mockReset();
  vi.mocked(subscribeRRStatus).mockImplementation(() => new Promise(() => {}));
  let paneStream: Parameters<typeof streamA2A>[1] | undefined;
  const streamEvent = (text: string) => ({
    kind: "status-update",
    taskId: "t1",
    contextId: "ctx-dock-18",
    status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text }] } },
    metadata: { type: "rr_update", rr_id: "rr-dock-18", phase: "Investigating", alert_name: "KubePodCrashLooping" },
  });
  // The agent message TEXT advances only through artifact-update parts —
  // a status-update's message text never lands on the transcript.
  const artifactEvent = (text: string) => ({
    kind: "artifact-update",
    artifact: { parts: [{ kind: "text", text }], metadata: {} },
  });
  vi.mocked(streamA2A).mockImplementation(async (_req, opts) => {
    paneStream = opts;
    opts.onEvent?.(streamEvent("First observation") as unknown as Parameters<NonNullable<Parameters<typeof streamA2A>[1]["onEvent"]>>[0]);
    // No onComplete: the pane keeps streaming for the whole test.
  });

  try {
    renderDock();
    await waitFor(() => expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true"));

    // Pane 1 with live, still-streaming content.
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "first investigation" } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("first investigation"), { timeout: 5000 });
    fireEvent.change(screen.getByRole("textbox", { name: /type your message/i }), { target: { value: "go" } });
    fireEvent.keyDown(screen.getByRole("textbox", { name: /type your message/i }), { key: "Enter", code: "Enter" });
    await waitFor(() => expect(paneStream).toBeDefined(), { timeout: 8000 });

    // The FAB's open implicitly minimizes pane 1 (no explicit Minimize).
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "second investigation" } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("second investigation"), { timeout: 5000 });

    const snippets = () => Array.from(document.querySelectorAll(".kn-dock-entry-snippet"));
    // Reactivating pane 1 presents its UNCHANGED content as cached even
    // though the pane is still streaming.
    fireEvent.click(document.querySelectorAll<HTMLElement>(".kn-dock-entry-main")[0]);
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument(), { timeout: 5000 });
    await waitFor(() => expect(snippets()[0].getAttribute("data-provenance")).toBe("cached"));

    // New live content arrives: the mark clears — back to live provenance.
    act(() => {
      paneStream?.onEvent?.(artifactEvent("Second observation") as unknown as Parameters<NonNullable<Parameters<typeof streamA2A>[1]["onEvent"]>>[0]);
    });
    await waitFor(() => expect(snippets()[0].getAttribute("data-provenance")).toBe("live"));

    // Activating pane 2 minimizes pane 1 via the ACTIVATE path — the mark
    // is set again, so the pane's next reactivation stays cached.
    fireEvent.click(document.querySelectorAll<HTMLElement>(".kn-dock-entry-main")[1]);
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("second investigation"), { timeout: 5000 });
    fireEvent.click(document.querySelectorAll<HTMLElement>(".kn-dock-entry-main")[0]);
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toBeInTheDocument(), { timeout: 5000 });
    await waitFor(() => expect(snippets()[0].getAttribute("data-provenance")).toBe("cached"));
  } finally {
    vi.mocked(streamA2A).mockReset();
    vi.mocked(subscribeRRStatus).mockReset();
    vi.unstubAllGlobals();
  }
}, 20000);

// CodeRabbit #360 round 3 (r4937336265): with ALL panes minimized, closing
// one of several from its focused close button must move focus to a
// REMAINING entry — the roving default points at one, so the FAB branch
// would skip and focus would strand on <body>. WCAG 2.1.1: the strip stays
// keyboard-operable in the all-minimized state.
it("IT-CONSOLE-DOCK-019: closing one of several minimized panes keeps focus on a remaining entry, never <body>", async () => {
  renderDock();
  await waitFor(() => expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true"));
  const open = async (prompt: string) => {
    fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
    fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: prompt } });
    fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue(prompt), { timeout: 5000 });
  };
  await open("first investigation");
  await open("second investigation"); // pane 1 minimized by the open
  // Minimize pane 2 too: NO active pane remains (activeId null).
  fireEvent.click(screen.getByRole("button", { name: /minimize/i }));
  await waitFor(() => expect(document.querySelector(".kn-dock-pane")).toHaveAttribute("data-empty", "true"));
  expect(document.querySelectorAll(".kn-dock-entry")).toHaveLength(2);

  // Close pane 2 from its FOCUSED close affordance.
  const closeButtons = Array.from(document.querySelectorAll<HTMLElement>(".kn-dock-entry-close"));
  closeButtons[1].focus();
  expect(document.activeElement).toBe(closeButtons[1]);
  fireEvent.click(closeButtons[1]);

  // Focus lands on the remaining entry's main button — never <body>.
  await waitFor(() => {
    expect(document.querySelectorAll(".kn-dock-entry").length).toBe(1);
    const remainingMain = document.querySelector<HTMLElement>(".kn-dock-entry-main");
    expect(document.activeElement).toBe(remainingMain);
    expect(document.activeElement).not.toBe(document.body);
  });
  // Round 15 M16 (review 6374708954): the open() helpers' 5s waits need an
  // ENCLOSING test timeout — 20000 belongs here, not on the final waitFor.
}, 20000);

// CodeRabbit #360 round 3 (r4938697289): two opens batched in ONE host
// event each implicitly minimize a DIFFERENT pane (pane-2 minimizes pane-1,
// pane-3 minimizes pane-2) — a single-slot pending mark kept only the last
// one, so reactivating the first pane presented retained content as live.
// Every implicitly minimized pane must carry its cached-until-new-content
// mark. ASVS V5.1 / D10: provenance is per-pane, never last-writer-wins.
it("IT-CONSOLE-DOCK-020: two opens batched in one host event mark BOTH implicitly minimized panes", async () => {
  function BatchProbe() {
    const dock = useInvestigationDock();
    return (
      <button
        type="button"
        data-testid="batch-open"
        onClick={() => { void dock?.openNewPane("second investigation"); void dock?.openNewPane("third investigation"); }}
      >
        batch open
      </button>
    );
  }
  render(
    <InvestigationDockProvider>
      <BatchProbe />
    </InvestigationDockProvider>,
  );
  await waitFor(() => expect(document.querySelector(".kn-dock-overlay")?.getAttribute("data-prepared")).toBe("true"));
  // Pane 1 opens through the FAB first — it becomes the active pane whose
  // mark the batch must not lose.
  fireEvent.click(screen.getByRole("button", { name: /new investigation/i }));
  fireEvent.change(await screen.findByLabelText(/investigation prompt/i), { target: { value: "first investigation" } });
  fireEvent.click(screen.getByRole("button", { name: /start investigation/i }));
  await waitFor(() => expect(screen.getByRole("textbox", { name: /type your message/i })).toHaveValue("first investigation"), { timeout: 5000 });

  // Two opens in ONE host event: both updaters run in the same batch.
  fireEvent.click(screen.getByTestId("batch-open"));
  await waitFor(() => expect(document.querySelectorAll(".kn-dock-entry").length).toBe(3));

  // Reactivating pane-1 and pane-2 in turn: each presents its retained
  // content as cached — the batched second open can no longer erase the
  // first pane's mark.
  const snippets = () => Array.from(document.querySelectorAll(".kn-dock-entry-snippet"));
  fireEvent.click(document.querySelectorAll<HTMLElement>(".kn-dock-entry-main")[0]);
  await waitFor(() => expect(snippets()[0].getAttribute("data-provenance")).toBe("cached"));
  fireEvent.click(document.querySelectorAll<HTMLElement>(".kn-dock-entry-main")[1]);
  await waitFor(() => expect(snippets()[1].getAttribute("data-provenance")).toBe("cached"));
  // CodeRabbit #360 round 5 (r4938944043): same loaded-suite timeout as the
  // DOCK-012/013/018 siblings.
}, 20000);
