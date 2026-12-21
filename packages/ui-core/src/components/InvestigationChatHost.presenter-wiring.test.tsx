/**
 * #358 Rev 1 — presenter-WIRING lane cells (post-#377 rebase, #370).
 *
 * These cells run against the REAL ChatContainer owner host through the
 * concrete wiring (`chat-surface-chat-container-wiring.ts`) — the lane the
 * pre-#377 doubles could not cover. The presenter is mocked to crash so the
 * real pane-local boundary is exercised.
 *
 * Control objectives: FedRAMP AC-12 (a presenter failure degrades exactly
 * one pane — sibling sessions keep their controls; availability of the
 * session's owner across a surface failure), WCAG 4.1.3 (status message).
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { streamA2A } from "../lib/a2a-client";
import { subscribeRRStatus } from "../lib/a2a-status-client";
import { callMcpTool } from "../lib/mcp-client";

vi.mock("../lib/a2a-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/a2a-client")>(),
  buildStreamRequest: vi.fn((text: string, contextId?: string) => ({ jsonrpc: "2.0", id: "t", method: "message/stream", params: { message: { text, contextId } } })),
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
import {
  ChatSurfacePanelSeat,
  InvestigationChatHostProvider,
  useInvestigationChatHost,
} from "./InvestigationChatHost";

// Round 18 (delta review): the crash is CONTROLLABLE — the first pane is
// opened while it is enabled (its boundary latches failed), then it is
// disabled so a sibling pane renders normally, proving the failure degrades
// exactly its own pane.
const crashControl = { enabled: false };
vi.mock("./chat-surface-chat-container-wiring", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-surface-chat-container-wiring")>();
  return {
    ...actual,
    chatContainerPresenter: {
      ...actual.chatContainerPresenter,
      Presenter: () => {
        if (crashControl.enabled) throw new Error("presenter render failed");
        // Recover the real presenter as a component (the seam types it as
        // ComponentType; render it, don't call it as a plain function).
        const RealPresenter = actual.chatContainerPresenter.Presenter;
        return <RealPresenter />;
      },
    },
  };
});

import { chatContainerPresenter } from "./chat-surface-chat-container-wiring";

const probe: {
  open?: (prompt: string) => Promise<boolean>;
  close?: (id: string) => void;
  popOut?: (id: string) => void;
  sessions?: () => number;
  first?: () => string;
  second?: () => string;
  streaming?: (index: number) => boolean;
} = {};

function Probe() {
  const host = useInvestigationChatHost();
  React.useEffect(() => {
    probe.open = host?.openSession;
    probe.close = host?.closeSession;
    probe.popOut = host?.popOut;
    probe.sessions = () => host?.sessions.length ?? 0;
    probe.first = () => host?.sessions[0]?.paneId ?? "";
    probe.second = () => host?.sessions[1]?.paneId ?? "";
    probe.streaming = (index: number) => host?.sessions[index]?.streaming ?? false;
  });
  return null;
}

beforeEach(() => {
  localStorage.clear();
  crashControl.enabled = false;
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});

// Round 15 A3 / R16-10 (carried DOCK-023), now against the REAL owner host:
// a presenter crash degrades exactly its pane; the owner stays mounted, the
// sibling session keeps working, and the crashed pane stays closable.
it("IT-CONSOLE-DOCK-023: a presenter crash degrades only its pane against the real owner host", async () => {
  crashControl.enabled = true;
  const tree = (route: string | null) => (
    <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId={route}>
      <main>console screen beneath the surface</main>
      <ChatSurfacePanelSeat />
      <Probe />
    </InvestigationChatHostProvider>
  );
  const view = render(tree(null));
  await waitFor(() => expect(probe.open).toBeDefined());

  await act(async () => { await probe.open!("first investigation"); });
  await waitFor(() => expect(probe.sessions?.()).toBe(1));
  // Present the session (the window), so the crashing presenter mounts.
  act(() => probe.popOut?.(probe.first!()));
  // The crashed presenter renders the REAL PanePresenterBoundary fallback,
  // PORTALED into the visible seat (CodeRabbit #382: the owners container
  // is zero-size and clipped — an in-place fallback would be invisible).
  await waitFor(() => expect(document.querySelector(".kn-chat-popover-body [data-pane-surface-failed]")).not.toBeNull());
  expect(screen.getByText("This conversation surface failed. Reload to retry.")).toBeInTheDocument();
  // The crash never crossed the owner boundary: the console beneath is the
  // same tree (no host remount / no dock-wide reset).
  expect(screen.getByText("console screen beneath the surface")).toBeInTheDocument();

  // A sibling session opens AFTER the crash is disabled and renders its own
  // REAL presenter (a textarea) — the failure degraded exactly one pane.
  crashControl.enabled = false;
  await act(async () => { await probe.open!("second investigation"); });
  await waitFor(() => expect(probe.sessions?.()).toBe(2));
  const secondId = probe.second!();
  // Mount the second session's route: it presents at the panel seat with
  // its own REAL presenter (a composer), while pane 1's boundary stays
  // failed — the failure degraded exactly one pane.
  view.rerender(tree(secondId));
  await waitFor(() => expect(document.querySelector(".kn-chat-panel-seat textarea")).not.toBeNull());
  // R16-10: the failed pane renders NOTHING while inactive (its failed
  // state persists) — the sibling's composer is the only surface, and the
  // fallback is absent from BOTH the seat and the owners container.
  expect(document.querySelectorAll("[data-pane-surface-failed]").length).toBe(0);
  expect(screen.getByText("console screen beneath the surface")).toBeInTheDocument();
  // Leave the route and re-present the crashed pane: its boundary kept the
  // failed state (no retry on reactivation) — the fallback returns.
  view.rerender(tree(null));
  await act(async () => { await Promise.resolve(); });
  act(() => probe.popOut?.(probe.first!()));
  // Re-presented in the WINDOW: the persisted failure portals into the
  // popover body again (no retry — the boundary was never remounted).
  await waitFor(() => expect(document.querySelector(".kn-chat-popover-body [data-pane-surface-failed]")).not.toBeNull());
  // The crashed pane stays closable through the host seam.
  act(() => probe.close?.(probe.first!()));
  await waitFor(() => expect(probe.sessions?.()).toBe(1));
});

// ADR-014 Rev 1 rule 6 (CodeRabbit #382): decision controls render on the
// PANEL, never in the popover — the transcript still renders in both.
it("IT-CONSOLE-POPOVER-043: the popover suppresses decision controls; the panel keeps them", async () => {
  let streamCount = 0;
  vi.mocked(streamA2A).mockImplementation(async (_req: Parameters<typeof streamA2A>[0], opts: Parameters<typeof streamA2A>[1]) => {
    streamCount += 1;
    opts.onEvent?.({
      kind: "artifact-update",
      taskId: `task-${streamCount}`,
      contextId: `ctx-${streamCount}`,
      lastChunk: true,
      artifact: {
        artifactId: `a-${streamCount}`,
        parts: [{
          kind: "data",
          data: {
            rr_id: `rr-mode-${streamCount}`,
            signal_name: "KubePodCrashLooping",
            summary: "Decision required.",
            rca: { severity: "critical", confidence: 0.9, causal_chain: ["s"], target: "demo/app", tool_calls_count: 1, llm_turns: 1, prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            options: [{ workflow_id: "git-revert-v2", name: "git-revert-v2", description: "Revert", risk: "low", recommended: true, parameters: {} }],
          },
          mediaType: "application/json",
        }],
        metadata: { schema: "investigation_summary" },
      },
    } as unknown as Parameters<NonNullable<Parameters<typeof streamA2A>[1]["onEvent"]>>[0]);
    opts.onEvent?.({
      kind: "status-update",
      taskId: `task-${streamCount}`,
      contextId: `ctx-${streamCount}`,
      status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
      metadata: { type: "rr_update", rr_id: `rr-mode-${streamCount}`, phase: "Investigating" },
    } as unknown as Parameters<NonNullable<Parameters<typeof streamA2A>[1]["onEvent"]>>[0]);
    return new Promise(() => {});
  });
  vi.mocked(subscribeRRStatus).mockImplementation(() => new Promise(() => {}));

  const tree = (route: string | null) => (
    <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId={route}>
      <main>console screen beneath the surface</main>
      <ChatSurfacePanelSeat />
      <Probe />
    </InvestigationChatHostProvider>
  );
  const view = render(tree(null));
  await waitFor(() => expect(probe.open).toBeDefined());
  await act(async () => { await probe.open!("mode probe"); });
  const first = probe.first!();

  // POPOVER mount: the transcript renders, the decision controls do not.
  act(() => probe.popOut?.(first));
  await waitFor(() => expect(document.querySelector(".kn-chat-popover-body textarea")).not.toBeNull());
  await act(async () => {
    const input = document.querySelector(".kn-chat-popover-body textarea") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "go" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
  });
  await waitFor(() => expect(screen.getByText("Decision required.")).toBeInTheDocument());
  await waitFor(() => expect(vi.mocked(subscribeRRStatus)).toHaveBeenCalledWith("rr-mode-1", expect.anything()));
  expect(document.querySelector(".kn-chat-popover-body [aria-label^='Execute']")).toBeNull();
  expect(document.querySelector(".kn-chat-popover-body [aria-label='No action needed']")).toBeNull();

  // PANEL mount: the same transcript's decision controls render.
  view.rerender(tree(first));
  await waitFor(() => expect(document.querySelector(".kn-chat-panel-seat [aria-label^='Execute']")).not.toBeNull());
  expect(document.querySelector(".kn-chat-panel-seat textarea")).not.toBeNull();
});

// ADR-014 §3 (carried DOCK-012), now against the REAL owner hosts: one
// pagehide with two ARMED, always-mounted owners dispatches exactly ONE
// keepalive POST per live RR — and an unarmed pane contributes none.
// Control objectives: FedRAMP AU-2/AU-3 (one cancellation record per live
// investigation), AC-12 (browser-abandonment termination).
it("IT-CONSOLE-DOCK-012: one pagehide dispatches one cancellation POST per armed owner", async () => {
  let streamCount = 0;
  vi.mocked(streamA2A).mockImplementation(async (_req: Parameters<typeof streamA2A>[0], opts: Parameters<typeof streamA2A>[1]) => {
    streamCount += 1;
    opts.onEvent?.({
      kind: "status-update",
      taskId: `task-${streamCount}`,
      contextId: `ctx-${streamCount}`,
      status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] } },
      metadata: { type: "rr_update", rr_id: `rr-pane-${streamCount}`, phase: "Investigating", alert_name: "KubePodCrashLooping" },
    } as unknown as Parameters<NonNullable<Parameters<typeof streamA2A>[1]["onEvent"]>>[0]);
    return new Promise(() => {}); // the stream stays open (live)
  });
  vi.mocked(subscribeRRStatus).mockImplementation(() => new Promise(() => {}));
  vi.mocked(callMcpTool).mockResolvedValue({ error: { code: -1, message: "unexpected" } } as never);
  const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);

  const tree = (route: string | null) => (
    <InvestigationChatHostProvider presenter={chatContainerPresenter} mountedRouteSessionId={route}>
      <main>console screen beneath the surface</main>
      <ChatSurfacePanelSeat />
      <Probe />
    </InvestigationChatHostProvider>
  );
  const view = render(tree(null));
  await waitFor(() => expect(probe.open).toBeDefined());

  // Pane 1: opened, presented at its route, investigation armed.
  await act(async () => { await probe.open!("first investigation"); });
  const first = probe.first!();
  view.rerender(tree(first));
  await waitFor(() => expect(document.querySelector(".kn-chat-panel-seat textarea")).not.toBeNull());
  const seatInput = () => document.querySelector(".kn-chat-panel-seat textarea") as HTMLTextAreaElement;
  await act(async () => {
    fireEvent.change(seatInput(), { target: { value: "go" } });
    fireEvent.keyDown(seatInput(), { key: "Enter", code: "Enter" });
  });
  await waitFor(() => expect(vi.mocked(subscribeRRStatus)).toHaveBeenCalledWith("rr-pane-1", expect.anything()));
  // The owner's streaming state must reach the host (the liveness test the
  // navigate-away pop consumes) before the route switches.
  await waitFor(() => expect(probe.streaming?.(0)).toBe(true));

  // Pane 2: opened and presented at its route. Pane 1's OWNER stays mounted
  // (always-mounted owners are the carried property — presentation is
  // irrelevant to arming); an unarmed third pane must contribute nothing.
  await act(async () => { await probe.open!("second investigation"); });
  const second = probe.second!();
  view.rerender(tree(second));
  await waitFor(() => expect(document.querySelector(".kn-chat-panel-seat textarea")).not.toBeNull());
  await act(async () => {
    fireEvent.change(seatInput(), { target: { value: "go" } });
    fireEvent.keyDown(seatInput(), { key: "Enter", code: "Enter" });
  });
  await waitFor(() => expect(vi.mocked(subscribeRRStatus)).toHaveBeenCalledWith("rr-pane-2", expect.anything()));
  await act(async () => { await probe.open!("unarmed third investigation"); });

  // ONE pagehide → exactly one keepalive POST per armed RR, none for the
  // unarmed pane.
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  const cancelUrls = () => fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.includes("/api/v1/console/investigations/") && url.endsWith("/cancel"));
  await waitFor(() => expect(cancelUrls().length).toBe(2));
  expect(cancelUrls().some((u) => u.includes("rr-pane-1"))).toBe(true);
  expect(cancelUrls().some((u) => u.includes("rr-pane-2"))).toBe(true);
  expect(cancelUrls().some((u) => u.includes("rr-pane-3"))).toBe(false);
  vi.unstubAllGlobals();
});
