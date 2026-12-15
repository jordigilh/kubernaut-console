/**
 * #238 + #358 — IT composition: dock pane lifecycle through the real
 * owner pipeline (ADR-014 supersedes the presenter-swap contract).
 *
 * Pyramid Invariant: this is the wiring-level proof (IT proves wiring).
 * UT proved the gate logic (chat-surface.test) and the surface exposure
 * (KubernautChat.children.test); this file proves the full composition:
 * the shared owner (real ChatContainer, real useChatWithSession) survives
 * the minimize→restore presenter remount — the draft persists, no
 * transport call fires on the move, and exactly one presenter exists
 * at any moment (the dock's active pane; no second chat). The retired
 * presenter-swap-between-slot-and-workspace behavior went with the
 * single-chat page; the workspace now opens a fresh dock pane.
 *
 * FedRAMP/SOC2/ASVS business behavior pinned here: no automatic sends,
 * replays or reconnects on navigation (SOC 2 CC6.1 session discipline /
 * ASVS V4 access control) and the one-owner invariant — no second
 * transport surface to leak through (FedRAMP AC-6).
 */
import { render, screen, fireEvent, act, cleanup, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { KubernautChat } from "./KubernautChat";
import { bindingQualifiesRoute } from "./chat-surface";
import { useInvestigationDock } from "./InvestigationDock";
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
 * #358 (ADR-014 §5): the workspace gate harness — a miniature of the
 * production WorkspaceConversationArea. A qualified, server-verified
 * binding offers "Open investigation in dock" through the dock context;
 * every other combination fails closed to the honest note. The presenter
 * never moves between slot and region — that contract was superseded with
 * the single-chat page.
 */
function WorkspaceGate({ conversation, verified = true }: { conversation?: WorkspaceConversationHost; verified?: boolean }) {
  const dock = useInvestigationDock();
  const binding = conversation?.resolveBinding("rr-1");
  if (verified && bindingQualifiesRoute(binding, "rr-1") && dock) {
    return (
      <button
        type="button"
        data-testid="open-in-dock"
        onClick={() => { void dock.openNewPane("Investigate case rr-1"); }}
      >
        Open investigation in dock
      </button>
    );
  }
  return <p role="note" data-testid="workspace-note">not live-ready</p>;
}

/** Opens a fresh pane through the FAB (the dock's v1 entry point). */
async function openPaneViaFab() {
  fireEvent.click(await screen.findByRole("button", { name: /new investigation/i }));
  fireEvent.click(await screen.findByRole("button", { name: /start investigation/i }));
}

describe("IT-CONSOLE-238-130: dock pane lifecycle keeps the shared owner (F7 / no second chat, ADR-014)", () => {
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

  // Supersedes the chat→workspace presenter-swap draft test: the pane's
  // owner survives the minimize/restore remount, and the moves send
  // nothing (G5 / CC6.1 / ASVS V4: no automatic sends on navigation).
  it("IT-CONSOLE-238-131: the draft survives the minimize→restore pane remount and the moves send nothing", async () => {
    render(
      <KubernautChat authProvider={makeAuthProvider()} config={{ backendUrl: "https://kubernaut.test" } satisfies KubernautConfig}>
        <WorkspaceGate conversation={conversationHost()} />
      </KubernautChat>,
    );

    await openPaneViaFab();
    const composer = await screen.findByLabelText("Type your message");
    await act(async () => {
      fireEvent.change(composer, { target: { value: "draft for case rr-1" } });
    });

    // Exactly one presenter — the dock's active pane (F7: no second chat).
    expect(screen.getAllByLabelText("Type your message")).toHaveLength(1);

    // Minimize → restore: the presenter unmounts and remounts; the OWNER
    // (conversation state, draft) survives by construction.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /minimize/i }));
    });
    expect(screen.queryByLabelText("Type your message")).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /in the active pane/i }));
    });
    const restoredComposer = await screen.findByLabelText("Type your message");
    expect(restoredComposer).toHaveValue("draft for case rr-1");
    expect(screen.getAllByLabelText("Type your message")).toHaveLength(1);
    // Nothing was sent, replayed or reconnected by the moves.
    expect(mockStreamA2A).not.toHaveBeenCalled();
    expect(mockSubscribeStatus).not.toHaveBeenCalled();
  });

  // Supersedes the quiet-presenter-move test: the restore is quiet.
  it("IT-CONSOLE-238-133: the minimize→restore remount is quiet — no scroll anchoring, no focus theft (loop-1 MINOR-6)", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      render(
        <KubernautChat authProvider={makeAuthProvider()} config={{ backendUrl: "https://kubernaut.test" } satisfies KubernautConfig}>
          <WorkspaceGate conversation={conversationHost()} />
        </KubernautChat>,
      );
      await openPaneViaFab();
      const composer = await screen.findByLabelText("Type your message");
      composer.focus();
      await act(async () => {
        fireEvent.change(composer, { target: { value: "typing a question" } });
      });
      expect(document.activeElement).toBe(composer);

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /minimize/i }));
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /in the active pane/i }));
      });
      const restoredComposer = await screen.findByLabelText("Type your message");
      expect(restoredComposer).toHaveValue("typing a question");
      // A presenter remount with no new content fires no programmatic
      // scrolling and steals no focus. CodeRabbit #360 round 3 (finding
      // 1190): minimize moves focus INTO the strip (the minimized pane's
      // entry), never to <body> — and the remounted presenter leaves the
      // operator's focus where the dock put it.
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(document.activeElement).toBeInstanceOf(HTMLElement);
      expect(document.activeElement?.className).toContain("kn-dock-entry-main");
      expect(restoredComposer).not.toHaveFocus();
    } finally {
      delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  // Supersedes the binding-withdrawal swap: the gate dynamics now govern
  // the OPEN AFFORDANCE, and the pane's draft is position-independent.
  it("IT-CONSOLE-238-134: withdrawing the binding closes the open affordance — the pane and its draft are unaffected", async () => {
    const provider = makeAuthProvider();
    const config = { backendUrl: "https://kubernaut.test" } satisfies KubernautConfig;
    const { rerender } = render(
      <KubernautChat authProvider={provider} config={config}>
        <WorkspaceGate conversation={conversationHost()} />
      </KubernautChat>,
    );
    // Qualified binding: the workspace offers the dock entry.
    expect(await screen.findByTestId("open-in-dock")).toBeInTheDocument();

    await openPaneViaFab();
    const composer = await screen.findByLabelText("Type your message");
    await act(async () => {
      fireEvent.change(composer, { target: { value: "draft survives gate dynamics" } });
    });

    // The host withdraws the qualification (session fence, later binding
    // update): the gate closes — honest note, no open affordance — while
    // the docked pane keeps its draft. Same provider/config: a pure gate
    // dynamics change, not a lifecycle transition.
    rerender(
      <KubernautChat authProvider={provider} config={config}>
        <WorkspaceGate />
      </KubernautChat>,
    );
    await waitFor(() => expect(screen.getByTestId("workspace-note")).toBeInTheDocument());
    expect(screen.queryByTestId("open-in-dock")).not.toBeInTheDocument();
    const composerAgain = screen.getByLabelText("Type your message");
    expect(composerAgain).toHaveValue("draft survives gate dynamics");
    expect(screen.getAllByLabelText("Type your message")).toHaveLength(1);
    expect(mockStreamA2A).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-238-132: without a qualified binding the workspace shows the honest note and never opens a pane (gate closed)", async () => {
    render(
      <KubernautChat authProvider={makeAuthProvider()} config={{ backendUrl: "https://kubernaut.test" } satisfies KubernautConfig}>
        <WorkspaceGate />
      </KubernautChat>,
    );

    // The workspace area fails closed: honest note, no open affordance,
    // no pane created anywhere.
    await waitFor(() => expect(screen.getByTestId("workspace-note")).toBeInTheDocument());
    expect(screen.queryByTestId("open-in-dock")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Type your message")).not.toBeInTheDocument();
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
        <WorkspaceGate conversation={conversationHost()} />
      </KubernautChat>,
    );

    await openPaneViaFab();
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

    // The dock stays alive and the qualified workspace still offers the
    // dock entry — the live rrId lineage crashes nothing.
    expect(await screen.findByTestId("open-in-dock")).toBeInTheDocument();
    expect(document.querySelectorAll(".kn-chat").length).toBe(1);
    expect(screen.queryByText(/conversation surface failed/i)).not.toBeInTheDocument();
  });
});
