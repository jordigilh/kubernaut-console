import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useState } from "react";
import { useChatWithSession, type ChatHistoryIntegration } from "./useChat";
import {
  createChatHistoryStore,
  deriveChatHistoryKeys,
  type ChatHistoryScope,
} from "../lib/chat-history-store";
import { createPageChatSession } from "../lib/page-chat-session";

/**
 * #358 (CodeRabbit #360 finding 6 / plan g4): the rotation EPOCH rejects
 * stale drawer-derivation completions. "New conversation" rotates the
 * conversation id and re-keys the store asynchronously (digest); a SECOND
 * clear before the first derivation settles must win — the stale
 * completion can never retarget the store to an outdated conversation's
 * drawer (the rediscovered-drawer bug class).
 *
 * The digest is gated per call so the ordering is deterministic: the newer
 * rotation's derivation resolves FIRST, the older one afterwards.
 */
type DerivedKeys = Awaited<ReturnType<typeof deriveChatHistoryKeys>>;
const derivationGates: Array<(value: DerivedKeys) => void> = [];
let gating = false;

vi.mock("../lib/chat-history-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/chat-history-store")>();
  return {
    ...actual,
    deriveChatHistoryKeys: (...args: Parameters<typeof actual.deriveChatHistoryKeys>) =>
      gating
        ? new Promise<DerivedKeys>((resolve) => { derivationGates.push(resolve); })
        : actual.deriveChatHistoryKeys(...args),
  };
});

vi.mock("../lib/a2a-client", () => ({
  buildStreamRequest: vi.fn(() => ({ jsonrpc: "2.0", method: "message/stream", params: { message: { parts: [{ kind: "text", text: "test" }] } } })),
  streamA2A: vi.fn(async (_req: unknown, opts: { onComplete?: () => void }) => { opts.onComplete?.(); }),
}));

vi.mock("../lib/a2a-mock", () => ({
  mockStreamA2A: vi.fn(async () => {}),
}));

const SCOPE: ChatHistoryScope = { source: "https://af-rotation.test", principal: "issuer\u0000jane", session: "sess-rotation" };
const CONVERSATION_A = "11111111-1111-4111-8111-111111111111";
const CONVERSATION_B1 = "22222222-2222-4222-8222-222222222222";
const CONVERSATION_B2 = "33333333-3333-4333-8333-333333333333";

class MemoryStorage {
  private values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number): string | null { return Array.from(this.values.keys())[index] ?? null; }
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  removeItem(key: string): void { this.values.delete(key); }
}

function useScopedChat(integration: ChatHistoryIntegration) {
  const [session] = useState(() => createPageChatSession(undefined, { conversationId: CONVERSATION_A }));
  return useChatWithSession(session, integration);
}

describe("useChat drawer rotation epoch (CodeRabbit #360 finding 6)", () => {
  beforeEach(() => {
    derivationGates.length = 0;
    gating = false;
  });

  afterEach(() => {
    gating = false;
    vi.restoreAllMocks();
  });

  it("UT-CONSOLE-CHAT-051: a stale derivation never retargets after a newer rotation — the last rotation's drawer wins", async () => {
    const storage = new MemoryStorage();
    // Real digests for the three conversations (computed before gating).
    const [keysA, keysB1, keysB2] = await Promise.all([
      deriveChatHistoryKeys(SCOPE, CONVERSATION_A),
      deriveChatHistoryKeys(SCOPE, CONVERSATION_B1),
      deriveChatHistoryKeys(SCOPE, CONVERSATION_B2),
    ]);
    if (!keysA || !keysB1 || !keysB2) throw new Error("key derivation unavailable in test environment");

    const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
    const integration: ChatHistoryIntegration = {
      store,
      restored: null,
      getDraft: () => "",
      scope: SCOPE,
    };
    const { result } = renderHook(() => useScopedChat(integration));

    // Rotation 1 — its derivation is gated pending.
    gating = true;
    act(() => { result.current.clearHistory(); });
    const contextAfterFirst = result.current.getConversationId();
    expect(contextAfterFirst).toBeTruthy();
    expect(contextAfterFirst).not.toBe(CONVERSATION_A);
    expect(derivationGates).toHaveLength(1);

    // Rotation 2 (before the first settles) — gated pending too.
    act(() => { result.current.clearHistory(); });
    const contextAfterSecond = result.current.getConversationId();
    expect(contextAfterSecond).not.toBe(contextAfterFirst);
    expect(derivationGates).toHaveLength(2);

    // The NEWER rotation's derivation resolves first: the store retargets
    // to the second successor's drawer. (The digest would derive from the
    // captured conversation id; resolve with its real keys.)
    await act(async () => { derivationGates[1](keysB2); });
    // The STALE rotation-1 derivation settles afterwards: the epoch guard
    // must reject it — the store stays keyed to rotation 2's drawer.
    await act(async () => { derivationGates[0](keysB1); });

    // Observable: a save under the current conversation lands in the
    // SECOND successor's drawer, and the stale one stays untouched.
    act(() => {
      store.save({ conversationId: contextAfterSecond!, messages: [], draft: "post-rotation draft", phase: undefined });
    });
    expect(storage.getItem(keysB2.snapshot)).toContain("post-rotation draft");
    expect(storage.getItem(keysB1.snapshot)).toBeNull();
    // The predecessor drawer (A) was cleared by the first clearHistory and
    // stays cleared through both retargets.
    expect(storage.getItem(keysA.snapshot)).toBeNull();
  });

  // CodeRabbit #360 round 3 (r4936594206 draft residual): a draft saved
  // under the predecessor's key before the rotation must be re-persisted
  // under the SUCCESSOR's key at the retarget completion — it cannot stay
  // unsaved until some later change fires the persist effect (a retained
  // but unchanged draft fires none).
  it("UT-CONSOLE-CHAT-052: a gated rotation re-persists the retained draft under the successor's drawer, never the predecessor's", async () => {
    const storage = new MemoryStorage();
    const [keysA, keysB1] = await Promise.all([
      deriveChatHistoryKeys(SCOPE, CONVERSATION_A),
      deriveChatHistoryKeys(SCOPE, CONVERSATION_B1),
    ]);
    if (!keysA || !keysB1) throw new Error("key derivation unavailable in test environment");

    const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
    const integration: ChatHistoryIntegration = {
      store,
      restored: null,
      // The owner layer retains the draft across the rotation.
      getDraft: () => "retained draft",
      scope: SCOPE,
    };
    const { result } = renderHook(() => useScopedChat(integration));

    // The draft was saved under A before the rotation.
    act(() => {
      store.save({ conversationId: CONVERSATION_A, messages: [], draft: "retained draft", phase: undefined });
    });
    expect(storage.getItem(keysA.snapshot)).toContain("retained draft");

    // Rotation — its derivation is gated pending.
    gating = true;
    act(() => { result.current.clearHistory(); });
    expect(derivationGates).toHaveLength(1);
    // The rotation's re-persist runs at the retarget completion.
    await act(async () => { derivationGates[0](keysB1); });

    // The draft is now saved under the successor's drawer; the predecessor
    // stays cleared (retargetKeys removed the race-window artifact).
    expect(storage.getItem(keysB1.snapshot)).toContain("retained draft");
    expect(storage.getItem(keysA.snapshot)).toBeNull();
  });
});
