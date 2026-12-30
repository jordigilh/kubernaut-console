import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPresenter, PageLifetimeChatOwnerProvider, ScopedChatOwnerProvider } from "./ChatContainer";
import { GlobalIdentityChip } from "./GlobalIdentityChip";
import { makeChipAuth } from "./banner-chip-test-support";
import {
  CHAT_HISTORY_OWNERS_KEY,
  CHAT_HISTORY_TTL_MS,
  createChatHistoryStore,
  deriveChatHistoryKeys,
  deriveChatHistoryScopeKeys,
  isSessionFenceKey,
  sessionFenceKeyOf,
  sweepScopedChatHistory,
  writeSessionFenceThenSweep,
  type ChatHistoryScope,
} from "../lib/chat-history-store";
import { AuthContext, type AuthLifecycle } from "../providers/auth";

// Fixture pass: edge probes for the handleSignOut session-fence write.
// One cell per probed edge; the harness mirrors ChatContainer.auth.test.tsx
// (cells IT-CONSOLE-AUTH-007/008/009 — do not duplicate them, they own the
// pagehide arms). Each cell uses a DISTINCT draft string: the file's storage
// is shared, and a whole-storage scan in one cell must not depend on another.

beforeAll(() => {
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});

// The runner clears nothing between cells; several cells sweep mode-all or
// leave sentinels behind, so every cell clears explicitly.
beforeEach(() => {
  localStorage.clear();
});

const requireScopeKeys = async (scope: ChatHistoryScope) => {
  const scopeKeys = await deriveChatHistoryScopeKeys(scope);
  if (!scopeKeys) throw new Error("scope-key derivation unavailable in the test environment");
  return scopeKeys;
};

// 3-segment drawer keys only: the 2-segment session-fence sentinel lives at
// prefix-minus-colon and matches a naive prefix test (the 007/008 convention).
const drawerKeysUnderPrefix = async (scope: ChatHistoryScope): Promise<string[]> => {
  const prefix = (await requireScopeKeys(scope)).drawerPrefix;
  const drawers: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i)!;
    if (key.startsWith(prefix) && !isSessionFenceKey(key)) drawers.push(`${key} => ${localStorage.getItem(key)}`);
  }
  return drawers;
};

const typeKeptDraft = async (text: string): Promise<void> => {
  const textarea = (await screen.findByLabelText("Type your message")) as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: text } });
};

// Macrotask turns settle the rekey's promise chain (the 007/008 convention:
// generous flush count, still no fixed real-time sleep).
const settleRekeyWindow = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

const lifecycleWith = (invalidate: (reason?: string) => boolean): AuthLifecycle => ({ generation: 1, isCurrent: () => true, invalidate, observeBackendIncarnation: vi.fn() });

describe("ChatContainer #505 fixture pass — post-sweep successor-persist fence edges", () => {
  it("UT-CONSOLE-505-FP-001 [FedRAMP AU-2/AU-3; SOC 2 CC6.1; ASVS V5.1]: the visibilitychange-hidden flush is refused after sign-out (blocked arm — same refusal as pagehide)", async () => {
    // Edge: the SECOND unload flush listener. pagehide is pinned by
    // IT-CONSOLE-AUTH-007; the visibilitychange arm must hit the same
    // save() refusal through its own listener registration. jsdom never
    // leaves "visible" on its own, so the hidden state is mocked.
    const scope: ChatHistoryScope = { source: "https://kubernaut.example.com", principal: "issuer\0sre-user", session: "sess-505fp1" };
    const invalidate = vi.fn(() => false);
    render(
      <AuthContext.Provider value={{ ...makeChipAuth(), lifecycle: lifecycleWith(invalidate) }}>
        <ScopedChatOwnerProvider scope={scope}>
          <ChatPresenter />
          <GlobalIdentityChip />
        </ScopedChatOwnerProvider>
      </AuthContext.Provider>,
    );
    const link = await screen.findByRole("link", { name: /sign out as/i });
    await typeKeptDraft("secret-fp1-draft");
    // Positive control FIRST (non-vacuity): the visibilitychange listener is
    // registered and its flush WRITES synchronously while the store is
    // unfenced. The assertion runs IMMEDIATELY after the single dispatch —
    // the 250ms draft debounce cannot have fired yet (typed <250ms ago), so
    // only the listener's flush can have written the drawer.
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    try {
      fireEvent(document, new Event("visibilitychange"));
      const flushed = await drawerKeysUnderPrefix(scope);
      expect(flushed.join("\n")).toContain("secret-fp1-draft");
    } finally {
      delete (document as { visibilityState?: string }).visibilityState;
    }
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    fireEvent(link, click);
    expect(click.defaultPrevented).toBe(true);
    await settleRekeyWindow();
    // Diagnostic pin: the fix's fence write must have landed (if this fails
    // while the drawer assertion also fails, the sign-out raced the owner's
    // async key derivation and the guard skipped the fence).
    const fp1ScopeKeys = await requireScopeKeys(scope);
    expect(localStorage.getItem(sessionFenceKeyOf(fp1ScopeKeys.drawerPrefix))).not.toBeNull();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    try {
      fireEvent(document, new Event("visibilitychange"));
    } finally {
      delete (document as { visibilityState?: string }).visibilityState;
    }
    const drawers = await drawerKeysUnderPrefix(scope);
    expect(drawers.join("\n")).not.toContain("secret-fp1-draft");
  });

  it("UT-CONSOLE-505-FP-002: sign-out on a page-memory owner (no keys, no store) neither blocks navigation, nor surfaces an error, nor writes a session sentinel (keys-absent skip arm)", async () => {
    // Edge: the `history?.keys` guard's false branch. A page-memory owner
    // has neither store nor keys; the fence write must skip. The outcomes
    // assert the skip's OBSERVABLE contract (handleSignOut's own catch makes
    // a bare not.toThrow vacuous): navigation unblocked, no error banner,
    // no new sentinel anywhere.
    render(
      <AuthContext.Provider value={makeChipAuth()}>
        <PageLifetimeChatOwnerProvider>
          <ChatPresenter />
          <GlobalIdentityChip />
        </PageLifetimeChatOwnerProvider>
      </AuthContext.Provider>,
    );
    const link = await screen.findByRole("link", { name: /sign out as/i });
    await typeKeptDraft("secret-fp2-draft");
    // Storage is cleared per cell (beforeEach); the baseline capture is
    // belt-and-braces — the sign-out must write NO NEW sentinel even if a
    // future edit reintroduces cross-cell leakage.
    const fenceKeysBefore = new Set<string>();
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      if (isSessionFenceKey(key)) fenceKeysBefore.add(key);
    }
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    fireEvent(link, click);
    expect(click.defaultPrevented).toBe(false);
    await settleRekeyWindow();
    // The observable contract of the skip arm, asserted AFTER the async
    // window settles: navigation stayed unblocked, no error banner surfaced,
    // and no NEW sentinel landed anywhere.
    expect(screen.queryByText(/unable to clear conversation history/i)).toBeNull();
    fireEvent(window, new Event("pagehide"));
    const fenceKeysAfter: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      if (isSessionFenceKey(key) && !fenceKeysBefore.has(key)) fenceKeysAfter.push(key);
    }
    expect(fenceKeysAfter).toEqual([]);
    // Non-vacuity: the page-memory owner never persisted the typed draft —
    // the skip arm left nothing at rest (a page-memory owner has no store).
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      expect(`${key} => ${localStorage.getItem(key)}`).not.toContain("secret-fp2-draft");
    }
  });

  it("UT-CONSOLE-505-FP-003 [FedRAMP AU-2/AU-3; SOC 2 CC6.1; ASVS V5.1]: a peer-tab store (same prefix, different conversation) has its saves refused after the sentinel lands", async () => {
    // Edge: the sentinel is a STORAGE key, so a peer tab reads it through
    // save()'s gate on every write. A second store instance under the SAME
    // drawerPrefix but a DIFFERENT conversation must be refused after
    // sign-out — with an unfenced scope as the positive control, proving
    // the refusal is the sentinel and not the save shape.
    const fencedScope: ChatHistoryScope = { source: "https://kubernaut.example.com", principal: "issuer\0sre-user", session: "sess-505fp3" };
    const openScope: ChatHistoryScope = { source: "https://kubernaut.example.com", principal: "issuer\0sre-user", session: "sess-505fp3b" };
    const invalidate = vi.fn(() => false);
    render(
      <AuthContext.Provider value={{ ...makeChipAuth(), lifecycle: lifecycleWith(invalidate) }}>
        <ScopedChatOwnerProvider scope={fencedScope}>
          <ChatPresenter />
          <GlobalIdentityChip />
        </ScopedChatOwnerProvider>
      </AuthContext.Provider>,
    );
    const link = await screen.findByRole("link", { name: /sign out as/i });
    await typeKeptDraft("secret-fp3-draft");
    fireEvent(link, new MouseEvent("click", { bubbles: true, cancelable: true }));
    await settleRekeyWindow();
    // The sentinel must have landed at the fenced scope's prefix.
    const fencedScopeKeys = await requireScopeKeys(fencedScope);
    expect(localStorage.getItem(sessionFenceKeyOf(fencedScopeKeys.drawerPrefix))).not.toBeNull();
    const peerConversationId = "55555555-5555-4555-8555-555555555555";
    const peerKeys = await deriveChatHistoryKeys(fencedScope, peerConversationId);
    if (!peerKeys) throw new Error("key derivation unavailable in the test environment");
    const peer = createChatHistoryStore({ keys: peerKeys, tabId: "tab-peer" });
    expect(peer.save({ conversationId: peerConversationId, messages: [], draft: "peer-tab-secret-draft", phase: undefined })).toBe(false);
    expect(localStorage.getItem(peerKeys.snapshot)).toBeNull();
    // Positive control: the SAME save shape succeeds on an unfenced scope.
    const controlKeys = await deriveChatHistoryKeys(openScope, peerConversationId);
    if (!controlKeys) throw new Error("key derivation unavailable in the test environment");
    const control = createChatHistoryStore({ keys: controlKeys, tabId: "tab-control" });
    expect(control.save({ conversationId: peerConversationId, messages: [], draft: "peer-tab-secret-draft", phase: undefined })).toBe(true);
    expect(localStorage.getItem(controlKeys.snapshot)).not.toBeNull();
  });

  it("UT-CONSOLE-505-FP-004 [SOC 2 CC6.1]: the accepted refreshOwnClaim residual lands only content-free timestamp claims after the sentinel (no draft text, no messages)", async () => {
    // Edge: refreshOwnClaim (the 45s pane heartbeat) is NOT fence-gated —
    // the DD names this residual as accepted BECAUSE claim entries carry no
    // conversation content. This cell pins that boundary: after the
    // production fence-first sign-out sequence, the claim writes under the
    // outgoing drawer key are pure timestamps, and nothing at rest carries
    // the secret.
    const scope: ChatHistoryScope = { source: "https://kubernaut.example.com", principal: "issuer\0sre-user", session: "sess-505fp4" };
    const conversationId = "66666666-6666-4666-8666-666666666666";
    const keys = await deriveChatHistoryKeys(scope, conversationId);
    if (!keys) throw new Error("key derivation unavailable in the test environment");
    const store = createChatHistoryStore({ keys });
    expect(store.save({ conversationId, messages: [], draft: "secret-fp4-draft", phase: undefined })).toBe(true);
    // The production sign-out sequence: fence FIRST (the D9 fence-first
    // discipline — writeSessionFenceThenSweep's own ordering), then the
    // mode-all sweep.
    writeSessionFenceThenSweep(localStorage, keys.drawerPrefix, Date.now(), () => sweepScopedChatHistory(localStorage, { mode: "all" }));
    expect(localStorage.getItem(keys.snapshot)).toBeNull();
    // A peer-tab heartbeat store refreshing its claim AFTER the sentinel.
    const heartbeatTabId = "tab-heartbeat-fp4";
    const heartbeat = createChatHistoryStore({ keys, tabId: heartbeatTabId });
    expect(() => heartbeat.refreshOwnClaim()).not.toThrow();
    const claimKeys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      if (key.startsWith(`${CHAT_HISTORY_OWNERS_KEY}:`) && key.includes(keys.snapshot) && key.includes(heartbeatTabId)) claimKeys.push(key);
    }
    // The residual actually landed under THIS tab's claim (otherwise the
    // cell passes vacuously on some other tab's pre-existing claim).
    expect(claimKeys.length).toBeGreaterThan(0);
    for (const key of claimKeys) {
      expect(localStorage.getItem(key)).toMatch(/^\d+$/);
    }
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      expect(`${key} => ${localStorage.getItem(key)}`).not.toContain("secret-fp4-draft");
    }
  });

  it("UT-CONSOLE-505-FP-005 [FedRAMP AU-2/AU-3]: a STALE sentinel (older than CHAT_HISTORY_TTL_MS, or beyond clock skew) does NOT block a fresh save — the fence is TTL-bounded", async () => {
    // Edge: the fence's TTL bound. A legitimate later session must not be
    // permanently bricked by an expired sentinel: the save-time gate reads
    // the sentinel as unfenced once its timestamp is at/beyond the TTL (or
    // future beyond the 5-minute skew window — the unexported
    // CLOCK_SKEW_MS in chat-history-store.ts). The FRESH-sentinel control
    // first proves the gate DOES fence (both directions pinned).
    const scope: ChatHistoryScope = { source: "https://kubernaut.example.com", principal: "issuer\0sre-user", session: "sess-505fp5" };
    const scopeKeys = await requireScopeKeys(scope);
    const conversationId = "77777777-7777-4777-8777-777777777777";
    const freshKeys = await deriveChatHistoryKeys(scope, conversationId);
    if (!freshKeys) throw new Error("key derivation unavailable in the test environment");
    // Control: a FRESH sentinel refuses the save (the gate is live).
    writeSessionFenceThenSweep(localStorage, scopeKeys.drawerPrefix, Date.now(), () => undefined);
    const freshStore = createChatHistoryStore({ keys: freshKeys, tabId: "tab-fresh" });
    expect(freshStore.save({ conversationId, messages: [], draft: "fresh-session-draft", phase: undefined })).toBe(false);
    // Stale arm: at/beyond the TTL the same gate reads unfenced.
    writeSessionFenceThenSweep(localStorage, scopeKeys.drawerPrefix, Date.now() - CHAT_HISTORY_TTL_MS, () => undefined);
    const staleStore = createChatHistoryStore({ keys: freshKeys, tabId: "tab-stale" });
    expect(staleStore.save({ conversationId, messages: [], draft: "fresh-session-draft", phase: undefined })).toBe(true);
    expect(localStorage.getItem(freshKeys.snapshot)).toContain("fresh-session-draft");
    // Future-skew arm: a sentinel stamped FAR beyond the skew window (a
    // tampered/garbage future timestamp) is equally unfenced. The margin
    // over now + CLOCK_SKEW_MS must exceed the test's own wall-clock drift
    // — a +1ms boundary stamp flips back to "within skew" once save()'s
    // read happens a millisecond later.
    writeSessionFenceThenSweep(localStorage, scopeKeys.drawerPrefix, Date.now() + 60 * 60 * 1000, () => undefined);
    const skewConversationId = "88888888-8888-4888-8888-888888888888";
    const skewKeys = await deriveChatHistoryKeys(scope, skewConversationId);
    if (!skewKeys) throw new Error("key derivation unavailable in the test environment");
    const skewStore = createChatHistoryStore({ keys: skewKeys, tabId: "tab-skew" });
    expect(skewStore.save({ conversationId: skewConversationId, messages: [], draft: "fresh-session-draft", phase: undefined })).toBe(true);
    expect(localStorage.getItem(skewKeys.snapshot)).toContain("fresh-session-draft");
    // Cleanup: the deliberately-skewed sentinel must not leak into any
    // later cell enumerating fence keys under this prefix. All three arms
    // wrote the SAME key (one sentinel per prefix — setItem overwrites),
    // so this single removal clears every stamp the cell wrote; the
    // assertion pins that no sentinel remains.
    localStorage.removeItem(sessionFenceKeyOf(scopeKeys.drawerPrefix));
    expect(localStorage.getItem(sessionFenceKeyOf(scopeKeys.drawerPrefix))).toBeNull();
  });
});
