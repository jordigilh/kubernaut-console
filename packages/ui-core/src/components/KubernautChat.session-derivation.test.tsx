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
  };
});

// #358 (ADR-014): the dock is the chat surface; this suite pins the
// lifecycle derivation race, not dock internals.
vi.mock("./InvestigationDock", async () => {
  const React = await import("react");
  return {
    InvestigationDockProvider: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("div", { "data-testid": "dock-surface" }, children ?? null),
    useInvestigationDock: () => null,
  };
});

// Gate the component's pre-derivation on demand: with `gateNext` set, the
// next deriveChatHistoryScopeKeys call holds its (already computed) result
// until the test releases it — deterministically reproducing the rotation
// racing the derivation. Everything else passes through unchanged.
const derivationGate: { gateNext: boolean; release?: () => void } = { gateNext: false };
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
    await waitFor(() => expect(screen.getByTestId("dock-surface")).toBeInTheDocument());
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
