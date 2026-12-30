import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useState } from "react";
import { useChatWithSession, type ChatHistoryIntegration } from "./useChat";
import {
  CHAT_HISTORY_MAX_MESSAGES,
  CHAT_HISTORY_VERSION,
  createChatHistoryStore,
  deriveChatHistoryKeys,
  writeChatHistoryTombstone,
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
/**
 * CodeRabbit 4962342111 (round-1, vs 36757bc): the gated mock captures the
 * conversation id each derivation was REQUESTED for, so the ordering cells
 * can assert the winner writes to the drawer for its ACTUAL successor id —
 * the gate must never hand back keys for a fixed fixture id.
 */
const derivationRequests: Array<string | undefined> = [];
let gating = false;
/**
 * CodeRabbit #360 round 5: forces deriveChatHistoryKeys to resolve NULL
 * (digest failure) for the 053 rekey-failure probe. Reset per test.
 */
let derivationFails = false;

vi.mock("../lib/chat-history-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/chat-history-store")>();
  return {
    ...actual,
    deriveChatHistoryKeys: (...args: Parameters<typeof actual.deriveChatHistoryKeys>) => {
      if (derivationFails) return Promise.resolve(null);
      if (gating) {
        // 4962342111: record the REQUESTED conversation id so the cells can
        // assert the gate derived for the session's actual successor.
        derivationRequests.push(args[1]);
        return new Promise<DerivedKeys>((resolve) => { derivationGates.push(resolve); });
      }
      return actual.deriveChatHistoryKeys(...args);
    },
  };
});

vi.mock("../lib/a2a-client", () => ({
  buildStreamRequest: vi.fn(() => ({ jsonrpc: "2.0", method: "message/stream", params: { message: { parts: [{ kind: "text", text: "test" }] } } })),
  streamA2A: vi.fn(
    (_req: unknown, opts: { onComplete?: () => void; onError?: (err: Error) => void }) => {
      if (streamGated) {
        // Round 5 (054/055/057): hold the stream open so the test controls
        // when completion/error lands relative to a rotation.
        return new Promise<void>((resolve) => { streamGates.push({ opts, resolve }); });
      }
      opts.onComplete?.();
      return Promise.resolve();
    },
  ),
}));

/** Round 5: open-stream holders for the mid-stream rotation probes. */
const streamGates: Array<{ opts: { onComplete?: () => void; onError?: (err: Error) => void }; resolve: () => void }> = [];
let streamGated = false;

vi.mock("../lib/a2a-mock", () => ({
  mockStreamA2A: vi.fn(async () => {}),
}));

const SCOPE: ChatHistoryScope = { source: "https://af-rotation.test", principal: "issuer\u0000jane", session: "sess-rotation" };
const CONVERSATION_A = "11111111-1111-4111-8111-111111111111";

class MemoryStorage {
  private values = new Map<string, string>();
  /** Round 10 (r4949149947): simulates a storage that permits removals but
   * rejects writes for matching keys (QuotaExceededError). */
  quotaOn?: (key: string) => boolean;
  /** Round 12 (r4949885668): simulates a DENIED READ for matching keys
   * (SecurityError) — the rotation tests' capture-denial cells. */
  failRead?: (key: string) => boolean;
  get length() { return this.values.size; }
  key(index: number): string | null { return Array.from(this.values.keys())[index] ?? null; }
  getItem(key: string): string | null {
    if (this.failRead?.(key)) throw new DOMException("denied", "SecurityError");
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.quotaOn?.(key)) throw new DOMException("quota", "QuotaExceededError");
    this.values.set(key, value);
  }
  removeItem(key: string): void { this.values.delete(key); }
}

function useScopedChat(integration: ChatHistoryIntegration) {
  const [session] = useState(() => createPageChatSession(undefined, { conversationId: CONVERSATION_A }));
  return useChatWithSession(session, integration);
}

describe("useChat drawer rotation epoch (CodeRabbit #360 finding 6)", () => {
  beforeEach(() => {
    derivationGates.length = 0;
    derivationRequests.length = 0;
    gating = false;
    derivationFails = false;
    streamGated = false;
    streamGates.length = 0;
  });

  afterEach(() => {
    gating = false;
    vi.restoreAllMocks();
  });

  it("UT-CONSOLE-CHAT-051: a stale derivation never retargets after a newer rotation — the last rotation's drawer wins", async () => {
    const storage = new MemoryStorage();
    // Real digest for the predecessor (computed before gating).
    const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
    if (!keysA) throw new Error("key derivation unavailable in test environment");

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
    // 4962342111: each gate captured the id its rotation actually requested
    // — the successor the session allocated, not a fixture id.
    expect(derivationRequests).toEqual([contextAfterFirst, contextAfterSecond]);

    // The NEWER rotation's derivation resolves first: the store retargets
    // to the second successor's drawer. Resolve with the REAL keys derived
    // for the ACTUAL successor id (4962342111).
    gating = false;
    const keysFirst = await deriveChatHistoryKeys(SCOPE, contextAfterFirst!);
    const keysSecond = await deriveChatHistoryKeys(SCOPE, contextAfterSecond!);
    await act(async () => { derivationGates[1](keysSecond!); });
    // The STALE rotation-1 derivation settles afterwards: the epoch guard
    // must reject it — the store stays keyed to rotation 2's drawer.
    await act(async () => { derivationGates[0](keysFirst!); });

    // Observable: a save under the current conversation lands in the
    // SECOND successor's drawer, and the stale one stays untouched.
    act(() => {
      store.save({ conversationId: contextAfterSecond!, messages: [], draft: "post-rotation draft", phase: undefined });
    });
    expect(storage.getItem(keysSecond!.snapshot)).toContain("post-rotation draft");
    expect(storage.getItem(keysFirst!.snapshot)).toBeNull();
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
    const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
    if (!keysA) throw new Error("key derivation unavailable in test environment");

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
    const rotatedId = result.current.getConversationId();
    // 4962342111: the gate captured the ACTUAL successor id.
    expect(derivationRequests).toEqual([rotatedId]);
    // Resolve with the real keys for that id.
    gating = false;
    const keysB = await deriveChatHistoryKeys(SCOPE, rotatedId!);
    await act(async () => { derivationGates[0](keysB!); });

    // The draft is now saved under the successor's drawer; the predecessor
    // stays cleared (retargetKeys removed the race-window artifact).
    expect(storage.getItem(keysB!.snapshot)).toContain("retained draft");
    expect(storage.getItem(keysA.snapshot)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit #360 round 5 (r4938944059 + fresh-eyes gaps 1A/1B): the rekey
// epoch is SEPARATE from the stream-generation fence. An automatic terminal
// rotation (resetContext) must rotate the drawer without invalidating the
// retiring stream; an explicit clearHistory retires BOTH. Digest failure on
// the rekey closes the store, clears the predecessor drawer, and reports the
// degradation through the integration's onDegraded — never silently.
// ---------------------------------------------------------------------------
describe("useChat rekey epoch vs stream fence (CodeRabbit #360 round 5)", () => {
  beforeEach(() => {
    derivationGates.length = 0;
    derivationRequests.length = 0;
    gating = false;
    derivationFails = false;
    streamGated = false;
    streamGates.length = 0;
  });

  afterEach(() => {
    gating = false;
    derivationFails = false;
    streamGated = false;
    vi.restoreAllMocks();
  });

it("UT-CONSOLE-CHAT-053: a FAILED derivation closes the store, clears the predecessor drawer, and reports the degradation (never silently)", async () => {
  const storage = new MemoryStorage();
  const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
  if (!keysA) throw new Error("key derivation unavailable in test environment");
  const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
  const onDegraded = vi.fn();
  const integration: ChatHistoryIntegration = {
    store,
    restored: null,
    getDraft: () => "retained draft",
    scope: SCOPE,
    onDegraded,
  };
  const { result } = renderHook(() => useScopedChat(integration));

  // The draft was saved under A before the rotation.
  act(() => {
    store.save({ conversationId: CONVERSATION_A, messages: [], draft: "retained draft", phase: undefined });
  });
  expect(storage.getItem(keysA.snapshot)).toContain("retained draft");

  // The rotation's derivation FAILS (digest unavailable). The persist effect
  // fires during the window, landing the SUCCESSOR's id under A — the exact
  // race artifact the failure path must clear.
  derivationFails = true;
  act(() => { result.current.clearHistory(); });
  await act(async () => {});

  // Persistence turns off — and never silently (gap 1A): the owner's
  // degradation callback fired exactly once.
  expect(store.isClosed()).toBe(true);
  expect(onDegraded).toHaveBeenCalledTimes(1);
  // Gap 1B: the predecessor drawer is cleared — no artifact carrying the
  // successor's conversation id survives to discovery.
  expect(storage.getItem(keysA.snapshot)).toBeNull();
  // Later saves are refused.
  expect(store.save({ conversationId: CONVERSATION_A, messages: [], draft: "x", phase: undefined })).toBe(false);
});

it("UT-CONSOLE-CHAT-054: a terminal resetContext does NOT retire the retiring stream — its completion settles state and persistence follows the rotated id", async () => {
  const storage = new MemoryStorage();
  const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
  if (!keysA) throw new Error("key derivation unavailable in test environment");
  const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
  const integration: ChatHistoryIntegration = { store, restored: null, getDraft: () => "", scope: SCOPE };
  const { result } = renderHook(() => useScopedChat(integration));

  // Start a send whose stream stays open.
  streamGated = true;
  act(() => { void result.current.sendMessage("investigate"); });
  await act(async () => {});
  expect(result.current.isStreaming).toBe(true);

  // Terminal status fires the automatic rotation MID-STREAM.
  act(() => { result.current.resetContext(); });
  const rotatedId = result.current.getConversationId();
  expect(rotatedId).toBeTruthy();
  expect(rotatedId).not.toBe(CONVERSATION_A);

  // The stream completes AFTER the rotation: the response tail still
  // settles streaming state. Pre-fix, the generation bump discarded the
  // completion and isStreaming stayed true with automatic saves disabled.
  const gate = streamGates[streamGates.length - 1];
  await act(async () => {
    gate.opts.onComplete?.();
    gate.resolve();
  });
  expect(result.current.isStreaming).toBe(false);
  expect(result.current.connectionStatus).toBe("idle");

  // Persistence follows the rotated id: the rekeyed drawer carries the
  // settled conversation's save.
  const keysB = await deriveChatHistoryKeys(SCOPE, rotatedId!);
  if (!keysB) throw new Error("key derivation unavailable in test environment");
  // The persist effect fires once the completion settles; flush the chain.
  await act(async () => {});
  await act(async () => {});
  expect(storage.getItem(keysB.snapshot)).toContain(rotatedId!);
});

it("UT-CONSOLE-CHAT-055: an explicit clearHistory STILL retires the stream — a late stream error mutates nothing (the fence the bot said keep)", async () => {
  const storage = new MemoryStorage();
  const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
  if (!keysA) throw new Error("key derivation unavailable in test environment");
  const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
  const integration: ChatHistoryIntegration = { store, restored: null, getDraft: () => "", scope: SCOPE };
  const { result } = renderHook(() => useScopedChat(integration));

  streamGated = true;
  act(() => { void result.current.sendMessage("investigate"); });
  await act(async () => {});
  expect(result.current.isStreaming).toBe(true);

  act(() => { result.current.clearHistory(); });
  expect(result.current.isStreaming).toBe(false);
  expect(result.current.messages).toHaveLength(0);

  // The retiring stream's LATE error is discarded by the explicit-clear
  // fence — a regression that dropped clearHistory's generation bump would
  // surface it.
  const gate = streamGates[streamGates.length - 1];
  await act(async () => {
    gate.opts.onError?.(new Error("late stream failure"));
    gate.resolve();
  });
  expect(result.current.error).toBeNull();
  expect(result.current.messages).toHaveLength(0);
});

it("UT-CONSOLE-CHAT-056: two terminal rotations before the first rekey resolves — the stale first rekey is rejected and never re-saves", async () => {
  const storage = new MemoryStorage();
  const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
  if (!keysA) throw new Error("key derivation unavailable in test environment");
  const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
  const integration: ChatHistoryIntegration = { store, restored: null, getDraft: () => "retained draft", scope: SCOPE };
  const { result } = renderHook(() => useScopedChat(integration));

  gating = true;
  act(() => { result.current.resetContext(); });
  const firstId = result.current.getConversationId();
  act(() => { result.current.resetContext(); });
  const secondId = result.current.getConversationId();
  expect(firstId).not.toBe(secondId);
  expect(derivationGates).toHaveLength(2);
  // 4962342111: the gates captured the ACTUAL successor ids.
  expect(derivationRequests).toEqual([firstId, secondId]);
  gating = false;
  const keysFirst = await deriveChatHistoryKeys(SCOPE, firstId!);
  const keysSecond = await deriveChatHistoryKeys(SCOPE, secondId!);

  // The FIRST (stale) rekey resolves: the rekey epoch rejects it — no
  // retarget, no re-save under its conversation id.
  await act(async () => { derivationGates[0](keysFirst!); });
  expect(storage.getItem(keysFirst!.snapshot)).toBeNull();
  // The SECOND rotation's rekey wins and re-saves the retained draft.
  await act(async () => { derivationGates[1](keysSecond!); });
  expect(storage.getItem(keysSecond!.snapshot)).toContain("retained draft");
});

it("UT-CONSOLE-CHAT-057: a terminal rotation after an explicit clear — the clear's rekey loses to the newer epoch, its stream fence survives, and no degradation fires from the rejected branch", async () => {
  const storage = new MemoryStorage();
  const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
  if (!keysA) throw new Error("key derivation unavailable in test environment");
  const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
  const onDegraded = vi.fn();
  const integration: ChatHistoryIntegration = { store, restored: null, getDraft: () => "retained draft", scope: SCOPE, onDegraded };
  const { result } = renderHook(() => useScopedChat(integration));

  streamGated = true;
  act(() => { void result.current.sendMessage("investigate"); });
  await act(async () => {});

  // The explicit clear (bumps BOTH epochs, queues rekey 1) is followed
  // immediately by a terminal rotation (bumps only the rekey epoch, queues
  // rekey 2). 4962342111 follow-up: capture the session's ACTUAL successor
  // id after EACH rotation and compare with what the gates requested.
  gating = true;
  act(() => { result.current.clearHistory(); });
  const afterClear = result.current.getConversationId();
  act(() => { result.current.resetContext(); });
  const afterTerminal = result.current.getConversationId();
  expect(derivationGates).toHaveLength(2);
  expect(derivationRequests).toEqual([afterClear, afterTerminal]);
  gating = false;
  const keysClear = await deriveChatHistoryKeys(SCOPE, afterClear!);
  const keysTerminal = await deriveChatHistoryKeys(SCOPE, afterTerminal!);

  // The explicit-clear stream fence survives: the retiring stream's late
  // error is discarded.
  const gate = streamGates[streamGates.length - 1];
  await act(async () => {
    gate.opts.onError?.(new Error("late stream failure"));
    gate.resolve();
  });
  expect(result.current.error).toBeNull();

  // The CLEAR's rekey (older rekey epoch) resolves: rejected — no retarget,
  // no re-save, and no degradation (the epoch guard returns before the
  // failure branches).
  await act(async () => { derivationGates[0](keysClear!); });
  expect(storage.getItem(keysClear!.snapshot)).toBeNull();
  expect(onDegraded).not.toHaveBeenCalled();
  // The terminal rotation's rekey wins.
  await act(async () => { derivationGates[1](keysTerminal!); });
  expect(storage.getItem(keysTerminal!.snapshot)).toContain("retained draft");
});
});

// ---------------------------------------------------------------------------
// CodeRabbit #360 round 9 (r4948673737): AUTOMATIC rotations preserve the
// last valid snapshot. Writes are SUSPENDED for the whole rekey window (no
// path can land the successor's id through the predecessor's key), the
// predecessor is captured before the retarget, and derivation/save failure
// leaves the pre-terminal transcript recoverable. EXPLICIT contracts
// (052/053) are unchanged.
// ---------------------------------------------------------------------------
describe("useChat automatic-rotation transcript preservation (CodeRabbit round 9)", () => {
  beforeEach(() => {
    derivationGates.length = 0;
    derivationRequests.length = 0;
    gating = false;
    derivationFails = false;
    streamGated = false;
    streamGates.length = 0;
  });

  afterEach(() => {
    gating = false;
    derivationFails = false;
    streamGated = false;
    vi.restoreAllMocks();
  });

it("UT-CONSOLE-CHAT-058: an automatic rotation whose derivation FAILS leaves the predecessor's snapshot recoverable", async () => {
  const storage = new MemoryStorage();
  const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
  if (!keysA) throw new Error("key derivation unavailable in test environment");
  const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
  const onDegraded = vi.fn();
  const integration: ChatHistoryIntegration = { store, restored: null, getDraft: () => "retained draft", scope: SCOPE, onDegraded };
  const { result } = renderHook(() => useScopedChat(integration));

  // The pre-terminal transcript is saved under A.
  act(() => {
    store.save({ conversationId: CONVERSATION_A, messages: [], draft: "pre-terminal", phase: undefined });
  });
  const preTerminalRaw = storage.getItem(keysA.snapshot);

  // The automatic rotation's derivation FAILS.
  derivationFails = true;
  act(() => { result.current.resetContext(); });
  await act(async () => {});

  expect(store.isClosed()).toBe(true);
  expect(onDegraded).toHaveBeenCalledTimes(1);
  // Round 9's contract: A's last valid snapshot SURVIVES — reload recovers
  // the pre-terminal transcript. (Explicit failures still clear — 053.)
  expect(storage.getItem(keysA.snapshot)).toBe(preTerminalRaw);
  // The store resumed (a post-failure save returns false because closed,
  // not because suspended).
  derivationFails = false;
  expect(store.save({ conversationId: CONVERSATION_A, messages: [], draft: "x", phase: undefined })).toBe(false);
});

it("UT-CONSOLE-CHAT-059: removal-succeeds-writes-fail storage never loses the transcript — A survives a failed successor save", async () => {
  const storage = new MemoryStorage();
  const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
  if (!keysA) throw new Error("key derivation unavailable in test environment");
  const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
  const onDegraded = vi.fn();
  const integration: ChatHistoryIntegration = { store, restored: null, getDraft: () => "retained draft", scope: SCOPE, onDegraded };
  const { result } = renderHook(() => useScopedChat(integration));

  act(() => {
    store.save({ conversationId: CONVERSATION_A, messages: [], draft: "pre-terminal", phase: undefined });
  });
  const preTerminalRaw = storage.getItem(keysA.snapshot);

  // The rotation is gated pending.
  gating = true;
  act(() => { result.current.resetContext(); });
  const rotatedId = result.current.getConversationId();
  expect(rotatedId).not.toBe(CONVERSATION_A);
  expect(derivationGates).toHaveLength(1);
  // 4962342111: the gate captured the ACTUAL successor id.
  expect(derivationRequests).toEqual([rotatedId]);
  gating = false;
  const keysB = await deriveChatHistoryKeys(SCOPE, rotatedId!);
  gating = true;

  // Round 10/11 (r4949584049): removals succeed but WRITES fail for BOTH
  // drawers — the successor save cannot persist AND a recovery rewrite of
  // A cannot succeed either, so the final equality assertion proves A was
  // never removed (never needing a rewrite), not that it was rewritten.
  storage.quotaOn = (key) => key === keysB!.snapshot || key === keysA.snapshot;
  // A must be present — and NON-NULL — BEFORE the gate releases (the
  // pre-condition; r4949771014: the equality alone passes if the raw were
  // null, which would make the final assertion vacuous).
  expect(storage.getItem(keysA.snapshot)).not.toBeNull();
  expect(storage.getItem(keysA.snapshot)).toBe(preTerminalRaw);

  await act(async () => { derivationGates[0](keysB!); });

  expect(store.isClosed()).toBe(true);
  expect(onDegraded).toHaveBeenCalledTimes(1);
  // A's snapshot is INTACT — never removed, never needing a restore.
  expect(storage.getItem(keysA.snapshot)).toBe(preTerminalRaw);
  // No B write survived (quota refused it).
  expect(storage.getItem(keysB!.snapshot)).toBeNull();
});

it("UT-CONSOLE-CHAT-060: an AUTOMATIC rotation keeps predecessor-bound persistence alive — a mid-window write survives on the predecessor and is migrated at completion", async () => {
  const storage = new MemoryStorage();
  const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
  if (!keysA) throw new Error("key derivation unavailable in test environment");
  const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
  let draftText = "retained draft";
  const integration: ChatHistoryIntegration = { store, restored: null, getDraft: () => draftText, scope: SCOPE };
  const { result } = renderHook(() => useScopedChat(integration));

  act(() => {
    store.save({ conversationId: CONVERSATION_A, messages: [], draft: "pre-rotation", phase: undefined });
  });

  // The automatic rotation is gated pending.
  gating = true;
  act(() => { result.current.resetContext(); });
  const rotatedId = result.current.getConversationId()!;
  expect(derivationRequests).toEqual([rotatedId]);

  // Round 18 (#377 review): a MID-WINDOW write — the persist effect, the
  // debounced draft flush, or the PAGEHIDE flush, all of which pass the
  // TRANSITION's id — is persisted under the PREDECESSOR key with the BOUND
  // predecessor id (no wrong-lineage artifact; the successor id never lands
  // through A's key). This is what a page ending mid-window reloads.
  act(() => {
    // The operator's accepted work lands in the owner's draft state, then a
    // mid-window flush (pagehide/debounce) saves it with the TRANSITION id.
    draftText = "mid-window work";
    const accepted = store.save({ conversationId: rotatedId, messages: [], draft: draftText, phase: undefined });
    expect(accepted).toBe(true);
  });
  const midWindow = JSON.parse(String(storage.getItem(keysA.snapshot))) as { conversationId: string; draft: string };
  expect(midWindow.draft).toBe("mid-window work");
  expect(midWindow.conversationId).toBe(CONVERSATION_A);

  // RELOAD MID-WINDOW: a fresh store over A's drawer recovers the latest
  // accepted work (honest recoverability — the rotation never completed).
  const reloaded = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
  const restored = reloaded.load();
  expect(restored?.draft).toBe("mid-window work");

  // The completion migrates the latest state to the SUCCESSOR and removes
  // the predecessor.
  gating = false;
  const keysB = await deriveChatHistoryKeys(SCOPE, rotatedId);
  gating = true;
  await act(async () => { derivationGates[0](keysB!); });
  expect(storage.getItem(keysB!.snapshot)).toContain("mid-window work");
  expect(storage.getItem(keysA.snapshot)).toBeNull();
});
});

// Round 18 (#377 review): the EXPLICIT clear keeps the hard suspension — a
// write during its window would recreate a drawer the operator discarded,
// under the wrong lineage.
it("UT-CONSOLE-CHAT-063: an EXPLICIT clear still refuses writes for its whole rekey window", async () => {
  const storage = new MemoryStorage();
  const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
  if (!keysA) throw new Error("key derivation unavailable in test environment");
  const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
  const integration: ChatHistoryIntegration = { store, restored: null, getDraft: () => "", scope: SCOPE };
  const { result } = renderHook(() => useScopedChat(integration));

  act(() => { store.save({ conversationId: CONVERSATION_A, messages: [], draft: "pre-clear", phase: undefined }); });
  gating = true;
  act(() => { result.current.clearHistory(); });
  // The explicit clear already discarded the predecessor drawer.
  expect(storage.getItem(keysA.snapshot)).toBeNull();

  // Any write inside the window is refused (the operator's discard stands).
  act(() => {
    const setDuringClear = store.save({ conversationId: result.current.getConversationId()!, messages: [], draft: "typed after clear", phase: undefined });
    expect(setDuringClear).toBe(false);
    const boundIdSave = store.save({ conversationId: CONVERSATION_A, messages: [], draft: "typed after clear", phase: undefined });
    expect(boundIdSave).toBe(false);
  });
  expect(storage.getItem(keysA.snapshot)).toBeNull();
  gating = false;
});

// Round 18 (#377 review): the M-6 cancellation record fired mid-window is
// persisted (automatic mode) instead of refused — the local audit marker
// must not depend on the rekey settling before the page ends.
it("UT-CONSOLE-CHAT-064: an automatic window accepts the abandonment-cancel marker onto the predecessor drawer", async () => {
  const storage = new MemoryStorage();
  const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
  if (!keysA) throw new Error("key derivation unavailable in test environment");
  const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
  const integration: ChatHistoryIntegration = { store, restored: null, getDraft: () => "draft", scope: SCOPE };
  const { result } = renderHook(() => useScopedChat(integration));
  act(() => { store.save({ conversationId: CONVERSATION_A, messages: [], draft: "draft", phase: undefined }); });

  gating = true;
  act(() => { result.current.resetContext(); });
  const rotatedId = result.current.getConversationId()!;
  // The unload path records the marker mid-window.
  act(() => { expect(store.recordAbandonmentCancelled("rr-window")).toBe(true); });
  const stored = JSON.parse(String(storage.getItem(keysA.snapshot))) as { abandonmentCancelledRrIds?: string[] };
  expect(stored.abandonmentCancelledRrIds).toContain("rr-window");
  gating = false;
  const keysB = await deriveChatHistoryKeys(SCOPE, rotatedId);
  gating = true;
  await act(async () => { derivationGates[0](keysB!); });
  // The completion's re-save carries the same-conversation marker forward.
  const successor = JSON.parse(String(storage.getItem(keysB!.snapshot))) as { abandonmentCancelledRrIds?: string[] };
  expect(successor.abandonmentCancelledRrIds).toContain("rr-window");
});

// CodeRabbit #360 round 11 (r4949800749): a denied snapshot READ during a
// failed automatic rotation must not degrade the retained key — and
// repeated "New conversation" attempts after the failure must never loop
// on the retry error (the discard is idempotent on the closed store).
it("UT-CONSOLE-CHAT-061: a denied snapshot read still retains the real key — and repeated clears never loop", async () => {
  const storage = new MemoryStorage();
  const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
  if (!keysA) throw new Error("key derivation unavailable in test environment");
  const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
  const onDegraded = vi.fn();
  const integration: ChatHistoryIntegration = { store, restored: null, getDraft: () => "retained draft", scope: SCOPE, onDegraded };
  const { result } = renderHook(() => useScopedChat(integration));

  act(() => {
    store.save({ conversationId: CONVERSATION_A, messages: [], draft: "pre-terminal", phase: undefined });
  });
  const preTerminalRaw = storage.getItem(keysA.snapshot);
  expect(preTerminalRaw).not.toBeNull();

  // The rotation's derivation fails WHILE the snapshot read is denied —
  // the retained key must still be the REAL key, not "".
  derivationFails = true;
  storage.failRead = (key) => key === keysA.snapshot;
  act(() => { result.current.resetContext(); });
  await act(async () => {});
  storage.failRead = undefined;

  expect(store.isClosed()).toBe(true);
  expect(onDegraded).toHaveBeenCalledTimes(1);

  // First explicit clear on the closed store: the retained key is the REAL
  // key — the discard removes it and succeeds.
  expect(result.current.clearHistory()).toBe(true);
  expect(storage.getItem(keysA.snapshot)).toBeNull();

  // Second clear (repeated New conversation): the store is closed and the
  // retained key is spent — the discard is IDEMPOTENT (success, no loop).
  expect(result.current.clearHistory()).toBe(true);
  // And a third, proving the loop is gone.
  expect(result.current.clearHistory()).toBe(true);
});

// CodeRabbit #360 round 12 (r4949885668): a denied read of predecessor A
// during the automatic-rotation capture must not drop A from the failure
// bookkeeping — a subsequent successor-save failure still marks the REAL
// key as retained, so an explicit discard removes it (no reload
// resurrection of a drawer the operator meant to throw away).
it("UT-CONSOLE-CHAT-062: a denied read + a failed successor save — the explicit discard still removes A", async () => {
  const storage = new MemoryStorage();
  const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
  if (!keysA) throw new Error("key derivation unavailable in test environment");
  const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
  const onDegraded = vi.fn();
  const integration: ChatHistoryIntegration = { store, restored: null, getDraft: () => "retained draft", scope: SCOPE, onDegraded };
  const { result } = renderHook(() => useScopedChat(integration));

  act(() => {
    store.save({ conversationId: CONVERSATION_A, messages: [], draft: "pre-terminal", phase: undefined });
  });
  expect(storage.getItem(keysA.snapshot)).not.toBeNull();

  // Gate the rotation; deny reads of A's snapshot (the capture path).
  gating = true;
  storage.failRead = (key) => key === keysA.snapshot;
  act(() => { result.current.resetContext(); });
  const rotatedId = result.current.getConversationId();
  expect(rotatedId).not.toBe(CONVERSATION_A);
  // 4962342111: the gate captured the ACTUAL successor id.
  expect(derivationRequests).toEqual([rotatedId]);
  gating = false;
  const keysB = await deriveChatHistoryKeys(SCOPE, rotatedId!);
  gating = true;
  // Keep A's read denied through the completion; refuse B's WRITE so the
  // successor save fails.
  storage.quotaOn = (key) => key === keysB!.snapshot;

  await act(async () => { derivationGates[0](keysB!); });

  // The save failed with the capture read denied — the REAL key A is still
  // marked retained (not dropped, not ""). Clear the denial before reading.
  storage.failRead = undefined;
  expect(store.isClosed()).toBe(true);
  expect(onDegraded).toHaveBeenCalledTimes(1);
  expect(storage.getItem(keysA.snapshot)).not.toBeNull();

  // The explicit discard removes the RETAINED drawer A (the current key is
  // B — the discard must not target it instead).
  storage.quotaOn = undefined;
  expect(result.current.clearHistory()).toBe(true);
  expect(storage.getItem(keysA.snapshot)).toBeNull();
});

// Round 11/12 tail tests are top-level cells — their state resets live here
// (vitest applies top-level hooks to top-level tests only).
beforeEach(() => {
  derivationGates.length = 0;
  derivationRequests.length = 0;
  gating = false;
  derivationFails = false;
  streamGated = false;
  streamGates.length = 0;
});
afterEach(() => {
  gating = false;
  derivationFails = false;
  streamGated = false;
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// The automatic rotation's successor save carries the PREDECESSOR drawer's
// gap state. After retargetKeys the store's carry reads the EMPTY successor
// drawer, and the predecessor — which may hold a PEER tab's persisted
// protection — is removed once the successor save lands. The gap inputs
// follow the same-conversation saves' dirty-omit rule with the carried
// value where that rule omits: a ref still equal to its MOUNT SEED carries
// the drawer's value; a deliberate set or clear passes the ref.
// ---------------------------------------------------------------------------
describe("useChat rotation gap-state carry (CodeRabbit round 8)", () => {
  beforeEach(() => {
    derivationGates.length = 0;
    derivationRequests.length = 0;
    gating = false;
    derivationFails = false;
    streamGated = false;
    streamGates.length = 0;
  });
  afterEach(() => {
    gating = false;
    derivationFails = false;
    streamGated = false;
    vi.restoreAllMocks();
  });

  it("UT-CONSOLE-CHAT-065: an automatic rotation carries a PEER's persisted gap state into the successor drawer — the predecessor's protection survives the retarget", async () => {
    const storage = new MemoryStorage();
    const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
    if (!keysA) throw new Error("key derivation unavailable in test environment");

    const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
    // The tab's own pre-mount save — the transcript it restores (no gap
    // fields: the peer's protection does not exist yet).
    act(() => {
      store.save({ conversationId: CONVERSATION_A, messages: [{ id: "m-065", role: "user", text: "Investigate the alert", timestamp: 1 }], draft: "", phase: undefined });
    });
    const integration: ChatHistoryIntegration = { store, restored: store.load(), getDraft: () => "", scope: SCOPE };
    const { result } = renderHook(() => useScopedChat(integration));

    // The PEER tab's save lands AFTER this tab's restore — modeled by the
    // raw write (a save is not excluded by the drawer lease; the raw write
    // also keeps THIS store's lease claim, so the deferred predecessor
    // removal below is deterministic). This tab's refs stay at their mount
    // seeds: it never saw the peer's values.
    const peer = JSON.parse(String(storage.getItem(keysA.snapshot))) as Record<string, unknown>;
    peer.historyIncomplete = true;
    peer.cappedGapFloor = "2026-12-21T10:00:00Z";
    storage.setItem(keysA.snapshot, JSON.stringify(peer));

    // The automatic rotation (terminal-status resetContext), derivation
    // gated for determinism.
    gating = true;
    act(() => { result.current.resetContext(); });
    const rotatedId = result.current.getConversationId();
    expect(rotatedId).toBeTruthy();
    expect(rotatedId).not.toBe(CONVERSATION_A);
    expect(derivationRequests).toEqual([rotatedId]);
    gating = false;
    const keysB = await deriveChatHistoryKeys(SCOPE, rotatedId!);
    gating = true;
    await act(async () => { derivationGates[0](keysB!); });

    // The successor drawer carries the peer's protection; the predecessor
    // drawer was removed after the successful save.
    const successorRaw = JSON.parse(String(storage.getItem(keysB!.snapshot))) as Record<string, unknown>;
    expect(successorRaw.cappedGapFloor).toBe("2026-12-21T10:00:00Z"); // the peer's checkpoint survived the rotation
    expect(successorRaw.historyIncomplete).toBe(true); // the peer's marker survived
    expect(storage.getItem(keysA.snapshot)).toBeNull(); // the predecessor drawer was removed
    // The carried state RESTORES: a fresh store over the successor drawer
    // re-hydrates the protection (its consumption — a later floor converts
    // and the note renders — is the unchanged convert seam the resync cells
    // pin).
    const successorStore = createChatHistoryStore({ keys: keysB!, conversationId: rotatedId!, storage: storage as unknown as Storage });
    const rehydrated = successorStore.load();
    expect(rehydrated!.cappedGapFloor).toBe("2026-12-21T10:00:00Z");
    expect(rehydrated!.historyIncomplete).toBe(true);
  });

  it("UT-CONSOLE-CHAT-066: a deliberate this-mount marker change beats the carried value — the successor saves the ref, not the predecessor drawer", async () => {
    const storage = new MemoryStorage();
    const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
    if (!keysA) throw new Error("key derivation unavailable in test environment");

    const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
    const integration: ChatHistoryIntegration = { store, restored: null, getDraft: () => "", scope: SCOPE };
    const { result } = renderHook(() => useScopedChat(integration));

    // A send whose stream stays open: the cell pins the dirty-wins
    // EXPRESSION (ref !== seed ? ref : carried) — a deliberate marker set
    // whose same-conversation persist has not landed when the rotation's
    // successor save runs. The production-reachable interleave is
    // narrower (a marker set outside a stream, then a stream opening
    // before the persist effect flushes, then the terminal rotation); the
    // direct markHistoryIncomplete call — the trim-signal consumer's own
    // API, the same ref mutation the resync-burial setter performs —
    // compresses that window onto the expression. The trim-signal path
    // itself cannot model the state: its save is success-gated and
    // store-atomic — refusal sets neither the ref nor the drawer, success
    // sets both.
    streamGated = true;
    act(() => { void result.current.sendMessage("investigate"); });
    await act(async () => {});
    expect(result.current.isStreaming).toBe(true);
    act(() => { result.current.markHistoryIncomplete(); });
    // The drawer still holds no marker: every same-conversation save is
    // streaming-gated.
    const preRotation = JSON.parse(String(storage.getItem(keysA.snapshot) ?? "{}")) as Record<string, unknown>;
    expect(preRotation.historyIncomplete).toBeUndefined();

    // The automatic rotation: the successor save must take the REF's
    // deliberate value, never the drawer's absent one.
    gating = true;
    act(() => { result.current.resetContext(); });
    const rotatedId = result.current.getConversationId();
    expect(rotatedId).toBeTruthy();
    expect(rotatedId).not.toBe(CONVERSATION_A);
    gating = false;
    const keysB = await deriveChatHistoryKeys(SCOPE, rotatedId!);
    gating = true;
    await act(async () => { derivationGates[0](keysB!); });

    const successorRaw = JSON.parse(String(storage.getItem(keysB!.snapshot))) as Record<string, unknown>;
    expect(successorRaw.historyIncomplete).toBe(true); // the deliberate value won over the carried (absent) one
    // End the stream: the retiring stream's completion settles state — the
    // cell must not leak an open gate.
    const gate = streamGates[streamGates.length - 1];
    await act(async () => {
      gate.opts.onComplete?.();
      gate.resolve();
    });
    expect(result.current.isStreaming).toBe(false);
  });

  it("UT-CONSOLE-CHAT-067: an EXPLICIT clear never carries a peer-kept predecessor's gap state — the fresh successor drawer holds no protection (the no-bleed guard)", async () => {
    const storage = new MemoryStorage();
    const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
    if (!keysA) throw new Error("key derivation unavailable in test environment");

    // The PEER's protection is at rest in the shared drawer, held by the
    // peer's fresh claim (a second store over the same keys, its own
    // tabId, saving with explicit gap inputs).
    const peer = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage, tabId: "tab-peer" });
    expect(peer.save({ conversationId: CONVERSATION_A, messages: [{ id: "m-peer-067", role: "user", text: "peer work", timestamp: 1 }], draft: "", phase: undefined, historyIncomplete: true, cappedGapFloor: "2026-12-21T10:00:00Z" })).toBe(true);

    // This tab (a fresh owner, clean refs) clears: the synchronous discard
    // is LEASE-SKIPPED (the peer's claim is fresh) so the predecessor
    // drawer SURVIVES — and the rekey must still never bleed its gap
    // state into the successor.
    const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
    const onPeerKept = vi.fn();
    const integration: ChatHistoryIntegration = { store, restored: null, getDraft: () => "retained draft", scope: SCOPE, onPeerKept };
    const { result } = renderHook(() => useScopedChat(integration));

    gating = true;
    act(() => { expect(result.current.clearHistory()).toBe(true); });
    expect(onPeerKept).toHaveBeenCalledTimes(1);
    const rotatedId = result.current.getConversationId();
    expect(rotatedId).toBeTruthy();
    expect(rotatedId).not.toBe(CONVERSATION_A);
    gating = false;
    const keysB = await deriveChatHistoryKeys(SCOPE, rotatedId!);
    gating = true;
    await act(async () => { derivationGates[0](keysB!); });

    // The successor drawer exists (the retained-draft save) and carries NO
    // gap state; the peer-kept predecessor keeps the peer's protection at
    // rest (the deferred removal is simply not completed).
    const successorRaw = JSON.parse(String(storage.getItem(keysB!.snapshot))) as Record<string, unknown>;
    expect(successorRaw.draft).toBe("retained draft");
    expect(successorRaw.cappedGapFloor).toBeUndefined(); // no bleed: the explicit discard carries nothing
    expect(successorRaw.historyIncomplete).toBeUndefined();
    const predecessorRaw = JSON.parse(String(storage.getItem(keysA.snapshot))) as Record<string, unknown>;
    expect(predecessorRaw.cappedGapFloor).toBe("2026-12-21T10:00:00Z"); // the peer's protection stays at rest
    expect(predecessorRaw.historyIncomplete).toBe(true);
  });

  it("UT-CONSOLE-CHAT-068: a PEER's deliberate clear wins over this tab's restored-but-unchanged gap state at an automatic rotation — the drawer's current value carries", async () => {
    const storage = new MemoryStorage();
    const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
    if (!keysA) throw new Error("key derivation unavailable in test environment");

    const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
    // This tab's own pre-mount save carried the protection — it restores
    // WITH it (refs equal their mount seeds).
    expect(store.save({ conversationId: CONVERSATION_A, messages: [{ id: "m-068", role: "user", text: "Investigate the alert", timestamp: 1 }], draft: "", phase: undefined, historyIncomplete: true, cappedGapFloor: "2026-12-21T10:00:00Z" })).toBe(true);
    const integration: ChatHistoryIntegration = { store, restored: store.load(), getDraft: () => "", scope: SCOPE };
    const { result } = renderHook(() => useScopedChat(integration));

    // The PEER's deliberate clear lands after this tab's restore — the
    // raw write removes the gap fields from the shared drawer (the same
    // explicit-clear shape this tab's own clearHistory persists).
    const cleared = JSON.parse(String(storage.getItem(keysA.snapshot))) as Record<string, unknown>;
    delete cleared.historyIncomplete;
    delete cleared.cappedGapFloor;
    storage.setItem(keysA.snapshot, JSON.stringify(cleared));

    // The automatic rotation: this tab's refs are UNCHANGED from their
    // seeds, so the drawer's current (peer-cleared) state carries — the
    // successor never resurrects a protection the peer deliberately
    // cleared.
    gating = true;
    act(() => { result.current.resetContext(); });
    const rotatedId = result.current.getConversationId();
    expect(rotatedId).toBeTruthy();
    gating = false;
    const keysB = await deriveChatHistoryKeys(SCOPE, rotatedId!);
    gating = true;
    await act(async () => { derivationGates[0](keysB!); });

    const successorRaw = JSON.parse(String(storage.getItem(keysB!.snapshot))) as Record<string, unknown>;
    expect(successorRaw.cappedGapFloor).toBeUndefined(); // the peer's clear carried, not the stale restored ref
    expect(successorRaw.historyIncomplete).toBeUndefined();
    expect(storage.getItem(keysA.snapshot)).toBeNull(); // the predecessor drawer was removed
  });
});

// ---------------------------------------------------------------------------
// The explicit clear's gap-state BASELINE: clearHistory resets the refs AND
// re-bases their seeds, so the successor's ordinary saves and flushes OMIT
// (the store carries a peer's protection for the successor drawer) instead
// of passing explicit false/null measured against the PREDECESSOR's seeds.
// The rekey's successor initialization save still passes the reset values
// explicitly — the successor never inherits predecessor protection.
// ---------------------------------------------------------------------------
describe("useChat explicit-clear gap-state baseline (CodeRabbit round 9)", () => {
  beforeEach(() => {
    derivationGates.length = 0;
    derivationRequests.length = 0;
    gating = false;
    derivationFails = false;
    streamGated = false;
    streamGates.length = 0;
  });
  afterEach(() => {
    gating = false;
    derivationFails = false;
    streamGated = false;
    vi.restoreAllMocks();
  });

  it("UT-CONSOLE-CHAT-069: an explicit clear RE-BASES the gap seeds — the successor's ordinary saves carry a peer's protection instead of deleting it", async () => {
    const storage = new MemoryStorage();
    const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
    if (!keysA) throw new Error("key derivation unavailable in test environment");

    const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
    // The tab restores a PROTECTED conversation: the marker set and a
    // checkpoint at rest (its seeds are true/X).
    expect(store.save({ conversationId: CONVERSATION_A, messages: [{ id: "m-069", role: "user", text: "Investigate the alert", timestamp: 1 }], draft: "", phase: undefined, historyIncomplete: true, cappedGapFloor: "2026-12-21T10:00:00Z" })).toBe(true);
    const integration: ChatHistoryIntegration = { store, restored: store.load(), getDraft: () => "retained draft", scope: SCOPE };
    const { result } = renderHook(() => useScopedChat(integration));

    // The explicit clear: the refs reset and the seeds re-base with them;
    // the rekey's successor save creates B clean.
    act(() => { expect(result.current.clearHistory()).toBe(true); });
    const rotatedId = result.current.getConversationId();
    expect(rotatedId).toBeTruthy();
    expect(rotatedId).not.toBe(CONVERSATION_A);
    const keysB = await deriveChatHistoryKeys(SCOPE, rotatedId!);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    const successorSeed = JSON.parse(String(storage.getItem(keysB!.snapshot) ?? "{}")) as Record<string, unknown>;
    expect(successorSeed.draft).toBe("retained draft"); // the successor save ran — non-vacuous below
    expect(successorSeed.historyIncomplete).toBeUndefined(); // no predecessor-protection inheritance
    expect(successorSeed.cappedGapFloor).toBeUndefined();
    expect(storage.getItem(keysA.snapshot)).toBeNull(); // the predecessor drawer was discarded

    // A PEER saves protection for the successor drawer (the raw write — a
    // save is not excluded by the drawer lease; the raw write keeps THIS
    // store's claim).
    const peer = JSON.parse(String(storage.getItem(keysB!.snapshot))) as Record<string, unknown>;
    peer.historyIncomplete = true;
    peer.cappedGapFloor = "2026-12-21T10:00:00Z";
    storage.setItem(keysB!.snapshot, JSON.stringify(peer));

    // This tab's next ordinary save (a completed send): its refs equal the
    // re-based seeds, so the save OMITS and the store carries the peer's
    // protection — pre-fix the dirty-check compared against the
    // PREDECESSOR's seeds and passed explicit false/null, deleting them.
    act(() => { void result.current.sendMessage("post-clear work"); });
    await act(async () => {});
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    const successorFinal = JSON.parse(String(storage.getItem(keysB!.snapshot))) as Record<string, unknown>;
    expect(successorFinal.cappedGapFloor).toBe("2026-12-21T10:00:00Z"); // the peer's checkpoint survived this tab's save
    expect(successorFinal.historyIncomplete).toBe(true); // the peer's marker survived
  });

  // ─── #510: the read-side keyed-loss marker through the hook's seed. ──

  /** The cells' shared raw-snapshot read-back (JSON parse of the drawer bytes). */
  const readRaw = (storage: MemoryStorage, key: string): Record<string, unknown> =>
    JSON.parse(String(storage.getItem(key))) as Record<string, unknown>;

  /** Seeds the legacy-loss shape the #510 hook cells share: a cap+1 raw
   * snapshot (save() can never write one — #493 pre-trims) with TWO
   * complete pairs ascending, so the read-side trim buries the oldest pair
   * and the projection marks the restored view (UT-CONSOLE-510-001's seam).
   * AU-2/AU-3: the trimmed window must never render as complete history. */
  async function seedLegacyLossSnapshot(prefix: string) {
    const storage = new MemoryStorage();
    const keys = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
    if (!keys) throw new Error("key derivation unavailable in test environment");
    storage.setItem(keys.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId: CONVERSATION_A, savedAt: Date.now(),
      messages: [
        { id: `${prefix}-oldest`, role: "agent" as const, text: "t", timestamp: 1, serverMessageId: `mid-${prefix}-oldest`, serverTime: "2026-12-21T09:00:00Z" },
        { id: `${prefix}-anchor`, role: "agent" as const, text: "t", timestamp: 2, serverMessageId: `mid-${prefix}-anchor`, serverTime: "2026-12-21T11:00:00Z" },
        ...Array.from({ length: CHAT_HISTORY_MAX_MESSAGES - 1 }, (_, i) => ({ id: `${prefix}-k-${i}`, role: "agent" as const, text: "t", timestamp: 10 + i })),
      ],
      draft: "", phase: null, interruptedAtSave: false,
      stitchingProvenance: "bridge",
    }));
    const store = createChatHistoryStore({ keys, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
    const restored = store.load();
    expect(restored!.historyIncomplete).toBe(true); // the projection marked the read-side loss
    expect(restored!.storedHistoryIncomplete).toBe(false); // the premise: ref and seed DIFFER at mount
    expect(restored!.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    return { storage, keys, store, restored: restored! };
  }

  it("UT-CONSOLE-CHAT-070 (#510): a read-side count-trim keyed loss persists through the first save after mount — the seed reads the load-time stored marker, not the projected view", async () => {
    const { storage, keys, store, restored } = await seedLegacyLossSnapshot("rd");
    const integration: ChatHistoryIntegration = { store, restored, getDraft: () => "", scope: SCOPE };
    const { result } = renderHook(() => useScopedChat(integration));
    // One act flush suffices: the mount persist effect is synchronous
    // store.save inside a passive effect act flushes (the 069 setTimeout
    // precedent covers the post-sendMessage ASYNC stream, not mount saves).
    await act(async () => {});
    expect(result.current.historyIncomplete).toBe(true); // the live mount renders the note

    // The mount's persist save: the ref (restored true) is dirty against the
    // seed (the load-time stored marker — the legacy bytes carry none), so
    // the save passes explicit true and the marker PERSISTS instead of being
    // carried away from the marker-less legacy bytes.
    const raw = readRaw(storage, keys.snapshot);
    expect(raw.historyIncomplete).toBe(true);
    expect((raw.messages as unknown[]).length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    // The burial stays honest: the evicted pair is absent from the window.
    expect((raw.messages as Array<{ id: string }>).some((m) => m.id === "rd-oldest")).toBe(false);
  });

  it("UT-CONSOLE-CHAT-071 (#510): an AUTOMATIC rotation's successor save carries the read-side marker — the dirty branch of automaticGapInputs, never the carry", async () => {
    // Same legacy-loss shape as 070: the restored view carries the marker
    // while the raw bytes do not, so the seed (the load-time stored value)
    // is dirty against the ref. AU-2/AU-3: pre-fix the rotation's
    // automaticGapInputs took the carried branch (the marker-less raw
    // value) and the marker was silently dropped through the rotation.
    const { storage, keys: keysA, store, restored } = await seedLegacyLossSnapshot("rr");
    const integration: ChatHistoryIntegration = { store, restored, getDraft: () => "", scope: SCOPE };
    const { result } = renderHook(() => useScopedChat(integration));
    await act(async () => {});
    expect(result.current.historyIncomplete).toBe(true);
    // Branch isolation (ensemble 4/4): the mount save has already
    // persisted true into drawer A, so the carry would ALSO pass true —
    // clear the marker from A's bytes first; the carry now reads false, so
    // a true successor proves the DIRTY branch (the ref) won.
    const clearedA = readRaw(storage, keysA.snapshot);
    delete clearedA.historyIncomplete;
    storage.setItem(keysA.snapshot, JSON.stringify(clearedA));
    expect(readRaw(storage, keysA.snapshot).historyIncomplete).toBeUndefined(); // the premise, verified pre-rotation

    // The automatic rotation (resetContext): the successor save's
    // automaticGapInputs takes the DIRTY branch (ref !== seed) and passes
    // the ref's true — the marker survives into the successor drawer.
    gating = true;
    act(() => { result.current.resetContext(); });
    expect(derivationGates).toHaveLength(1);
    const rotatedId = result.current.getConversationId();
    expect(rotatedId).toBeTruthy();
    expect(rotatedId).not.toBe(CONVERSATION_A);
    gating = false;
    const keysB = await deriveChatHistoryKeys(SCOPE, rotatedId!);
    if (!keysB) throw new Error("key derivation unavailable in test environment");
    gating = true;
    await act(async () => { derivationGates[0](keysB); });
    const successorRaw = readRaw(storage, keysB.snapshot);
    expect(successorRaw.historyIncomplete).toBe(true); // the read-side marker survived the rotation via the ref, not the carry
    expect((successorRaw.messages as unknown[]).length).toBe(CHAT_HISTORY_MAX_MESSAGES);
  });

  it("UT-CONSOLE-CHAT-072 (#510 race closure): a peer marker written between load and mount survives this tab's first save — the seed reads the load-time bytes, never a fresh read", async () => {
    const storage = new MemoryStorage();
    const keysA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
    if (!keysA) throw new Error("key derivation unavailable in test environment");

    // A marker-less under-cap snapshot: this tab restores with NO marker
    // (projected and stored both false) — then a PEER saves protection
    // into the same drawer AFTER this tab's load() but BEFORE its first
    // render (the setPrepared window). AU-2/AU-3 + CC6.1: the omit-carry
    // path must preserve the peer's marker; a fresh-read seed would see
    // true against the restored view's false ref, pass explicit false,
    // and clear it.
    storage.setItem(keysA.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId: CONVERSATION_A, savedAt: Date.now(),
      messages: [{ id: "rc-m1", role: "user", text: "peer-shared work", timestamp: 1 }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    const store = createChatHistoryStore({ keys: keysA, conversationId: CONVERSATION_A, storage: storage as unknown as Storage });
    const restored = store.load();
    expect(restored!.historyIncomplete).toBeUndefined();
    expect(restored!.storedHistoryIncomplete).toBe(false);

    // The peer's write lands inside the load→mount window.
    const peerBytes = readRaw(storage, keysA.snapshot);
    peerBytes.historyIncomplete = true;
    storage.setItem(keysA.snapshot, JSON.stringify(peerBytes));

    // A draft only THIS tab's mount save would write — proving the save
    // ran (the peer's bytes alone cannot satisfy it; ensemble 2/4: without
    // this the final marker assertion passes even if the save never fired).
    const integration: ChatHistoryIntegration = { store, restored, getDraft: () => "this tab draft", scope: SCOPE };
    const { result } = renderHook(() => useScopedChat(integration));
    // One act flush suffices (same mount-effect reasoning as 070).
    await act(async () => {});
    expect(result.current.historyIncomplete).toBe(false); // this tab's own view is marker-free

    // This tab's mount save RAN (the draft landed) and OMITTED (ref == seed,
    // both from the load-time bytes) — the carry preserved the peer's fresh
    // protection.
    const raw = readRaw(storage, keysA.snapshot);
    expect(raw.draft).toBe("this tab draft"); // the save definitely ran
    expect(raw.historyIncomplete).toBe(true); // the peer's marker survived
  });

  it("UT-CONSOLE-CHAT-073 (#510): the EXPLICIT clear resets the mount-dirty marker — the fresh successor inherits no read-side loss", async () => {
    // The new mount state (ref true, seed false — a read-side projection
    // loss) through the explicit clear: the REF reset is pinned HERE (this
    // fixture's seed is already false, so the seed re-base itself is a
    // no-op — 069 owns the seed re-base with its stored-true shape); the
    // successor drawer starts clean and a later ordinary save does not
    // resurrect the loss.
    const { storage, store, restored } = await seedLegacyLossSnapshot("rx");
    const integration: ChatHistoryIntegration = { store, restored, getDraft: () => "retained draft", scope: SCOPE };
    const { result } = renderHook(() => useScopedChat(integration));
    await act(async () => {});
    expect(result.current.historyIncomplete).toBe(true); // dirty at mount
    act(() => { expect(result.current.clearHistory()).toBe(true); });
    const rotatedId = result.current.getConversationId();
    expect(rotatedId).toBeTruthy();
    expect(rotatedId).not.toBe(CONVERSATION_A);
    const keysB = await deriveChatHistoryKeys(SCOPE, rotatedId!);
    if (!keysB) throw new Error("key derivation unavailable in test environment");
    // Poll for the successor seed (the async derivation/rekey save), never
    // a fixed wall-clock sleep — a loaded runner must flake nowhere.
    await waitFor(() => { expect(readRaw(storage, keysB.snapshot).draft).toBe("retained draft"); });
    expect(readRaw(storage, keysB.snapshot).historyIncomplete).toBeUndefined(); // no read-side-loss inheritance
    // A later ordinary save from this mount stays clean — the re-based
    // ref does not resurrect the loss. The sent text proves the save RAN
    // (a vacuous pass reads the already-undefined field).
    act(() => { void result.current.sendMessage("post-clear work"); });
    await waitFor(() => {
      const final = readRaw(storage, keysB.snapshot) as { messages?: Array<{ text: string }> };
      expect(final.messages?.some((m) => m.text === "post-clear work")).toBe(true);
    });
    expect(readRaw(storage, keysB.snapshot).historyIncomplete).toBeUndefined();
  });
});
