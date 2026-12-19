// Business-level regression test for the #167 D11 derivation race, found by
// CodeRabbit/CI on PR #243 (UT-CONSOLE-167-010 flake).
//
// Control objective (D9/D11 session isolation): a same-principal session
// rotation must remove the outgoing session's own persisted conversation
// snapshot — even when the rotation notification arrives before the
// outgoing scope's history-key derivation has settled. The pre-derivation
// is async (WebCrypto), so the rotation can win the race; the cleanup must
// ride the pending derivation instead of silently skipping the removal
// (no orphaned prior-session conversation data; FedRAMP AC-2(3)/SOC2
// CC6.1 session isolation).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import React, { useContext } from "react";
import { AuthContext } from "../providers/auth";
import { ConfigContext } from "../providers/config";
import type { KubernautAuthProvider, KubernautUser } from "../providers/auth";
import type { KubernautConfig } from "../providers/config";
import type { ChatHistoryScopeKeys } from "../lib/chat-history-store";

vi.mock("./ChatContainer", () => {
  function MockChatPresenter() {
    const auth = useContext(AuthContext);
    const config = useContext(ConfigContext);
    return React.createElement("div", { "data-testid": "chat-container" },
      React.createElement("span", { "data-testid": "ctx-user" }, auth?.user?.name ?? "none"),
      React.createElement("span", { "data-testid": "ctx-backend-url" }, config?.backendUrl ?? "none"),
    );
  }
  return {
    ChatContainer: MockChatPresenter,
    ChatPresenter: MockChatPresenter,
    PageLifetimeChatOwnerProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
    ScopedChatOwnerProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
    // #373 cutover: the presenter-seam stubs chat-surface-chat-container-wiring needs.
    PaneChatOwnerHost: ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children ?? null),
    useChatConversationSnapshot: () => undefined,
  };
});

// #358 (ADR-014): the dock is the chat surface; this suite pins the
// lifecycle derivation race, not dock internals.
vi.mock("./InvestigationChatHost", async () => {
  const React = await import("react");
  return {
    InvestigationChatHostProvider: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("div", { "data-testid": "chat-surface-host" }, children ?? null),
    useInvestigationChatHost: () => null,
    ChatSurfacePanelSeat: () => React.createElement("div", { "data-testid": "panel-seat" }),
  };
});

// Gate the component's pre-derivation on demand: with `gateNext` set, the
// next deriveChatHistoryScopeKeys call holds its (already computed) result
// until the test releases it — deterministically reproducing the rotation
// racing the derivation. Everything else passes through unchanged.
const derivationGate: { gateNext: boolean; release?: () => void } = { gateNext: false };
/**
 * CodeRabbit #360 round 3 (r4936565473): counts pre-derivations that fully
 * SETTLED — a deterministic signal that the s1 lifecycle's keys are
 * available before a rotation (the immediate removeOwnDrawers path).
 */
let scopeDerivationsSettled = 0;
vi.mock("../lib/chat-history-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/chat-history-store")>();
  return {
    ...actual,
    deriveChatHistoryScopeKeys: async (scope: Parameters<typeof actual.deriveChatHistoryScopeKeys>[0]): Promise<ChatHistoryScopeKeys | null> => {
      const keys = await actual.deriveChatHistoryScopeKeys(scope);
      if (derivationGate.gateNext) {
        derivationGate.gateNext = false;
        await new Promise<void>((resolve) => { derivationGate.release = resolve; });
      }
      scopeDerivationsSettled += 1;
      return keys;
    },
  };
});

import { KubernautChat } from "./KubernautChat";
import { deriveChatHistoryKeys } from "../lib/chat-history-store";

class TestBroadcastChannel {
  static instances: TestBroadcastChannel[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(readonly name: string) { TestBroadcastChannel.instances.push(this); }
  postMessage(_message: unknown): void {}
  close(): void {}
  emit(data: unknown): void { this.onmessage?.({ data } as MessageEvent); }
}

async function activeAuthChannel(): Promise<TestBroadcastChannel> {
  let channel: TestBroadcastChannel | undefined;
  await waitFor(() => {
    channel = TestBroadcastChannel.instances.find((candidate) => candidate.onmessage);
    expect(channel).toBeDefined();
  });
  return channel!;
}

function userWith(session: string | undefined): KubernautUser {
  return { name: "Jane Doe", email: "jane@example.com", initials: "JD", principalKey: "test:jane", ...(session ? { authSession: session } : {}) };
}

function makeMockConfig(overrides?: Partial<KubernautConfig>): KubernautConfig {
  return { backendUrl: "https://kubernaut.test", ...overrides };
}

/** Children probe: the ready state is observable via the dock surface. */
function ContextProbe() {
  return <div data-testid="console-children">console under the dock</div>;
}

describe("KubernautChat #167 D11 derivation race", () => {
  const SCOPE = { source: "https://kubernaut.test", principal: "test:jane" };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("BroadcastChannel", TestBroadcastChannel);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  });
  afterEach(() => {
    localStorage.clear();
    globalThis.fetch = originalFetch;
    TestBroadcastChannel.instances = [];
    derivationGate.gateNext = false;
    derivationGate.release = undefined;
    vi.unstubAllGlobals();
  });

  it("removes the outgoing session's snapshot when the rotation races the history-key derivation", async () => {
    // Seed the outgoing (s1) session's persisted conversation.
    const keys = await deriveChatHistoryKeys({ ...SCOPE, session: "s1" }, "44444444-4444-4444-8444-444444444444");
    if (!keys) throw new Error("derivation unavailable");
    localStorage.setItem(keys.snapshot, JSON.stringify({
      version: 1, conversationId: "44444444-4444-4444-8444-444444444444", savedAt: Date.now(),
      messages: [{ id: "m1", role: "user", text: "persisted", timestamp: 1 }],
      draft: "", phase: null, interruptedAtSave: false,
    }));

    // The component's pre-derivation for s1 will be held pending.
    derivationGate.gateNext = true;
    const getUser = vi.fn()
      .mockResolvedValueOnce(userWith("s1"))
      .mockResolvedValueOnce(userWith("s2"))
      .mockResolvedValue(userWith("s2"));
    const provider: KubernautAuthProvider = { getToken: vi.fn().mockResolvedValue("mock-token"), getUser };
    render(<KubernautChat authProvider={provider} config={makeMockConfig()}><ContextProbe /></KubernautChat>);
    await waitFor(() => expect(screen.getByTestId("chat-surface-host")).toBeInTheDocument());
    // The s1 verification completed; its pre-derivation is still gated.

    // The rotation notification lands BEFORE the derivation settles.
    const channel = await activeAuthChannel();
    act(() => channel.emit({ type: "kubernaut-console-auth-changed" }));
    await waitFor(() => expect(getUser).toHaveBeenCalledTimes(3));

    // The derivation settles only now: the deferred cleanup must remove
    // the outgoing session's snapshot (it rides the pending derivation).
    derivationGate.release?.();
    await waitFor(() => expect(localStorage.getItem(keys.snapshot)).toBeNull());
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit #360 round 3 (r4936565473): removeOwnDrawers guards the
// window.localStorage GETTER ACCESS itself — a sandboxed context can throw
// before removeSessionDrawers' internal enumeration guards ever run. Both
// the immediate path (own keys already derived) and the deferred path
// (riding the pending derivation) must complete the lifecycle transition;
// the removal stays best-effort with the TTL sweep as the backstop
// (SOC2 CC6.1 session isolation, FedRAMP AC-2(3)).
// ---------------------------------------------------------------------------
describe("KubernautChat auth-session-replaced cleanup under a throwing localStorage getter", () => {
  const SCOPE = { source: "https://kubernaut.test", principal: "test:jane" };
  const originalFetch = globalThis.fetch;

  /** Swaps window.localStorage for a getter that THROWS on access. */
  function stubThrowingLocalStorage(): () => void {
    const own = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() { throw new DOMException("denied", "SecurityError"); },
    });
    return () => {
      delete (window as unknown as { localStorage?: Storage }).localStorage;
      if (own) Object.defineProperty(window, "localStorage", own);
    };
  }

  function seedOutgoingDrawer() {
    return deriveChatHistoryKeys({ ...SCOPE, session: "s1" }, "44444444-4444-4444-8444-444444444444").then((keys) => {
      if (!keys) throw new Error("derivation unavailable");
      localStorage.setItem(keys.snapshot, JSON.stringify({
        version: 1, conversationId: "44444444-4444-4444-8444-444444444444", savedAt: Date.now(),
        messages: [{ id: "m1", role: "user", text: "persisted", timestamp: 1 }],
        draft: "", phase: null, interruptedAtSave: false,
      }));
      return keys;
    });
  }

  beforeEach(() => {
    localStorage.clear();
    scopeDerivationsSettled = 0;
    vi.stubGlobal("BroadcastChannel", TestBroadcastChannel);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  });
  afterEach(() => {
    localStorage.clear();
    globalThis.fetch = originalFetch;
    TestBroadcastChannel.instances = [];
    derivationGate.gateNext = false;
    derivationGate.release = undefined;
    vi.unstubAllGlobals();
  });

  it("UT-CONSOLE-167-011: immediate path — the rotation completes even when accessing window.localStorage throws", async () => {
    const keys = await seedOutgoingDrawer();
    const getUser = vi.fn()
      .mockResolvedValueOnce(userWith("s1"))
      .mockResolvedValueOnce(userWith("s2"))
      .mockResolvedValue(userWith("s2"));
    const provider: KubernautAuthProvider = { getToken: vi.fn().mockResolvedValue("mock-token"), getUser };
    render(<KubernautChat authProvider={provider} config={makeMockConfig()}><ContextProbe /></KubernautChat>);
    // The s1 lifecycle's keys are derived BEFORE the storage turns hostile —
    // the rotation takes the IMMEDIATE removeOwnDrawers path.
    await waitFor(() => expect(scopeDerivationsSettled).toBeGreaterThanOrEqual(1));
    await act(async () => {});

    const original = window.localStorage;
    const restore = stubThrowingLocalStorage();
    try {
      const channel = await activeAuthChannel();
      act(() => channel.emit({ type: "kubernaut-console-auth-changed" }));
      // The transition completes: the successor session starts a NEW
      // verified lifecycle (third getUser) and no auth error is fabricated
      // from the best-effort cleanup's storage denial.
      await waitFor(() => expect(getUser).toHaveBeenCalledTimes(3), { timeout: 5000 });
      expect(screen.queryByText(/unable to verify authentication/i)).not.toBeInTheDocument();
      expect(screen.getByTestId("chat-surface-host")).toBeInTheDocument();
    } finally {
      restore();
    }
    // Best-effort by design: the denied removal left the drawer at rest;
    // the TTL sweep is the backstop.
    expect(original.getItem(keys.snapshot)).not.toBeNull();
    // CodeRabbit #360 round 5 (r4938944043): the 5s waitFors need an
    // enclosing test timeout strictly larger than the default 5s.
  }, 15000);

  it("UT-CONSOLE-167-012: deferred path — the pending-derivation cleanup never rejects when window.localStorage access throws", async () => {
    const keys = await seedOutgoingDrawer();
    // The component's pre-derivation for s1 will be held pending.
    derivationGate.gateNext = true;
    const getUser = vi.fn()
      .mockResolvedValueOnce(userWith("s1"))
      .mockResolvedValueOnce(userWith("s2"))
      .mockResolvedValue(userWith("s2"));
    const provider: KubernautAuthProvider = { getToken: vi.fn().mockResolvedValue("mock-token"), getUser };
    render(<KubernautChat authProvider={provider} config={makeMockConfig()}><ContextProbe /></KubernautChat>);
    await waitFor(() => expect(screen.getByTestId("chat-surface-host")).toBeInTheDocument());

    const original = window.localStorage;
    const restore = stubThrowingLocalStorage();
    try {
      // The rotation lands while the derivation is pending and storage is
      // already hostile.
      const channel = await activeAuthChannel();
      act(() => channel.emit({ type: "kubernaut-console-auth-changed" }));
      await waitFor(() => expect(getUser).toHaveBeenCalledTimes(3), { timeout: 5000 });
      // The derivation settles only now: the deferred cleanup rides it.
      // The getter throw is swallowed inside removeOwnDrawers — the
      // pendingDerivation chain never rejects (an unhandled rejection
      // fails this suite), and the successor lifecycle keeps rendering.
      derivationGate.release?.();
      await act(async () => {});
      expect(screen.getByTestId("chat-surface-host")).toBeInTheDocument();
    } finally {
      restore();
    }
    expect(original.getItem(keys.snapshot)).not.toBeNull();
  }, 15000);
});
