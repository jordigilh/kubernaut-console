/**
 * #238 + #358 Rev 1 — IT composition: panel/popover session lifecycle
 * through the real owner pipeline (ADR-014 Rev 1 supersedes the
 * presenter-swap contract; #373 cutover, plan v6).
 *
 * Pyramid Invariant: this is the wiring-level proof (IT proves wiring).
 * UT proved the gate logic (chat-surface.test) and the surface exposure
 * (KubernautChat.children.test); this file proves the full composition:
 * the always-mounted owner (real ChatContainer, real useChatWithSession)
 * survives the un-present → re-present presenter remount — the draft
 * persists, no transport call fires on the move, and exactly one presenter
 * exists at any moment (the panel seat XOR the popover; rule 7). The
 * retired presenter-swap-between-slot-and-workspace behavior went with
 * the single-chat page; the workspace now opens a fresh session through
 * useInvestigationChatHost.
 *
 * FedRAMP/SOC2/ASVS business behavior pinned here: no automatic sends,
 * replays or reconnects on navigation (SOC 2 CC6.1 session discipline /
 * ASVS V4 access control) and the one-owner invariant — no second
 * transport surface to leak through (FedRAMP AC-6).
 */
import { render, screen, fireEvent, act, cleanup, waitFor } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { KubernautChat } from "./KubernautChat";
import { bindingQualifiesRoute } from "./chat-surface";
import { ChatSurfacePanelSeat, useInvestigationChatHost } from "./InvestigationChatHost";
import { useInvestigationRouteBridge } from "./chat-surface-route-bridge";
import type { QualifiedConversationBinding, WorkspaceConversationHost } from "./chat-surface";
import type { KubernautAuthProvider, KubernautUser } from "../providers/auth";
import type { KubernautConfig } from "../providers/config";
import { streamA2A } from "../lib/a2a-client";
import { subscribeRRStatus } from "../lib/a2a-status-client";

vi.mock("../lib/a2a-client", () => ({
  buildStreamRequest: vi.fn((_text: string) => ({
    task: { message: { role: "user", parts: [{ kind: "text", text: _text }] } },
  })),
  streamA2A: vi.fn(),
}));

vi.mock("../lib/a2a-status-client", () => ({
  subscribeRRStatus: vi.fn(async () => {}),
}));

const mockStreamA2A = vi.mocked(streamA2A);
const mockSubscribeStatus = vi.mocked(subscribeRRStatus);

beforeAll(() => {
  Element.prototype.scrollTo = vi.fn();
});

function makeAuthProvider(): KubernautAuthProvider {
  return {
    getToken: vi.fn().mockResolvedValue("token"),
    getUser: vi.fn().mockResolvedValue({
      name: "Jane Doe",
      email: "jane@example.com",
      initials: "JD",
      principalKey: "test:jane",
    } satisfies KubernautUser),
  };
}

const conversationHost = (): WorkspaceConversationHost => ({
  resolveBinding: (rrId): QualifiedConversationBinding => ({
    rrId,
    scope: { source: "https://af", principal: "issuer|subject", session: "session-1", driver: "driver-1" },
  }),
});

/**
 * #373 cutover (plan v6): a miniature of the production composition — the
 * console reports its mounted workspace route through the route bridge
 * (exactly as ConsoleApp does), renders the panel seat plus the workspace
 * open affordance, and carries the Investigations-list "New investigation"
 * entry (ADR-014 Rev 1 rule 1). A qualified, server-verified binding offers
 * "Open investigation in panel" through the host seam; every other
 * combination fails closed to the honest note.
 */
function ConsoleHarness({
  conversation,
  verified = true,
  mountedRoute = "rr-1",
}: {
  conversation?: WorkspaceConversationHost;
  verified?: boolean;
  mountedRoute?: string | null;
}) {
  const bridge = useInvestigationRouteBridge();
  const host = useInvestigationChatHost();
  const binding = conversation?.resolveBinding("rr-1");
  // Mirrors ConsoleApp's final-render focus effect: after a route change,
  // focus moves to the route container — never left on <body> (the
  // production owner of post-navigation focus; the host never steals it).
  const routeRef = useRef<HTMLElement>(null);
  const previousRoute = useRef<string | null>(null);
  useEffect(() => {
    bridge?.reportMountedInvestigation(mountedRoute);
    if (previousRoute.current !== mountedRoute) {
      previousRoute.current = mountedRoute;
      routeRef.current?.focus({ preventScroll: true });
    }
  }, [bridge, mountedRoute]);
  return (
    <main ref={routeRef} tabIndex={-1}>
      {/* The Investigations-list entry (rule 1). */}
      {host && (
        <button
          type="button"
          data-testid="new-investigation"
          onClick={() => { void host.openSession(""); }}
        >
          New investigation
        </button>
      )}
      {verified && bindingQualifiesRoute(binding, "rr-1") && host ? (
        <>
          <ChatSurfacePanelSeat />
          <button
            type="button"
            data-testid="open-in-panel"
            onClick={() => { void host.openSession("Investigate case rr-1"); }}
          >
            Open investigation in panel
          </button>
        </>
      ) : (
        <p role="note" data-testid="workspace-note">not live-ready</p>
      )}
    </main>
  );
}

describe("IT-CONSOLE-238-130: panel/popover session lifecycle keeps the shared owner (F7 / no second chat, ADR-014 Rev 1)", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    mockStreamA2A.mockReset();
    mockSubscribeStatus.mockReset();
    mockSubscribeStatus.mockImplementation(async () => {});
    Element.prototype.scrollTo = vi.fn();
    Element.prototype.scrollIntoView = vi.fn();
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  // Supersedes the chat→workspace presenter-swap draft test: the session's
  // owner survives the un-present → re-present presenter remount, and the
  // moves send nothing (G5 / CC6.1 / ASVS V4: no automatic sends on
  // navigation).
  it("IT-CONSOLE-238-131: the draft survives the navigate-away→back presenter remount and the moves send nothing", async () => {
    const provider = makeAuthProvider();
    const config = { backendUrl: "https://kubernaut.test" } satisfies KubernautConfig;
    const { rerender } = render(
      <KubernautChat authProvider={provider} config={config}>
        <ConsoleHarness conversation={conversationHost()} mountedRoute="rr-1" />
      </KubernautChat>,
    );

    // Open from the workspace: pendingRouteAttach presents the session in
    // the panel seat immediately (before any rrId resolves).
    const openButton = await screen.findByTestId("open-in-panel");
    await act(async () => {
      fireEvent.click(openButton);
    });
    const composer = await screen.findByLabelText("Type your message");
    await act(async () => {
      fireEvent.change(composer, { target: { value: "draft for case rr-1" } });
    });

    // Exactly one presenter — the panel seat (F7: no second chat).
    expect(screen.getAllByLabelText("Type your message")).toHaveLength(1);

    // Navigate away → back: the presenter unmounts and remounts; the OWNER
    // (conversation state, draft) survives by construction.
    rerender(
      <KubernautChat authProvider={provider} config={config}>
        <ConsoleHarness conversation={conversationHost()} mountedRoute={null} />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.queryByLabelText("Type your message")).not.toBeInTheDocument());
    rerender(
      <KubernautChat authProvider={provider} config={config}>
        <ConsoleHarness conversation={conversationHost()} mountedRoute="rr-1" />
      </KubernautChat>,
    );
    const restoredComposer = await screen.findByLabelText("Type your message");
    expect(restoredComposer).toHaveValue("draft for case rr-1");
    expect(screen.getAllByLabelText("Type your message")).toHaveLength(1);
    // Nothing was sent, replayed or reconnected by the moves.
    expect(mockStreamA2A).not.toHaveBeenCalled();
    expect(mockSubscribeStatus).not.toHaveBeenCalled();
  });

  // Supersedes the quiet-presenter-move test: the re-present is quiet.
  it("IT-CONSOLE-238-133: the navigate-away→back remount is quiet — no scroll anchoring, no focus theft (loop-1 MINOR-6)", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const provider = makeAuthProvider();
      const config = { backendUrl: "https://kubernaut.test" } satisfies KubernautConfig;
      const { rerender } = render(
        <KubernautChat authProvider={provider} config={config}>
          <ConsoleHarness conversation={conversationHost()} mountedRoute="rr-1" />
        </KubernautChat>,
      );
      const openButton = await screen.findByTestId("open-in-panel");
      await act(async () => {
        fireEvent.click(openButton);
      });
      const composer = await screen.findByLabelText("Type your message");
      composer.focus();
      await act(async () => {
        fireEvent.change(composer, { target: { value: "typing a question" } });
      });
      expect(document.activeElement).toBe(composer);

      rerender(
        <KubernautChat authProvider={provider} config={config}>
          <ConsoleHarness conversation={conversationHost()} mountedRoute={null} />
        </KubernautChat>,
      );
      rerender(
        <KubernautChat authProvider={provider} config={config}>
          <ConsoleHarness conversation={conversationHost()} mountedRoute="rr-1" />
        </KubernautChat>,
      );
      const restoredComposer = await screen.findByLabelText("Type your message");
      expect(restoredComposer).toHaveValue("typing a question");
      // A presenter remount with no new content fires no programmatic
      // scrolling and never leaves focus on <body> (CodeRabbit #360 round
      // 3 finding 119, carried): the operator's focus stays where the
      // console put it — never a body stall, never a steal.
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(document.activeElement).toBeInstanceOf(HTMLElement);
      expect(document.activeElement).not.toBe(document.body);
      expect(restoredComposer).not.toHaveFocus();
    } finally {
      delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  // Supersedes the binding-withdrawal swap: the gate dynamics now govern
  // the OPEN AFFORDANCE, and the session's draft is position-independent.
  it("IT-CONSOLE-238-134: withdrawing the binding closes the open affordance — the session's draft survives the gate dynamics", async () => {
    const provider = makeAuthProvider();
    const config = { backendUrl: "https://kubernaut.test" } satisfies KubernautConfig;
    const { rerender } = render(
      <KubernautChat authProvider={provider} config={config}>
        <ConsoleHarness conversation={conversationHost()} mountedRoute="rr-1" />
      </KubernautChat>,
    );
    // Qualified binding: the workspace offers the panel entry.
    expect(await screen.findByTestId("open-in-panel")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId("open-in-panel"));
    });
    const composer = await screen.findByLabelText("Type your message");
    await act(async () => {
      fireEvent.change(composer, { target: { value: "draft survives gate dynamics" } });
    });

    // The host withdraws the qualification (session fence, later binding
    // update): the gate closes — honest note, no open affordance, no seat
    // — while the session's owner keeps its draft. Same provider/config:
    // a pure gate dynamics change, not a lifecycle transition.
    rerender(
      <KubernautChat authProvider={provider} config={config}>
        <ConsoleHarness mountedRoute="rr-1" />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("workspace-note")).toBeInTheDocument());
    expect(screen.queryByTestId("open-in-panel")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Type your message")).not.toBeInTheDocument();
    // Re-qualify: the seat returns and the presenter shows the SAME draft —
    // the owner never lost state.
    rerender(
      <KubernautChat authProvider={provider} config={config}>
        <ConsoleHarness conversation={conversationHost()} mountedRoute="rr-1" />
      </KubernautChat>,
    );
    const composerAgain = await screen.findByLabelText("Type your message");
    expect(composerAgain).toHaveValue("draft survives gate dynamics");
    expect(screen.getAllByLabelText("Type your message")).toHaveLength(1);
    expect(mockStreamA2A).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-238-132: without a qualified binding the workspace shows the honest note and never opens a session (gate closed)", async () => {
    render(
      <KubernautChat authProvider={makeAuthProvider()} config={{ backendUrl: "https://kubernaut.test" } satisfies KubernautConfig}>
        <ConsoleHarness mountedRoute="rr-1" />
      </KubernautChat>,
    );

    // The workspace area fails closed: honest note, no open affordance,
    // no session created anywhere. The list entry still opens (rule 1) —
    // into the popover, never over the mounted route (rule 7).
    await waitFor(() => expect(screen.getByTestId("workspace-note")).toBeInTheDocument());
    expect(screen.queryByTestId("open-in-panel")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Type your message")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockStreamA2A).not.toHaveBeenCalled();
  });
});

describe("IT-CONSOLE-238-160: populated transcripts through the real pipeline (lineage regression)", () => {
  const originalFetch = globalThis.fetch;

  beforeAll(() => {
    // A real RCA presentation anchors via scrollIntoView, which jsdom does
    // not implement (same stub the sibling integration suites use).
    Element.prototype.scrollTo = vi.fn();
    Element.prototype.scrollIntoView = vi.fn();
  });

  beforeEach(() => {
    sessionStorage.clear();
    mockStreamA2A.mockReset();
    mockSubscribeStatus.mockReset();
    mockSubscribeStatus.mockImplementation(async () => {});
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  it("IT-CONSOLE-238-161: a real rrId-bearing response keeps the owner and the presenter alive — the lineage snapshot never crashes the surface (CI regression: owner.isLiveRrId)", async () => {
    // Regression shape found by CI (standalone lane): once a real stream
    // delivers an agent message that carries an rrId, the snapshot hook
    // filters the transcript through the owner's live-rrId provenance. In
    // jsdom the empty-conversation suites never armed this path; this test
    // streams a REAL investigation_summary artifact through the mock
    // transport so the lineage computation runs against populated state.
    mockStreamA2A.mockImplementation(async (_req, opts) => {
      opts.onEvent({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "inv-summary-1",
          parts: [{
            kind: "data",
            data: {
              session_id: "sess-001",
              rr_id: "rr-1",
              summary: "ConfigMap contains invalid directive",
              rca: {
                severity: "critical",
                confidence: 0.95,
                target: "ConfigMap/app-config",
                causal_chain: ["Bad config"],
                tool_calls_count: 5,
                llm_turns: 3,
              },
              options: [],
            },
            mediaType: "application/json",
          }],
          metadata: { schema: "investigation_summary" },
        },
        lastChunk: true,
        append: false,
      });
      opts.onComplete?.();
    });

    const provider = makeAuthProvider();
    const config = { backendUrl: "https://kubernaut.test" } satisfies KubernautConfig;
    render(
      <KubernautChat authProvider={provider} config={config}>
        <ConsoleHarness conversation={conversationHost()} mountedRoute="rr-1" />
      </KubernautChat>,
    );

    const openButton = await screen.findByTestId("open-in-panel");
    await act(async () => {
      fireEvent.click(openButton);
    });
    const composer = await screen.findByLabelText("Type your message");
    await act(async () => {
      fireEvent.change(composer, { target: { value: "Investigate this alert" } });
      fireEvent.keyDown(composer, { key: "Enter", code: "Enter" });
    });
    await waitFor(() => expect(mockStreamA2A).toHaveBeenCalled());
    // The rrId-bearing transcript rendered — no owner-layer crash, no
    // degraded surface fallback, the presenter stayed alive.
    expect(await screen.findByText(/ConfigMap contains invalid directive/)).toBeVisible();
    expect(screen.queryByText(/conversation surface failed/i)).not.toBeInTheDocument();

    // The surface stays alive and the qualified workspace still offers the
    // panel entry — the live rrId lineage crashes nothing. Exactly one
    // presenter exists (rule 7).
    expect(await screen.findByTestId("open-in-panel")).toBeInTheDocument();
    expect(screen.getAllByLabelText("Type your message")).toHaveLength(1);
    expect(screen.queryByText(/conversation surface failed/i)).not.toBeInTheDocument();
  });
});
