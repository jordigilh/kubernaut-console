/**
 * #238 — IT composition: presenter swap between the /chat slot and the
 * workspace conversation region, real owner pipeline.
 *
 * Pyramid Invariant: this is the wiring-level proof (IT proves wiring).
 * UT proved the gate logic (chat-surface.test) and the surface exposure
 * (KubernautChat.children.test); this file proves the full composition:
 * the shared owner (real ChatContainer, real useChatWithSession) survives
 * the presenter moving between two mount positions — the draft persists,
 * no transport call fires on the move, and exactly one presenter exists
 * at any moment (F7: only the presenter is route-scoped; no second chat).
 *
 * FedRAMP/SOC2/ASVS business behavior pinned here: no automatic sends,
 * replays or reconnects on navigation (SOC 2 CC6.1 session discipline /
 * ASVS V4 access control) and the one-owner invariant — no second
 * transport surface to leak through (FedRAMP AC-6).
 */
import { render, screen, fireEvent, act, cleanup, waitFor } from "@testing-library/react";
import { useContext, useEffect, useState } from "react";
import { KubernautChat } from "./KubernautChat";
import { ChatSurfaceContext, slotSuppressesPresenter, workspacePresentsConversation } from "./chat-surface";
import type { ChatSurfaceValue, QualifiedConversationBinding, WorkspaceConversationHost } from "./chat-surface";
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
 * The slot half of the #238 production contract (ConsoleApp's own logic,
 * miniaturized): a non-ready phase renders the chat's D9 surface; the
 * ready presenter renders unless the read-free superset predicate says
 * the workspace region presents the conversation instead. Every render
 * also records the current surface-context value — the identity probe
 * the tests use to prove ONE owner survived (review MINOR-4: owner
 * identity, never class-name counts).
 */
let lastObservedSurface: ChatSurfaceValue | null | undefined;
function observedSurfaceValue(): ChatSurfaceValue | null | undefined {
  return lastObservedSurface;
}

function SurfaceSlot({ rrId, conversation }: { rrId: string; conversation?: WorkspaceConversationHost }) {
  const surface = useContext(ChatSurfaceContext) as ChatSurfaceValue | null;
  // Record the probe in an effect, not during render (purity rule).
  useEffect(() => {
    lastObservedSurface = surface;
  }, [surface]);
  if (!surface) return null;
  const binding = conversation?.resolveBinding(rrId);
  if (slotSuppressesPresenter({ rrId, surface, binding })) return null;
  if (surface.phase === "ready" && surface.Presenter) {
    const Presenter = surface.Presenter;
    return <Presenter />;
  }
  return <surface.Surface phase={surface.phase} error={surface.error} onRetry={surface.retry} />;
}

/**
 * A miniature of the host composition: the page flips between a /chat
 * screen (slot presents) and the workspace screen (region presents for a
 * qualified binding) — the same two positions the production ConsoleApp
 * renders, without importing the standalone shell into ui-core.
 */
/**
 * The region half of the #238 production contract (WorkspaceView's own
 * decision): the presenter mounts here when the surface is ready; the
 * verified/binding conditions are WorkspaceView's — mirrored by the
 * conversation prop this harness feeds through the slot.
 */
function SurfaceRegion({ rrId, conversation }: { rrId: string; conversation?: WorkspaceConversationHost }) {
  const surface = useContext(ChatSurfaceContext) as ChatSurfaceValue | null;
  const binding = conversation?.resolveBinding(rrId);
  // WorkspaceView's own decision (the harness stands in for a verified
  // relationship read): the presenter mounts only through the full
  // predicate — never in addition to the slot.
  if (!workspacePresentsConversation({ rrId, verified: true, surface, binding })) return null;
  const Presenter = surface!.Presenter!;
  return <Presenter />;
}

function SwapHarness({ conversation }: { conversation?: WorkspaceConversationHost }) {
  const [page, setPage] = useState<"chat" | "workspace">("chat");
  // The production slot resolves a binding ONLY on the workspace route
  // (ConsoleApp's workspaceRrId is undefined everywhere else).
  const rrId = page === "workspace" ? "rr-1" : undefined;
  return (
    <div>
      <div className="kn-console-chat" hidden={page === "chat" ? undefined : true}>
        <SurfaceSlot rrId={rrId} conversation={conversation} />
      </div>
      {page === "chat" ? (
        <button type="button" data-testid="to-workspace" onClick={() => setPage("workspace")}>to workspace</button>
      ) : (
        <div className="kn-inv-workspace-view" data-workspace-verified="true">
          <div className="kn-inv-workspace-conversation" data-conversation-live="true">
            <SurfaceRegion rrId={rrId!} conversation={conversation} />
          </div>
          <button type="button" data-testid="to-chat" onClick={() => setPage("chat")}>to chat</button>
        </div>
      )}
      <p>{page === "chat" ? "On the chat screen" : "On the workspace screen"}</p>
    </div>
  );
}

describe("IT-CONSOLE-238-130: presenter swap across the slot and the workspace region keeps the shared owner (F7 / no second chat)", () => {
  const originalFetch = globalThis.fetch;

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

  it("IT-CONSOLE-238-131: the draft survives the chat→workspace→chat presenter swap and the move sends nothing", async () => {
    render(
      <KubernautChat authProvider={makeAuthProvider()} config={{ backendUrl: "https://kubernaut.test" } satisfies KubernautConfig}>
        <SwapHarness conversation={conversationHost()} />
      </KubernautChat>,
    );

    // Ready: the real composer renders in the slot.
    const composer = await screen.findByLabelText("Type your message");
    await act(async () => {
      fireEvent.change(composer, { target: { value: "draft for case rr-1" } });
    });

    // Owner/surface identity is what proves no second owner mounted (review
    // MINOR-4: never class-name counts). Probe the surface context value
    // before and after every swap: the SAME context value must keep
    // reaching the consumer — one owner, one surface, positions aside.
    const identityBefore = observedSurfaceValue();
    expect(identityBefore).toBeDefined();

    // /chat → workspace: the slot suppresses, the region presents. The
    // presenter moved; the OWNER — conversation state, draft, client —
    // did not.
    await act(async () => {
      fireEvent.click(screen.getByTestId("to-workspace"));
    });
    const regionComposer = await screen.findByLabelText("Type your message");
    expect(regionComposer).toHaveValue("draft for case rr-1");
    // exactly one presenter anywhere (F7: no second chat instance) —
    // asserted through the one live composer, not a class-name count.
    expect(screen.getAllByLabelText("Type your message")).toHaveLength(1);
    expect(observedSurfaceValue()).toBe(identityBefore);
    expect(screen.getByText("On the workspace screen")).toBeInTheDocument();

    // and back: nothing was sent, replayed or reconnected by the moves
    // (no automatic sends on navigation — G5 / CC6.1 / ASVS V4).
    await act(async () => {
      fireEvent.click(screen.getByTestId("to-chat"));
    });
    const backComposer = await screen.findByLabelText("Type your message");
    expect(backComposer).toHaveValue("draft for case rr-1");
    expect(observedSurfaceValue()).toBe(identityBefore);
    expect(mockStreamA2A).not.toHaveBeenCalled();
    expect(mockSubscribeStatus).not.toHaveBeenCalled();
    expect(screen.getAllByLabelText("Type your message")).toHaveLength(1);
  });

  it("IT-CONSOLE-238-133: the presenter move is quiet — no scroll anchoring, no focus theft (loop-1 MINOR-6)", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      render(
        <KubernautChat authProvider={makeAuthProvider()} config={{ backendUrl: "https://kubernaut.test" } satisfies KubernautConfig}>
          <SwapHarness conversation={conversationHost()} />
        </KubernautChat>,
      );
      const composer = await screen.findByLabelText("Type your message");
      // The user is mid-composition with focus in the composer.
      composer.focus();
      await act(async () => {
        fireEvent.change(composer, { target: { value: "typing a question" } });
      });
      expect(document.activeElement).toBe(composer);

      await act(async () => {
        fireEvent.click(screen.getByTestId("to-workspace"));
      });
      const regionComposer = await screen.findByLabelText("Type your message");
      expect(regionComposer).toHaveValue("typing a question");
      // The RCA-less quiet move is what this pins: a presenter remount with
      // no new content fires no programmatic scrolling and steals no focus.
      // (The RCA-present re-anchor case — previousRcaMessageIdRef reset on
      // remount re-arming shouldAnchorToNewRca — is NOT provable under the
      // current transport mock, which delivers no RCA-bearing agent
      // messages; recorded as an honest bound, not as covered.)
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(document.body);
      expect(regionComposer).not.toHaveFocus();
    } finally {
      delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("IT-CONSOLE-238-134: withdrawing the binding mid-visit closes the gate and returns the presenter to the slot — the draft still survives", async () => {
    const provider = makeAuthProvider();
    const config = { backendUrl: "https://kubernaut.test" } satisfies KubernautConfig;
    const { rerender } = render(
      <KubernautChat authProvider={provider} config={config}>
        <SwapHarness conversation={conversationHost()} />
      </KubernautChat>,
    );
    const composer = await screen.findByLabelText("Type your message");
    await act(async () => {
      fireEvent.change(composer, { target: { value: "draft survives gate dynamics" } });
      fireEvent.click(screen.getByTestId("to-workspace"));
    });
    const regionComposer = await screen.findByLabelText("Type your message");
    expect(regionComposer).toHaveValue("draft survives gate dynamics");
    // Presented in the region.
    expect(regionComposer.closest(".kn-inv-workspace-conversation")).not.toBeNull();

    // The host withdraws the qualification (session fence, later binding
    // update): the gate closes and the presenter falls back to the slot —
    // one presenter, never two, never zero+two, and the draft follows the
    // owner, not the position. Same provider/config: this is a pure gate
    // dynamics change, not a lifecycle transition.
    rerender(
      <KubernautChat authProvider={provider} config={config}>
        <SwapHarness />
      </KubernautChat>,
    );
    const composerAgain = await screen.findByLabelText("Type your message");
    expect(composerAgain).toHaveValue("draft survives gate dynamics");
    expect(composerAgain.closest(".kn-inv-workspace-conversation")).toBeNull();
    expect(screen.getAllByLabelText("Type your message")).toHaveLength(1);
    expect(mockStreamA2A).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-238-132: without a qualified binding the workspace keeps the presenter in the slot (gate closed — honest landing today)", async () => {
    render(
      <KubernautChat authProvider={makeAuthProvider()} config={{ backendUrl: "https://kubernaut.test" } satisfies KubernautConfig}>
        <SwapHarness />
      </KubernautChat>,
    );

    // Ready in the slot.
    await screen.findByLabelText("Type your message");

    // Navigate to the "workspace" screen without a binding contract: the
    // superset predicate does not suppress, so the slot keeps presenting
    // — the conversation did NOT move into the workspace (today's honest
    // runtime: no qualified scope source exists anywhere).
    await act(async () => {
      fireEvent.click(screen.getByTestId("to-workspace"));
    });
    expect(screen.getByText("On the workspace screen")).toBeInTheDocument();
    const composer = screen.getByLabelText("Type your message");
    expect(composer.closest(".kn-inv-workspace-conversation")).toBeNull();
    expect(document.querySelectorAll(".kn-chat").length).toBe(1);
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
    const conversation: WorkspaceConversationHost = {
      resolveBinding: (rrId): QualifiedConversationBinding => ({
        rrId,
        scope: { source: "https://af", principal: "issuer|subject", session: "session-1", driver: "driver-1" },
      }),
    };
    render(
      <KubernautChat authProvider={provider} config={config}>
        <SwapHarness conversation={conversation} />
      </KubernautChat>,
    );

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

    // The live conversation now belongs to rr-1: the workspace region for
    // rr-1 still presents it (single-case lineage under the binding)…
    await act(async () => {
      fireEvent.click(screen.getByTestId("to-workspace"));
    });
    const regionComposer = await screen.findByLabelText("Type your message");
    expect(regionComposer).toHaveValue("");
    expect(document.querySelectorAll('[data-testid="conversation-in-region"], .kn-inv-workspace-conversation .kn-input-field').length).toBeGreaterThan(0);
    expect(screen.queryByText(/conversation surface failed/i)).not.toBeInTheDocument();
  });
});
