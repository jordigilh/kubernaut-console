import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../hooks/useChat";
import {
  CHAT_HISTORY_DRAWER_PREFIX,
  CHAT_HISTORY_MAX_BYTES,
  CHAT_HISTORY_MAX_MESSAGES,
  CHAT_HISTORY_OWNER_LEASE_MS,
  CHAT_HISTORY_OWNERS_KEY,
  CHAT_HISTORY_PREFIX,
  CHAT_HISTORY_PROVISIONAL_PREFIX,
  CHAT_HISTORY_PROVISIONAL_TTL_MS,
  CHAT_HISTORY_TOMBSTONE_KEY,
  CHAT_HISTORY_TTL_MS,
  CHAT_HISTORY_VERSION,
  clearChatHistoryTombstone,
  createChatHistoryStore,
  deriveChatHistoryKeys,
  deriveChatHistoryScopeKeys,
  discoverDrawerByRrId,
  discoverMostRecentDrawer,
  readChatHistoryDrawer,
  fenceSessionDrawers,
  getChatHistoryTabId,
  hasChatHistoryTombstone,
  isChatHistoryFenced,
  isHistorySnapshotMessage,
  isIdentityLossSweepReason,
  removeSessionDrawers,
  sessionFenceKeyOf,
  sweepExpiredChatHistory,
  sweepScopedChatHistory,
  sweepStalePartitions,
  writeChatHistoryTombstone,
  writeSessionFenceStrict,
  writeSessionFenceThenSweep,
  type ChatHistoryKeys,
  type ChatHistoryStorage,
} from "./chat-history-store";

class MemoryStorage implements ChatHistoryStorage {
  private values = new Map<string, string>();
  failOn?: (key: string) => boolean;
  failRead?: (key: string) => boolean;
  /** Simulates a full origin: writes fail with QuotaExceededError while the predicate holds. */
  quotaOn?: (key: string) => boolean;
  get length() { return this.values.size; }
  key(index: number): string | null { return Array.from(this.values.keys())[index] ?? null; }
  getItem(key: string): string | null {
    if (this.failRead?.(key)) throw new DOMException("denied", "SecurityError");
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.failOn?.(key)) throw new DOMException("denied", "SecurityError");
    if (this.quotaOn?.(key)) throw new DOMException("quota", "QuotaExceededError");
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    if (this.failOn?.(key)) throw new DOMException("denied", "SecurityError");
    this.values.delete(key);
  }
}

const SCOPE = { source: "https://af.example", principal: "issuer\u0000subject", session: "sess-1" };
const OTHER_PRINCIPAL = { source: SCOPE.source, principal: "issuer\u0000other", session: "sess-9" };
// ADR-014 §2: drawer conversations. UUIDv4, matching createPageChatSession.
const CONVERSATION_A = "11111111-1111-4111-8111-111111111111";
const CONVERSATION_B = "22222222-2222-4222-8222-222222222222";

let storage: MemoryStorage;
let keys: ChatHistoryKeys;
let otherKeys: ChatHistoryKeys;
let now: number;
const clock = () => now;

const message = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `msg-${Math.random().toString(36).slice(2)}`,
  role: "agent",
  text: "hello",
  timestamp: 1234,
  ...overrides,
});

beforeEach(async () => {
  storage = new MemoryStorage();
  now = 1_000_000;
  const derived = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
  const other = await deriveChatHistoryKeys(OTHER_PRINCIPAL, CONVERSATION_A);
  if (!derived || !other) throw new Error("key derivation unavailable in test environment");
  keys = derived;
  otherKeys = other;
});

/** Gate round: the raw-snapshot probe pattern was repeated per cell — ONE
 * generic reader plus ONE named view shape. The storage param is
 * STRUCTURAL (the suites' MemoryStorage double does not implement the
 * full Storage interface — the minimum getItem surface is all the reader
 * needs); the named view carries every field the 007 cells read (draft
 * included), and cells needing STILL more keep their own wider inline
 * shapes. */
type RawSnapshotView = { messages: Array<Record<string, unknown>>; draft?: string; stitchingProvenance?: string };

function readRawSnapshot<T>(storage: { getItem(key: string): string | null }, keys: { snapshot: string }): T {
  const raw = storage.getItem(keys.snapshot);
  // Descriptive failure (gate round: the non-null assertion crashed with
  // an opaque JSON.parse(null) when a save silently failed — this names
  // the real cause: the snapshot was never written).
  if (raw === null) throw new Error(`raw snapshot absent under ${keys.snapshot} — the save never landed`);
  return JSON.parse(raw) as T;
}

describe("deriveChatHistoryKeys (ADR-014 §2 conversation-keyed drawers)", () => {
  it("derives distinct drawers per conversation and per session, sharing the session's drawer segment", async () => {
    const rotated = await deriveChatHistoryKeys({ ...SCOPE, session: "sess-2" }, CONVERSATION_A);
    const otherConversation = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    expect(rotated).not.toBeNull();
    expect(otherConversation).not.toBeNull();
    // Distinct drawers per conversation (no rewrite races between panes).
    expect(otherConversation!.snapshot).not.toBe(keys.snapshot);
    // Distinct per session; same {source, principal} keeps the tombstone
    // segment (scope ownership), and each session gets its own segment.
    expect(rotated!.snapshot).not.toBe(keys.snapshot);
    expect(rotated!.tombstone).toBe(keys.tombstone);
    expect(rotated!.drawerPrefix).not.toBe(keys.drawerPrefix);
    // Same session: every conversation drawer shares the drawer segment.
    expect(otherConversation!.drawerPrefix).toBe(keys.drawerPrefix);
    expect(keys.snapshot.startsWith(keys.drawerPrefix)).toBe(true);
    // Round 15 A1 (review 6374708954): drawers live under their OWN prefix —
    // the merge-base console's sweep predicate
    // (`startsWith("kubernaut-console-history-v1:")`) can never match, fence,
    // or delete them (rollback data loss).
    expect(keys.snapshot.startsWith(CHAT_HISTORY_DRAWER_PREFIX)).toBe(true);
    expect(keys.snapshot.startsWith(CHAT_HISTORY_PREFIX)).toBe(false);
    expect(keys.drawerPrefix.startsWith(CHAT_HISTORY_PREFIX)).toBe(false);
    expect(otherKeys.tombstone).not.toBe(keys.tombstone);
    // A legacy pre-drawer key (no conversation segment) never matches the
    // drawer prefix — the old format is treated as absent (ADR-014 §2).
    const legacy = `${CHAT_HISTORY_PREFIX}${keys.tombstone}:${keys.drawerPrefix.slice(CHAT_HISTORY_PREFIX.length + keys.tombstone.length + 1).replace(/:$/, "")}`;
    expect(legacy.startsWith(keys.drawerPrefix)).toBe(false);
  });

  it("rollback boundary: a merge-base sweep predicate cannot delete v2 drawers (round 15 A1)", async () => {
    // UT-CONSOLE-CHS-101 — control objective: OWASP ASVS V4.1.2 (client-side
    // data at rest survives reader-version rollback).
    const drawer = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
    storage.setItem(drawer!.snapshot, JSON.stringify({
      version: 1, conversationId: CONVERSATION_A, savedAt: now,
      messages: [], draft: "", phase: null, interruptedAtSave: false,
    }));
    const legacyKey = `${CHAT_HISTORY_PREFIX}${keys.tombstone}:${"a".repeat(64)}`;
    storage.setItem(legacyKey, "{}");
    // The merge-base console's sweep predicate, replicated verbatim: every
    // key matching the v1 prefix is condemned on mount/principal sweep.
    const doomedByLegacyReader: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && key.startsWith("kubernaut-console-history-v1:")) doomedByLegacyReader.push(key);
    }
    for (const key of doomedByLegacyReader) storage.removeItem(key);
    // The drawer SURVIVES the rolled-back reader; the legacy entry is gone
    // exactly as the old console would have swept it.
    expect(storage.getItem(drawer!.snapshot)).not.toBeNull();
    expect(storage.getItem(legacyKey)).toBeNull();
  });

  it("returns null when crypto.subtle is unavailable (non-secure context)", async () => {
    const subtle = globalThis.crypto.subtle;
    vi.stubGlobal("crypto", { ...globalThis.crypto, subtle: undefined });
    try {
      expect(await deriveChatHistoryKeys(SCOPE, CONVERSATION_A)).toBeNull();
      expect(await deriveChatHistoryScopeKeys(SCOPE)).toBeNull();
    } finally {
      vi.stubGlobal("crypto", { ...globalThis.crypto, subtle });
      vi.unstubAllGlobals();
    }
  });
});

describe("discoverMostRecentDrawer (ADR-014 §2 dock-restore rule)", () => {
  const seedDrawer = (key: string, conversationId: string, savedAt: number, text = "saved") => {
    storage.setItem(key, JSON.stringify({
      version: 1, conversationId, savedAt, messages: [{ id: "m1", role: "user", text, timestamp: 1 }], draft: "", phase: null, interruptedAtSave: false,
    }));
  };

  it("returns the most recently saved drawer and its conversation id", async () => {
    const drawerA = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
    const drawerB = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    seedDrawer(drawerA!.snapshot, CONVERSATION_A, now - 1000);
    seedDrawer(drawerB!.snapshot, CONVERSATION_B, now - 10);
    const discovered = discoverMostRecentDrawer(storage, keys, now);
    expect(discovered).not.toBeNull();
    expect(discovered!.key).toBe(drawerB!.snapshot);
    expect(discovered!.conversationId).toBe(CONVERSATION_B);
    expect(discovered!.savedAt).toBe(now - 10);
  });

  it("skips malformed/oversized/fenced drawers, ignores legacy and foreign-scope keys, ranks only loadable snapshots, and returns null when none qualify", async () => {
    // CodeRabbit #360 round 3: fixtures DISTINGUISH the checks — the legacy
    // and foreign keys hold VALID newer snapshots (so a discovery that
    // stopped checking the session prefix FAILS), a valid sibling exists in
    // the denied-read case (so a discovery that wrongly continues scanning
    // FAILS), and an oversized drawer exercises the byte cap.
    const foreignDrawer = await deriveChatHistoryKeys(OTHER_PRINCIPAL, CONVERSATION_A);
    // Malformed JSON and a non-UUID conversationId are skipped.
    storage.setItem(`${keys.drawerPrefix}deadbeef`, "{not json");
    storage.setItem(`${keys.drawerPrefix}cafebabe`, JSON.stringify({ version: 1, conversationId: "not-a-uuid", savedAt: now }));
    // A legacy pre-drawer key holds a VALID newer snapshot — only the
    // session-prefix check keeps it out.
    storage.setItem(`${CHAT_HISTORY_PREFIX}${keys.tombstone}:sessionhash-only`, JSON.stringify({ version: 1, conversationId: CONVERSATION_A, savedAt: now }));
    // Another principal's key also holds a VALID newer snapshot.
    seedDrawer(foreignDrawer!.snapshot, CONVERSATION_A, now);
    expect(discoverMostRecentDrawer(storage, keys, now)).toBeNull();
    // An expired or future-tampered drawer is never a restore candidate.
    const expired = CHAT_HISTORY_TTL_MS + 1000;
    storage.setItem(keys.snapshot, JSON.stringify({ version: 1, conversationId: CONVERSATION_A, savedAt: now - expired }));
    storage.setItem(`${keys.drawerPrefix}ffff`, JSON.stringify({ version: 1, conversationId: CONVERSATION_B, savedAt: now + 10 * 60 * 1000 + 1 }));
    expect(discoverMostRecentDrawer(storage, keys, now)).toBeNull();
    // An oversized snapshot is skipped by the byte cap (a valid shape under
    // it still restores). Round 15 M6 (review 6374708954): the rejected
    // drawer is STRICTLY NEWER and the winner is a COMPLETE, load-eligible
    // snapshot — the case fails if the byte-cap check is removed.
    const oversized = `${keys.drawerPrefix}aaaa`;
    storage.setItem(oversized, JSON.stringify({
      version: 1, conversationId: CONVERSATION_A, savedAt: now,
      messages: [{ id: "m1", role: "user", text: "x".repeat(CHAT_HISTORY_MAX_BYTES), timestamp: 1 }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    const eligibleOlder = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    seedDrawer(eligibleOlder!.snapshot, CONVERSATION_B, now - 5000);
    const discoveredWithSibling = discoverMostRecentDrawer(storage, keys, now);
    expect(discoveredWithSibling).not.toBeNull();
    expect(discoveredWithSibling!.key).toBe(eligibleOlder!.snapshot);
    // A FENCED drawer is never a candidate (CodeRabbit #360 round 3): it
    // was discarded by close — and a fenced NEWER drawer must not mask a
    // valid older sibling.
    writeChatHistoryTombstone(storage, eligibleOlder!.snapshot, now);
    const older = await deriveChatHistoryKeys(SCOPE, CONVERSATION_A);
    seedDrawer(older!.snapshot, CONVERSATION_A, now - 6000);
    const discoveredPastFence = discoverMostRecentDrawer(storage, keys, now);
    expect(discoveredPastFence).not.toBeNull();
    expect(discoveredPastFence!.key).toBe(older!.snapshot);
    // A denied read aborts discovery (fail closed), never guesses — with a
    // VALID third sibling present (round 16 R16-14: the byte-cap winner is
    // fenced and the previous winner denied, so a scan that wrongly
    // CONTINUED would find it; with reads enabled it must).
    const CONVERSATION_C = "33333333-3333-4333-8333-333333333333";
    const CONVERSATION_D = "44444444-4444-4444-8444-444444444444";
    const eligibleThird = await deriveChatHistoryKeys(SCOPE, CONVERSATION_D);
    seedDrawer(eligibleThird!.snapshot, CONVERSATION_D, now - 5500);
    const discoveredThird = discoverMostRecentDrawer(storage, keys, now);
    expect(discoveredThird).not.toBeNull();
    expect(discoveredThird!.key).toBe(eligibleThird!.snapshot);
    storage.failRead = (key) => key === eligibleThird!.snapshot;
    expect(discoverMostRecentDrawer(storage, keys, now)).toBeNull();
    storage.failRead = undefined;
    // A WRONG-VERSION newer drawer must not mask a valid older sibling.
    // Round 15 M6: the sibling stays UNFENCED and discovery must RETURN it —
    // removing the version check makes the strictly-newer drawer win.
    // (CONVERSATION_C: a distinct key — CONVERSATION_A's key was fenced above.)
    storage.setItem(`${keys.drawerPrefix}vvvv`, JSON.stringify({ version: 2, conversationId: CONVERSATION_C, savedAt: now, messages: [], draft: "", phase: null, interruptedAtSave: false }));
    writeChatHistoryTombstone(storage, older!.snapshot, now);
    writeChatHistoryTombstone(storage, eligibleThird!.snapshot, now);
    const versionSibling = await deriveChatHistoryKeys(SCOPE, CONVERSATION_C);
    seedDrawer(versionSibling!.snapshot, CONVERSATION_C, now - 7000);
    const discoveredPastVersion = discoverMostRecentDrawer(storage, keys, now);
    expect(discoveredPastVersion).not.toBeNull();
    expect(discoveredPastVersion!.key).toBe(versionSibling!.snapshot);
    writeChatHistoryTombstone(storage, versionSibling!.snapshot, now);
    // Round 16 R16-15 (CodeRabbit re-review): a DECISION-CRITICAL field
    // (workflowOptions) rejects the snapshot at DISCOVERY too — the older
    // eligible sibling restores instead of a paneless dock. Control
    // objective: FedRAMP AU-3.
    const CONVERSATION_E = "55555555-5555-4555-8555-555555555555";
    storage.setItem(`${keys.drawerPrefix}wwww`, JSON.stringify({
      version: 1, conversationId: CONVERSATION_E, savedAt: now - 100,
      messages: [{ id: "m1", role: "agent", text: "t", timestamp: 1, workflowOptions: [{ id: "w" }] }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    const decisionSibling = await deriveChatHistoryKeys(SCOPE, CONVERSATION_E);
    seedDrawer(decisionSibling!.snapshot, CONVERSATION_E, now - 7500);
    const discoveredPastDecisionField = discoverMostRecentDrawer(storage, keys, now);
    expect(discoveredPastDecisionField).not.toBeNull();
    expect(discoveredPastDecisionField!.key).toBe(decisionSibling!.snapshot);
    // Round 15 M5 (review 6374708954): a snapshot load() would REJECT
    // (messages: null) can never WIN ranking — the older eligible sibling
    // restores instead. Control objective: FedRAMP AU-3 (recovered records
    // must be complete and accurate).
    storage.setItem(`${keys.drawerPrefix}mmmm`, JSON.stringify({ version: 1, conversationId: CONVERSATION_D, savedAt: now, messages: null, draft: "", phase: null, interruptedAtSave: false }));
    writeChatHistoryTombstone(storage, decisionSibling!.snapshot, now);
    // (CONVERSATION_F: D's key was fenced as the eligible-third drawer above.)
    const CONVERSATION_F = "66666666-6666-4666-8666-666666666666";
    const eligibleOldest = await deriveChatHistoryKeys(SCOPE, CONVERSATION_F);
    seedDrawer(eligibleOldest!.snapshot, CONVERSATION_F, now - 8000);
    const discoveredPastNullMessages = discoverMostRecentDrawer(storage, keys, now);
    expect(discoveredPastNullMessages).not.toBeNull();
    expect(discoveredPastNullMessages!.key).toBe(eligibleOldest!.snapshot);
    // A legacy v1 key is never a restore candidate (round 15 A1): the
    // reason is the PREFIX MISMATCH — the drawer prefix excludes it.
    storage.setItem(`${CHAT_HISTORY_PREFIX}${keys.tombstone}:${"b".repeat(64)}`, JSON.stringify({
      version: 1, conversationId: CONVERSATION_D, savedAt: now - 100,
      messages: [], draft: "", phase: null, interruptedAtSave: false,
    }));
    const discoveredPastLegacy = discoverMostRecentDrawer(storage, keys, now);
    expect(discoveredPastLegacy).not.toBeNull();
    expect(discoveredPastLegacy!.key).toBe(eligibleOldest!.snapshot);
    // TTL boundary (round 15 A1 probe): exactly-at-TTL is EXPIRED (>=).
    storage.setItem(eligibleOldest!.snapshot, JSON.stringify({
      version: 1, conversationId: CONVERSATION_D, savedAt: now - CHAT_HISTORY_TTL_MS,
      messages: [], draft: "", phase: null, interruptedAtSave: false,
    }));
    expect(discoverMostRecentDrawer(storage, keys, now)).toBeNull();
  });
});

describe("sweepStalePartitions (ADR-014 §2 segment rule)", () => {
  it("deletes other sessions' drawers and same-principal legacy keys, preserves the live session's sibling drawers", async () => {
    const staleSession = await deriveChatHistoryKeys({ ...SCOPE, session: "sess-0" }, CONVERSATION_A);
    const sibling = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    // Same-principal legacy key (stale by the conversation-keyed format).
    const legacyKey = `${CHAT_HISTORY_PREFIX}${keys.tombstone}:0000000000000000000000000000000000000000000000000000000000000000`;
    storage.setItem(keys.snapshot, "{}");
    storage.setItem(sibling!.snapshot, "{}");
    storage.setItem(staleSession!.snapshot, "{}");
    storage.setItem(legacyKey, "{}");
    storage.setItem(otherKeys.snapshot, "{}");
    sweepStalePartitions(storage, keys, now);
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    expect(storage.getItem(sibling!.snapshot)).not.toBeNull();
    expect(storage.getItem(staleSession!.snapshot)).toBeNull();
    expect(storage.getItem(legacyKey)).toBeNull();
    // A different principal's data is never touched.
    expect(storage.getItem(otherKeys.snapshot)).not.toBeNull();
    // Deleted partitions are fenced (D8).
    expect(hasChatHistoryTombstone(storage, staleSession!.snapshot)).toBe(true);
    expect(hasChatHistoryTombstone(storage, legacyKey)).toBe(true);
    expect(hasChatHistoryTombstone(storage, sibling!.snapshot)).toBe(false);
  });
});

describe("removeSessionDrawers / fenceSessionDrawers (auth-session-replaced path)", () => {
  it("removes and fences every drawer of the session, leaving other scopes intact", async () => {
    const sibling = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    storage.setItem(keys.snapshot, "{}");
    storage.setItem(sibling!.snapshot, "{}");
    storage.setItem(otherKeys.snapshot, "{}");
    removeSessionDrawers(storage, keys.drawerPrefix, now);
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(storage.getItem(sibling!.snapshot)).toBeNull();
    expect(storage.getItem(otherKeys.snapshot)).not.toBeNull();
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(true);
    expect(hasChatHistoryTombstone(storage, sibling!.snapshot)).toBe(true);
  });

  it("fenceSessionDrawers fences without deleting", () => {
    storage.setItem(keys.snapshot, "{}");
    fenceSessionDrawers(storage, keys.drawerPrefix, now);
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(true);
  });
});

describe("retargetKeys (ADR-014 §2: New conversation re-keys the drawer)", () => {
  it("saves after retarget address the new drawer, not the predecessor's", async () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined });
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    store.clearConversationSnapshot();
    const nextKeys = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    store.retargetKeys(nextKeys!, CONVERSATION_B);
    store.save({ conversationId: CONVERSATION_B, messages: [message()], draft: "", phase: undefined });
    // The new conversation wrote its own drawer; the old one stays gone.
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(storage.getItem(nextKeys!.snapshot)).not.toBeNull();
    expect(JSON.parse(String(storage.getItem(nextKeys!.snapshot))).conversationId).toBe(CONVERSATION_B);
  });

  it("refuses retarget while closed", async () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    store.close();
    const nextKeys = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    store.retargetKeys(nextKeys!);
    store.reopen();
    // Still the original drawer: the closed-cycle retarget never applied.
    store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined });
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    expect(storage.getItem(nextKeys!.snapshot)).toBeNull();
  });

  // CodeRabbit #360 finding 6 (f1): the predecessor drawer must not survive
  // a rotation — clearHistory already removed it, and any save that raced
  // the async re-key (writing the SUCCESSOR's draft through the OLD key)
  // must be discarded at retarget so it cannot be rediscovered on reload.
  it("retargetKeys clears the predecessor drawer, discarding race-window artifacts", async () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // The race artifact: B's draft written through A's key after clear.
    storage.setItem(keys.snapshot, JSON.stringify({
      version: 1, conversationId: CONVERSATION_B, savedAt: now, messages: [], draft: "raced draft", phase: null, interruptedAtSave: false,
    }));
    const nextKeys = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    store.retargetKeys(nextKeys!, CONVERSATION_B);
    expect(storage.getItem(keys.snapshot)).toBeNull();
    // The successor drawer is untouched by the cleanup.
    expect(storage.getItem(nextKeys!.snapshot)).toBeNull();
    store.save({ conversationId: CONVERSATION_B, messages: [message()], draft: "fresh draft", phase: undefined });
    expect(JSON.parse(String(storage.getItem(nextKeys!.snapshot))).draft).toBe("fresh draft");
    // Retarget to the SAME key is a no-op (no spurious removal).
    store.retargetKeys(nextKeys!, CONVERSATION_B);
    expect(storage.getItem(nextKeys!.snapshot)).not.toBeNull();
  });

  it("ADR-014 §2 (review finding 1b): recordAbandonmentCancelled refuses a FOREIGN conversation's snapshot in this drawer", async () => {
    // The clear-path race: the successor conversation briefly shares the
    // predecessor's drawer. With expectedConversationId set, the marker
    // must not be misfiled into the foreign snapshot.
    const foreignId = "99999999-9999-4999-8999-999999999999";
    const store = createChatHistoryStore({ keys, conversationId: CONVERSATION_A, storage, now: clock });
    storage.setItem(keys.snapshot, JSON.stringify({
      version: 1, conversationId: foreignId, savedAt: now, messages: [], draft: "", phase: null, interruptedAtSave: false,
    }));
    expect(store.recordAbandonmentCancelled("rr-foreign")).toBe(false);
    const stored = JSON.parse(String(storage.getItem(keys.snapshot))) as { abandonmentCancelledRrIds?: string[]; conversationId: string };
    expect(stored.abandonmentCancelledRrIds).toBeUndefined();
    expect(stored.conversationId).toBe(foreignId); // snapshot untouched
    // After retarget to the successor id, the successor's own record works.
    const nextKeys = await deriveChatHistoryKeys(SCOPE, foreignId);
    store.retargetKeys(nextKeys!, foreignId);
    storage.setItem(nextKeys!.snapshot, JSON.stringify({
      version: 1, conversationId: foreignId, savedAt: now, messages: [], draft: "", phase: null, interruptedAtSave: false,
    }));
    expect(store.recordAbandonmentCancelled("rr-successor")).toBe(true);
  });
});

describe("isHistorySnapshotMessage", () => {
  it("accepts allowlisted presentation fields and rejects decision-critical ones", () => {
    expect(isHistorySnapshotMessage({ id: "a", role: "user", text: "t", timestamp: 1 })).toBe(true);
    expect(isHistorySnapshotMessage({ id: "a", role: "agent", text: "t", timestamp: 1, rrId: "rr-1", phase: "decision" })).toBe(true);
    expect(isHistorySnapshotMessage({ id: "", role: "user", text: "t", timestamp: 1 })).toBe(false);
    expect(isHistorySnapshotMessage({ id: "a", role: "system", text: "t", timestamp: 1 })).toBe(false);
    expect(isHistorySnapshotMessage({ id: "a", role: "user", text: 5, timestamp: 1 })).toBe(false);
    expect(isHistorySnapshotMessage({ id: "a", role: "user", text: "t", timestamp: NaN })).toBe(false);
    expect(isHistorySnapshotMessage({ id: "a", role: "agent", text: "t", timestamp: 1, phase: "bogus" })).toBe(false);
  });
});

describe("createChatHistoryStore", () => {
  it("round-trips a valid snapshot and reports restored rrIds including rca.rrId", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(
      store.save({
        conversationId: "33333333-3333-4333-8333-333333333333",
        messages: [
          message({ role: "user", text: "investigate" }),
          message({ rrId: "rr-1", rca: { severity: "high", confidence: 0.9, causalChain: ["c"], target: "Deployment/x", toolCallsCount: 1, llmTurns: 1, summary: "s", rrId: "rr-1" } }),
        ],
        draft: "unsent",
        phase: "decision",
      }),
    ).toBe(true);
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.conversationId).toBe("33333333-3333-4333-8333-333333333333");
    expect(restored!.draft).toBe("unsent");
    expect(restored!.phase).toBe("decision");
    expect(restored!.restoredRrIds).toEqual(new Set(["rr-1"]));
    expect(restored!.messages).toHaveLength(2);
  });

  it("redacts decision-critical and liveness-implying fields on save (D7)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    store.save({
      conversationId: "33333333-3333-4333-8333-333333333333",
      messages: [
        message({
          isStreaming: true,
          thinking: [{ id: "t1", type: "reasoning", text: "secret reasoning" }],
          thinkingLabel: "label",
          workflowOptions: [{ workflowId: "wf", name: "n", description: "d", parameters: { evil: "1" } }],
          approvalResolution: { name: "rar", decision: "Approved" },
          alignmentVerdict: { result: "r", summary: "s", findings: [], flagged: 0, total: 0, circuit_breaker_activated: false },
          verificationSteps: [{ step: "alert_check", status: "completed", updatedAt: 1 }],
          targetDivergence: {} as never,
          verifyingStartedAt: 99,
          stabilizationWindow: 60,
          // The durable lightweight approval reference marker is the
          // transcript's only approval surface — it is PERSISTED (inert,
          // candidate-only), unlike the actionable content above.
          approvalRef: { ref: "rar-1", source: "live-rar" },
        }),
      ],
      draft: "",
      phase: undefined,
    });
    const persisted = JSON.parse(String(storage.getItem(keys.snapshot))) as { messages: unknown[]; interruptedAtSave: boolean };
    const saved = persisted.messages[0] as Record<string, unknown>;
    // approvalRequest is absent by TYPE (ChatMessage no longer carries it)
    // — a fixture cannot set it, so a strip assertion for it would be
    // permanently vacuous; it is removed rather than kept untestable.
    for (const stripped of ["thinking", "thinkingLabel", "workflowOptions", "approvalResolution", "alignmentVerdict", "verificationSteps", "targetDivergence", "verifyingStartedAt", "stabilizationWindow", "isStreaming"]) {
      expect(saved[stripped]).toBeUndefined();
    }
    // The marker persists (durable lightweight reference) while the
    // actionable approval content above never does.
    expect(saved.approvalRef).toEqual({ ref: "rar-1", source: "live-rar" });
    expect(persisted.interruptedAtSave).toBe(true);
  });

  it("caps message count and trims oldest-first under the byte cap", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const many = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES + 50 }, (_, i) =>
      message({ text: "x".repeat(3 * 1024), timestamp: i }),
    );
    expect(store.save({ conversationId: "33333333-3333-4333-8333-333333333333", messages: many, draft: "", phase: undefined })).toBe(true);
    const persisted = JSON.parse(String(storage.getItem(keys.snapshot))) as { messages: { id: string; text: string }[] };
    expect(persisted.messages.length).toBeLessThanOrEqual(CHAT_HISTORY_MAX_MESSAGES);
    expect(persisted.messages.length).toBeGreaterThan(1);
    // Oldest were trimmed: the newest message survives.
    expect(persisted.messages[persisted.messages.length - 1].id).toBe(many[many.length - 1].id);
    expect(new TextEncoder().encode(String(storage.getItem(keys.snapshot))).length).toBeLessThanOrEqual(CHAT_HISTORY_MAX_BYTES);
  });

  it("fails closed on malformed, wrong-version, invalid-message and expired snapshots (D6)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const id = "33333333-3333-4333-8333-333333333333";
    const write = (value: unknown) => storage.setItem(keys.snapshot, JSON.stringify(value));

    storage.setItem(keys.snapshot, "{not json");
    expect(store.load()).toBeNull();
    expect(storage.getItem(keys.snapshot)).toBeNull();

    write({ version: 999, conversationId: id, savedAt: now, messages: [], draft: "", phase: null, interruptedAtSave: false });
    expect(store.load()).toBeNull();
    expect(storage.getItem(keys.snapshot)).toBeNull();

    write({ version: CHAT_HISTORY_VERSION, conversationId: "not-a-uuid", savedAt: now, messages: [], draft: "", phase: null, interruptedAtSave: false });
    expect(store.load()).toBeNull();

    write({ version: CHAT_HISTORY_VERSION, conversationId: id, savedAt: now, messages: [{ id: "x", role: "agent", text: "t", timestamp: 1, workflowOptions: [{ workflowId: "w", name: "n", description: "d" }] }], draft: "", phase: null, interruptedAtSave: false });
    // D7 restore-side rejection: a message carrying decision-critical
    // content (e.g. a tampered workflowOptions payload) rejects the whole
    // snapshot — it must never become actionable after restore.
    expect(store.load()).toBeNull();
    expect(storage.getItem(keys.snapshot)).toBeNull();

    write({ version: CHAT_HISTORY_VERSION, conversationId: id, savedAt: now, messages: [{ id: "x", role: "agent", text: "t", timestamp: "not-a-number" }], draft: "", phase: null, interruptedAtSave: false });
    expect(store.load()).toBeNull();
    expect(storage.getItem(keys.snapshot)).toBeNull();

    write({ version: CHAT_HISTORY_VERSION, conversationId: id, savedAt: now - CHAT_HISTORY_TTL_MS, messages: [], draft: "", phase: null, interruptedAtSave: false });
    expect(store.load()).toBeNull();
    expect(storage.getItem(keys.snapshot)).toBeNull();
  });

  it("refuses to load when a tombstone fences the scope (D8)", () => {
    // Seed a valid snapshot first (CodeRabbit review): the test must prove
    // the FENCE is what blocks the load, not a missing snapshot.
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const input = { conversationId: "33333333-3333-4333-8333-333333333333", messages: [message()], draft: "", phase: undefined };
    expect(store.save(input)).toBe(true);
    expect(store.load()).not.toBeNull();
    writeChatHistoryTombstone(storage, keys.snapshot, now);
    expect(store.load()).toBeNull();
  });

  it("refuses and closes saves after close() and when tombstoned (D5/D8)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const input = { conversationId: "33333333-3333-4333-8333-333333333333", messages: [message()], draft: "", phase: undefined };
    store.close();
    expect(store.save(input)).toBe(false);
    expect(store.isClosed()).toBe(true);
    store.reopen(); // StrictMode remount
    expect(store.save(input)).toBe(true);
    writeChatHistoryTombstone(storage, keys.snapshot, now);
    expect(store.save(input)).toBe(false);
    expect(store.isClosed()).toBe(true);
  });

  it("degrades (one-time notice) on read and write denial without throwing", () => {
    const onDegrade = vi.fn();
    const store = createChatHistoryStore({ keys, storage, now: clock, onDegrade });
    storage.failOn = () => true;
    expect(store.load()).toBeNull();
    expect(
      store.save({ conversationId: "33333333-3333-4333-8333-333333333333", messages: [], draft: "", phase: undefined }),
    ).toBe(false);
    expect(onDegrade).toHaveBeenCalledTimes(1);
  });

  it("clearConversationSnapshot removes only the snapshot key", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    storage.setItem(keys.snapshot, "{}");
    storage.setItem("kubernaut-console-messages", "legacy"); // #170 territory
    store.clearConversationSnapshot();
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(storage.getItem("kubernaut-console-messages")).toBe("legacy");
  });
});

describe("isIdentityLossSweepReason", () => {
  it("sweeps only on verified identity loss, never on retryable failures (D9)", () => {
    expect(isIdentityLossSweepReason("authentication-required")).toBe(true);
    expect(isIdentityLossSweepReason("principal-replaced")).toBe(true);
    expect(isIdentityLossSweepReason("signout-started")).toBe(true);
    expect(isIdentityLossSweepReason("auth-session-replaced")).toBe(false);
    expect(isIdentityLossSweepReason("authentication-unavailable")).toBe(false);
    expect(isIdentityLossSweepReason("backend-incarnation-unavailable")).toBe(false);
    expect(isIdentityLossSweepReason("backend-incarnation-changed")).toBe(false);
    expect(isIdentityLossSweepReason(undefined)).toBe(false);
    expect(isIdentityLossSweepReason("authenticated lifecycle replaced")).toBe(false);
  });
});

describe("sweepScopedChatHistory", () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const seed = (k: ChatHistoryKeys, savedAt = now) =>
    storage.setItem(k.snapshot, JSON.stringify({ version: 1, conversationId: id, savedAt, messages: [], draft: "", phase: null, interruptedAtSave: false }));

  it("mode all: deletes every namespace key, keeps legacy keys, tombstones deleted keys, verify-after-delete", () => {
    seed(keys);
    seed(otherKeys);
    storage.setItem("kubernaut-console-messages", "legacy");
    sweepScopedChatHistory(storage, { mode: "all" });
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(storage.getItem(otherKeys.snapshot)).toBeNull();
    expect(storage.getItem("kubernaut-console-messages")).toBe("legacy");
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(true);
    expect(hasChatHistoryTombstone(storage, otherKeys.snapshot)).toBe(true);
  });

  it("mode all: throws when verify-after-delete fails", () => {
    seed(keys);
    storage.failRead = (key) => key === keys.snapshot;
    expect(() => sweepScopedChatHistory(storage, { mode: "all" })).toThrow(/sweep failed/);
    storage.failRead = undefined;
  });

  it("mode restricted: deletes the outgoing principal's partitions and expired keys, keeps a newer owner's data, tombstones only what it deleted", () => {
    seed(keys);
    seed(otherKeys); // different principal, fresh
    const expiredKey = `${CHAT_HISTORY_PREFIX}aaaa:${"b".repeat(64)}`;
    storage.setItem(expiredKey, JSON.stringify({ version: 1, conversationId: id, savedAt: now - CHAT_HISTORY_TTL_MS - 1, messages: [], draft: "", phase: null, interruptedAtSave: false }));
    sweepScopedChatHistory(storage, { mode: "restricted", principalHash: keys.tombstone, now });
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(storage.getItem(otherKeys.snapshot)).not.toBeNull();
    expect(storage.getItem(expiredKey)).toBeNull();
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(true);
    expect(hasChatHistoryTombstone(storage, expiredKey)).toBe(true);
    // A newer owner's data was neither deleted nor fenced.
    expect(hasChatHistoryTombstone(storage, otherKeys.snapshot)).toBe(false);
  });
});

describe("sweepExpiredChatHistory / sweepStalePartitions", () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const seed = (k: ChatHistoryKeys, savedAt = now) =>
    storage.setItem(k.snapshot, JSON.stringify({ version: 1, conversationId: id, savedAt, messages: [], draft: "", phase: null, interruptedAtSave: false }));

  it("expired sweep removes only past-TTL namespace keys, any principal", () => {
    seed(keys, now - CHAT_HISTORY_TTL_MS - 1);
    seed(otherKeys);
    sweepExpiredChatHistory(storage, now);
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(storage.getItem(otherKeys.snapshot)).not.toBeNull();
  });

  it("stale-partition sweep removes older-session partitions of the same principal and tombstones them", () => {
    seed(keys);
    const older = `${CHAT_HISTORY_PREFIX}${keys.tombstone}:${"c".repeat(64)}`;
    storage.setItem(older, JSON.stringify({ version: 1, conversationId: id, savedAt: now, messages: [], draft: "", phase: null, interruptedAtSave: false }));
    seed(otherKeys);
    sweepStalePartitions(storage, keys, now);
    expect(storage.getItem(older)).toBeNull();
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    expect(storage.getItem(otherKeys.snapshot)).not.toBeNull();
    expect(hasChatHistoryTombstone(storage, older)).toBe(true);
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(false);
  });
});

describe("tombstone helpers", () => {
  it("writes, detects, scope-matched clears, and caps entries", () => {
    writeChatHistoryTombstone(storage, "h1", now);
    expect(hasChatHistoryTombstone(storage, "h1")).toBe(true);
    expect(hasChatHistoryTombstone(storage, "h2")).toBe(false);
    writeChatHistoryTombstone(storage, "h2", now);
    clearChatHistoryTombstone(storage, "h1");
    expect(hasChatHistoryTombstone(storage, "h1")).toBe(false);
    expect(hasChatHistoryTombstone(storage, "h2")).toBe(true);
    for (let i = 0; i < 30; i += 1) writeChatHistoryTombstone(storage, `h-${i}`, now + i);
    const entries = JSON.parse(String(storage.getItem(CHAT_HISTORY_TOMBSTONE_KEY))) as unknown[];
    expect(entries.length).toBeLessThanOrEqual(16);
  });

  it("clear removes the tombstone key entirely when empty", () => {
    writeChatHistoryTombstone(storage, "h1", now);
    clearChatHistoryTombstone(storage, "h1");
    expect(storage.getItem(CHAT_HISTORY_TOMBSTONE_KEY)).toBeNull();
  });

  it("clear is a no-op for an absent hash and tolerates malformed tombstone data", () => {
    expect(() => clearChatHistoryTombstone(storage, "absent")).not.toThrow();
    storage.setItem(CHAT_HISTORY_TOMBSTONE_KEY, "{not json");
    expect(hasChatHistoryTombstone(storage, "h1")).toBe(false);
    storage.setItem(CHAT_HISTORY_TOMBSTONE_KEY, JSON.stringify([{ hash: 5, at: "x" }, null, "junk"]));
    expect(hasChatHistoryTombstone(storage, "h1")).toBe(false);
    expect(() => clearChatHistoryTombstone(storage, "h1")).not.toThrow();
  });
});

describe("validation edge branches", () => {
  it("isHistorySnapshotMessage rejects non-objects and invalid optional fields", () => {
    expect(isHistorySnapshotMessage(null)).toBe(false);
    expect(isHistorySnapshotMessage("str")).toBe(false);
    expect(isHistorySnapshotMessage({ id: "a", role: "agent", text: "t", timestamp: 1, alertName: 5 })).toBe(false);
    expect(isHistorySnapshotMessage({ id: "a", role: "agent", text: "t", timestamp: 1, recoverySignal: "bogus" })).toBe(false);
    expect(isHistorySnapshotMessage({ id: "a", role: "agent", text: "t", timestamp: 1, rca: { severity: "h" } })).toBe(false);
    expect(isHistorySnapshotMessage({ id: "a", role: "agent", text: "t", timestamp: 1, rca: { severity: "h", confidence: 1, causalChain: [1], target: "t", toolCallsCount: 1, llmTurns: 1, summary: "s" } })).toBe(false);
  });

  it("derivation returns null when the digest rejects", async () => {
    const subtle = globalThis.crypto.subtle;
    vi.stubGlobal("crypto", { ...globalThis.crypto, subtle: { digest: async () => { throw new Error("boom"); } } });
    try {
      expect(await deriveChatHistoryKeys(SCOPE, CONVERSATION_A)).toBeNull();
    } finally {
      vi.stubGlobal("crypto", { ...globalThis.crypto, subtle });
      vi.unstubAllGlobals();
    }
  });

  it("sweeps tolerate malformed namespace entries and keys without the principal segment", () => {
    storage.setItem(`${CHAT_HISTORY_PREFIX}nosegment`, "{not json");
    storage.setItem("unrelated-key", "keep");
    sweepExpiredChatHistory(storage, now);
    expect(storage.getItem(`${CHAT_HISTORY_PREFIX}nosegment`)).toBeNull();
    expect(storage.getItem("unrelated-key")).toBe("keep");
  });

  it("restricted sweep deletes malformed other-principal entries (treated as expired)", () => {
    storage.setItem(`${CHAT_HISTORY_PREFIX}${"d".repeat(64)}:${"e".repeat(64)}`, "{not json");
    sweepScopedChatHistory(storage, { mode: "restricted", principalHash: keys.tombstone, now });
    expect(storage.getItem(`${CHAT_HISTORY_PREFIX}${"d".repeat(64)}:${"e".repeat(64)}`)).toBeNull();
  });

  it("stale-partition sweep writes no tombstone when there is nothing to delete", () => {
    sweepStalePartitions(storage, keys, now);
    expect(storage.getItem(CHAT_HISTORY_TOMBSTONE_KEY)).toBeNull();
  });

  it("stale-partition sweep tombstones only the deleted older-session keys, never the successor's own", () => {
    const older = `${CHAT_HISTORY_PREFIX}${keys.tombstone}:${"c".repeat(64)}`;
    storage.setItem(older, JSON.stringify({ version: 1, conversationId: "33333333-3333-4333-8333-333333333333", savedAt: now, messages: [], draft: "", phase: null, interruptedAtSave: false }));
    sweepStalePartitions(storage, keys, now);
    expect(hasChatHistoryTombstone(storage, older)).toBe(true);
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(false);
  });

  it("load degrades on a denied snapshot read; clearConversationSnapshot degrades on denied remove", () => {
    const onDegrade = vi.fn();
    const store = createChatHistoryStore({ keys, storage, now: clock, onDegrade });
    storage.setItem(keys.snapshot, "{}");
    storage.failRead = (key) => key === keys.snapshot;
    // The denied read alone must trigger the one-time notice (CodeRabbit
    // round 4: assert immediately, so a later failure cannot mask it).
    expect(store.load()).toBeNull();
    expect(onDegrade).toHaveBeenCalledTimes(1);
    storage.failRead = undefined;
    storage.failOn = (key) => key === keys.snapshot;
    store.clearConversationSnapshot();
    expect(onDegrade).toHaveBeenCalledTimes(1); // still once: notice is one-time
  });

  it("save persists a message carrying every allowlisted optional field", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    store.save({
      conversationId: "33333333-3333-4333-8333-333333333333",
      messages: [message({
        phase: "complete",
        alertName: "alert",
        namespace: "ns",
        resource: "res",
        clusterId: "cluster",
        rrId: "rr-2",
        recoverySignal: "problem_resolved",
        rca: { severity: "low", confidence: 0.5, causalChain: [], target: "t", toolCallsCount: 0, llmTurns: 0, summary: "s" },
      })],
      draft: "",
      phase: "complete",
    });
    const restored = store.load();
    expect(restored!.messages[0]).toMatchObject({ alertName: "alert", namespace: "ns", resource: "res", clusterId: "cluster", rrId: "rr-2", recoverySignal: "problem_resolved" });
    expect(restored!.restoredRrIds).toEqual(new Set(["rr-2"]));
    expect(restored!.messages[0].rca).toBeDefined();
  });
});

describe("restore-side projection (D7)", () => {
  it("projects restored messages to the allowlist and drops unknown fields", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const id = "33333333-3333-4333-8333-333333333333";
    storage.setItem(keys.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId: id, savedAt: now,
      messages: [{ id: "x", role: "agent", text: "t", timestamp: 1, rrId: "rr-9", maliciousExtra: "drop me" }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.messages[0]).toEqual({ id: "x", role: "agent", text: "t", timestamp: 1, rrId: "rr-9" });
  });

  it("rejects a snapshot whose messages carry decision-critical fields (tamper fail-closed)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const id = "33333333-3333-4333-8333-333333333333";
    for (const field of ["workflowOptions", "approvalRequest", "approvalResolution", "alignmentVerdict", "verificationSteps", "targetDivergence", "thinking", "thinkingLabel", "isStreaming", "verifyingStartedAt", "stabilizationWindow"]) {
      storage.setItem(keys.snapshot, JSON.stringify({
        version: CHAT_HISTORY_VERSION, conversationId: id, savedAt: now,
        messages: [{ id: "x", role: "agent", text: "t", timestamp: 1, [field]: {} }],
        draft: "", phase: null, interruptedAtSave: false,
      }));
      expect(store.load()).toBeNull();
      expect(storage.getItem(keys.snapshot)).toBeNull();
    }
  });

  // The approval reference marker is DURABLE transcript content —
  // it survives save/restore (validated), while a MALFORMED marker a
  // tampered snapshot might carry rejects fail-closed like every other
  // unvalidatable field. A restored marker is inert candidate-only text:
  // it backs no link or action without live verification against the
  // authoritative approvals read.
  it("UT-CONSOLE-406-020: persists and restores the approval reference marker (both sources)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    store.save({
      conversationId: "33333333-3333-4333-8333-333333333333",
      messages: [
        message({ approvalRef: { ref: "rar-1", source: "live-rar" } }),
        message({ id: "m2", approvalRef: { ref: "rr-2", source: "session-approval-ref" } }),
      ],
      draft: "", phase: undefined,
    });
    const restored = store.load();
    expect(restored!.messages[0].approvalRef).toEqual({ ref: "rar-1", source: "live-rar" });
    expect(restored!.messages[1].approvalRef).toEqual({ ref: "rr-2", source: "session-approval-ref" });
  });

  it("UT-CONSOLE-406-021: a malformed marker in a tampered snapshot rejects the snapshot (fail-closed, no fabricated candidate)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const id = "33333333-3333-4333-8333-333333333333";
    for (const bad of [null, 5, "rar-1", { ref: "", source: "live-rar" }, { ref: "rar-1", source: "unknown" }, { ref: "rar-1" }, { source: "live-rar" }]) {
      storage.setItem(keys.snapshot, JSON.stringify({
        version: CHAT_HISTORY_VERSION, conversationId: id, savedAt: now,
        messages: [{ id: "x", role: "agent", text: "t", timestamp: 1, approvalRef: bad }],
        draft: "", phase: null, interruptedAtSave: false,
      }));
      expect(store.load()).toBeNull();
    }
  });

  it("UT-CONSOLE-406-021b: extra keys on the marker never reach rest or restore (D7 projection keeps only {ref, source})", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // Save side: a runtime message whose marker carries extra keys.
    store.save({
      conversationId: "33333333-3333-4333-8333-333333333333",
      messages: [message({ approvalRef: { ref: "rar-1", source: "live-rar", injected: { evil: 1 } } as unknown as ChatMessage["approvalRef"] })],
      draft: "", phase: undefined,
    });
    const persisted = JSON.parse(String(storage.getItem(keys.snapshot))) as { messages: [{ approvalRef: unknown }] };
    expect(persisted.messages[0].approvalRef).toEqual({ ref: "rar-1", source: "live-rar" });
    // Restore side: a tampered snapshot marker with extra keys restores the
    // validated pair only (isApprovalRefMarker accepts the core; the
    // projection drops the rest).
    storage.setItem(keys.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId: "33333333-3333-4333-8333-333333333333", savedAt: now,
      messages: [{ id: "x", role: "agent", text: "t", timestamp: 1, approvalRef: { ref: "rar-1", source: "live-rar", evil: 1 } }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    const restored = store.load();
    expect(restored!.messages[0].approvalRef).toEqual({ ref: "rar-1", source: "live-rar" });
  });

  it("UT-CONSOLE-406-046: the save-side projection drops a malformed approvalRef — the snapshot loads with the marker absent, never rejects the whole transcript", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // A runtime message whose marker fails isApprovalRefMarker (no ref) —
    // the save side must drop the MARKER, never persist an unvalidatable one.
    store.save({
      conversationId: "33333333-3333-4333-8333-333333333333",
      messages: [
        message({ id: "m-kept", text: "kept" }),
        message({ id: "m-bad", approvalRef: { source: "live-rar" } as unknown as ChatMessage["approvalRef"] }),
      ],
      draft: "", phase: undefined,
    });
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.messages).toHaveLength(2);
    expect(restored!.messages.find(m => m.id === "m-kept")!.text).toBe("kept");
    expect(restored!.messages.find(m => m.id === "m-bad")!.approvalRef).toBeUndefined();
  });

  it("truncates a single oversized message instead of dropping the save", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const huge = message({ text: "y".repeat(CHAT_HISTORY_MAX_BYTES) });
    expect(store.save({ conversationId: "33333333-3333-4333-8333-333333333333", messages: [huge], draft: "", phase: undefined })).toBe(true);
    const raw = storage.getItem(keys.snapshot);
    expect(raw).not.toBeNull();
    expect(new TextEncoder().encode(String(raw)).length).toBeLessThanOrEqual(CHAT_HISTORY_MAX_BYTES);
    const persisted = JSON.parse(String(raw)) as { messages: { text: string }[] };
    expect(persisted.messages[0].text).toContain("[message truncated");
  });
});

describe("CodeRabbit review: fence-first sweeps and limits", () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const seedKey = (key: string, savedAt = now) =>
    storage.setItem(key, JSON.stringify({ version: 1, conversationId: id, savedAt, messages: [], draft: "", phase: null, interruptedAtSave: false }));

  it("sweep fences all doomed keys before deleting; a denied fence write deletes nothing", () => {
    seedKey(keys.snapshot);
    seedKey(otherKeys.snapshot);
    // Deny the tombstone write (security denial, not quota): the sweep must
    // fail before any deletion.
    storage.failOn = (key) => key === CHAT_HISTORY_TOMBSTONE_KEY;
    expect(() => sweepScopedChatHistory(storage, { mode: "all", now })).toThrow(/sweep failed/);
    storage.failOn = undefined;
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    expect(storage.getItem(otherKeys.snapshot)).not.toBeNull();
    // Retrying with storage healthy fences then deletes both.
    sweepScopedChatHistory(storage, { mode: "all", now });
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(storage.getItem(otherKeys.snapshot)).toBeNull();
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(true);
    expect(hasChatHistoryTombstone(storage, otherKeys.snapshot)).toBe(true);
  });

  it("a partial deletion failure keeps the full fence set (retry fences A too)", () => {
    const keyA = keys.snapshot;
    const keyB = otherKeys.snapshot;
    seedKey(keyA);
    seedKey(keyB);
    storage.failOn = (key) => key === keyB; // removeItem(B) fails
    expect(() => sweepScopedChatHistory(storage, { mode: "all", now })).toThrow(/sweep failed/);
    storage.failOn = undefined;
    // A was deleted but stays fenced by the pre-deletion fence write.
    expect(storage.getItem(keyA)).toBeNull();
    expect(hasChatHistoryTombstone(storage, keyA)).toBe(true);
    // The retry deletes B; A is absent but its fence persists.
    sweepScopedChatHistory(storage, { mode: "all", now });
    expect(storage.getItem(keyB)).toBeNull();
    expect(hasChatHistoryTombstone(storage, keyA)).toBe(true);
  });

  it("expired sweep fences the keys it deletes", () => {
    seedKey(keys.snapshot, now - CHAT_HISTORY_TTL_MS - 1);
    sweepExpiredChatHistory(storage, now);
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(true);
  });

  it("load rejects oversized payloads and trims over-count snapshots to the cap", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // Valid JSON with a MULTIBYTE draft: the payload is under the byte cap
    // in UTF-16 code units but over it in UTF-8 bytes, proving the check is
    // byte-based (a raw.length check would pass this snapshot).
    storage.setItem(keys.snapshot, JSON.stringify({
      version: 1, conversationId: id, savedAt: now,
      messages: [{ id: "x", role: "agent", text: "t", timestamp: 1 }],
      draft: "é".repeat(Math.floor(CHAT_HISTORY_MAX_BYTES / 2) + 1024), phase: null, interruptedAtSave: false,
    }));
    expect(store.load()).toBeNull();
    expect(storage.getItem(keys.snapshot)).toBeNull();

    const many = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES + 5 }, (_, i) => ({ id: `m${i}`, role: "user" as const, text: "t", timestamp: i }));
    storage.setItem(keys.snapshot, JSON.stringify({ version: 1, conversationId: id, savedAt: now, messages: many, draft: "", phase: null, interruptedAtSave: false }));
    const restored = store.load();
    expect(restored!.messages).toHaveLength(CHAT_HISTORY_MAX_MESSAGES);
    expect(restored!.messages[restored!.messages.length - 1].id).toBe(`m${CHAT_HISTORY_MAX_MESSAGES + 4}`);
  });

  it("save bounds an oversized draft with no messages", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.save({ conversationId: id, messages: [], draft: "d".repeat(CHAT_HISTORY_MAX_BYTES), phase: undefined })).toBe(true);
    const raw = String(storage.getItem(keys.snapshot));
    expect(new TextEncoder().encode(raw).length).toBeLessThanOrEqual(CHAT_HISTORY_MAX_BYTES);
    expect((JSON.parse(raw) as { draft: string }).draft).toContain("[draft truncated]");
  });
});

describe("CodeRabbit round 3", () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const snapshot = (messages: unknown[], draft = "") => ({
    version: 1, conversationId: id, savedAt: now, messages, draft, phase: null, interruptedAtSave: false,
  });

  it("recovers from a full quota at sweep time by deleting before fencing", () => {
    storage.setItem(keys.snapshot, JSON.stringify(snapshot([{ id: "m1", role: "user", text: "t", timestamp: 1 }])));
    // Simulate a full origin: the tombstone write fails with a quota error
    // while the doomed snapshot still occupies the space, and succeeds once
    // it is gone.
    storage.quotaOn = (key) => key === CHAT_HISTORY_TOMBSTONE_KEY && storage.getItem(keys.snapshot) !== null;
    expect(() => sweepScopedChatHistory(storage, { mode: "all", now })).not.toThrow();
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(true);
    storage.quotaOn = undefined;
  });

  it("rejects a snapshot whose rca carries non-string optional fields", () => {
    storage.setItem(keys.snapshot, JSON.stringify(snapshot([
      { id: "m1", role: "agent", text: "t", timestamp: 1, rca: { severity: "high", confidence: 1, causalChain: [], target: "t", toolCallsCount: 1, llmTurns: 1, summary: "s", rrId: 42 } },
    ])));
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.load()).toBeNull();
    expect(storage.getItem(keys.snapshot)).toBeNull();
  });

  it("projects restored rca objects to the validated sub-allowlist", () => {
    storage.setItem(keys.snapshot, JSON.stringify(snapshot([
      { id: "m1", role: "agent", text: "t", timestamp: 1, rca: { severity: "high", confidence: 1, causalChain: ["c"], target: "t", toolCallsCount: 1, llmTurns: 1, summary: "s", rrId: "rr-7", unknownExtra: "drop" } },
    ])));
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const restored = store.load();
    expect(restored!.messages[0].rca).toEqual({ severity: "high", confidence: 1, causalChain: ["c"], target: "t", toolCallsCount: 1, llmTurns: 1, summary: "s", rrId: "rr-7" });
    expect(restored!.restoredRrIds).toEqual(new Set(["rr-7"]));
  });
});

describe("CodeRabbit round 4", () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const snapshot = (messages: unknown[], draft = "", savedAt = now) => ({
    version: 1, conversationId: id, savedAt, messages, draft, phase: null, interruptedAtSave: false,
  });

  it("rejects a tampered future savedAt that would extend retention", () => {
    storage.setItem(keys.snapshot, JSON.stringify(snapshot([{ id: "m1", role: "user", text: "t", timestamp: 1 }], "", now + 365 * 24 * 60 * 60 * 1000)));
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.load()).toBeNull();
    expect(storage.getItem(keys.snapshot)).toBeNull();
  });

  it("sweeps treat a future savedAt beyond clock skew as expired", () => {
    storage.setItem(keys.snapshot, JSON.stringify(snapshot([{ id: "m1", role: "user", text: "t", timestamp: 1 }], "", now + 60 * 60 * 1000)));
    sweepExpiredChatHistory(storage, now);
    expect(storage.getItem(keys.snapshot)).toBeNull();
  });

  it("accepts a savedAt within the clock-skew tolerance", () => {
    storage.setItem(keys.snapshot, JSON.stringify(snapshot([{ id: "m1", role: "user", text: "t", timestamp: 1 }], "", now + 60 * 1000)));
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.load()).not.toBeNull();
  });

  it("projects the RCA allowlist on save — extra runtime properties never reach storage", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    store.save({
      conversationId: id,
      messages: [message({ rca: { severity: "h", confidence: 1, causalChain: [], target: "t", toolCallsCount: 1, llmTurns: 1, summary: "s", runtimeExtra: "leak" } as never })],
      draft: "", phase: undefined,
    });
    const persisted = JSON.parse(String(storage.getItem(keys.snapshot))) as { messages: { rca?: Record<string, unknown> }[] };
    expect(persisted.messages[0].rca).not.toHaveProperty("runtimeExtra");
    expect(persisted.messages[0].rca).toEqual({ severity: "h", confidence: 1, causalChain: [], target: "t", toolCallsCount: 1, llmTurns: 1, summary: "s" });
  });

  it("shortens an oversized draft before evicting history", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const messages = Array.from({ length: 5 }, (_, i) => message({ text: "x".repeat(30 * 1024), timestamp: i }));
    expect(store.save({ conversationId: id, messages, draft: "d".repeat(CHAT_HISTORY_MAX_BYTES), phase: undefined })).toBe(true);
    const persisted = JSON.parse(String(storage.getItem(keys.snapshot))) as { messages: unknown[]; draft: string };
    // History survives; the draft is the field that got shortened.
    expect(persisted.messages).toHaveLength(5);
    expect(persisted.draft).toContain("[draft truncated]");
    expect(new TextEncoder().encode(String(storage.getItem(keys.snapshot))).length).toBeLessThanOrEqual(CHAT_HISTORY_MAX_BYTES);
  });
});

// ---------------------------------------------------------------------------
// #340 M-6: the abandonment-cancellation request record.
// FedRAMP AC-12 (the honest cancellation-request record survives restore); D8/D9 fence
// discipline (a closed or tombstoned store must never resurrect swept data).
// ---------------------------------------------------------------------------
describe("createChatHistoryStore recordAbandonmentCancelled (#340)", () => {
  // Control objectives (FedRAMP AU-2/AU-3): the abandonment-cancellation
  // record is the operator-auditable trace of a best-effort cancellation
  // request; its preserve-on-omit contract keeps the record honest across
  // automatic saves, and its per-drawer isolation (ADR-014 §2) bounds the
  // record to the conversation that requested it.
  const CONVERSATION = "33333333-3333-4333-8333-333333333333";

  function seededStore() {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    store.save({
      conversationId: CONVERSATION,
      messages: [message({ rrId: "rr-1" })],
      draft: "final draft",
      phase: undefined,
    });
    return store;
  }

  it("appends the cancellation-request rr_id to the stored snapshot, refreshes savedAt, and round-trips through load()", () => {
    const store = seededStore();
    const before = JSON.parse(String(storage.getItem(keys.snapshot))) as { savedAt: number; draft: string };
    now += 5_000;
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(true);
    const after = JSON.parse(String(storage.getItem(keys.snapshot))) as { savedAt: number; draft: string; abandonmentCancelledRrIds?: string[] };
    expect(after.abandonmentCancelledRrIds).toEqual(["rr-1"]);
    expect(after.savedAt).toBe(before.savedAt + 5_000);
    expect(after.draft).toBe("final draft");
    const restored = store.load();
    expect(restored!.abandonmentCancelledRrIds).toEqual(["rr-1"]);
    expect(restored!.restoredRrIds).toEqual(new Set(["rr-1"]));
  });

  it("is idempotent per rr_id and accumulates across rr_ids", () => {
    const store = seededStore();
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(true);
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(true);
    expect(store.recordAbandonmentCancelled("rr-2")).toBe(true);
    const after = JSON.parse(String(storage.getItem(keys.snapshot))) as { abandonmentCancelledRrIds: string[] };
    expect(after.abandonmentCancelledRrIds).toEqual(["rr-1", "rr-2"]);
  });

  it("a closed store records nothing (D5: post-close writes refused)", () => {
    const store = seededStore();
    store.close();
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(false);
    const persisted = JSON.parse(String(storage.getItem(keys.snapshot))) as { abandonmentCancelledRrIds?: string[] };
    expect(persisted.abandonmentCancelledRrIds).toBeUndefined();
  });

  it("a tombstoned snapshot is never resurrected — the record is refused and the store closes (D8/D9)", () => {
    const store = seededStore();
    // Cross-tab sweep tombstoned this key after the flush. The record is
    // refused, the store closes, and load() refuses the tombstoned key —
    // the swept conversation can never come back through this path.
    writeChatHistoryTombstone(storage, keys.snapshot, now);
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(false);
    expect(store.isClosed()).toBe(true);
    expect(store.load()).toBeNull();
  });

  it("a post-write tombstone removes the record and closes the store (fence race)", () => {
    let tombstoned = false;
    const racing = new MemoryStorage();
    // Wrap: after the store's setItem lands, a concurrent tab fences the key.
    const original = storage;
    racing.getItem = (key: string) => original.getItem(key);
    racing.setItem = (key: string, value: string) => {
      original.setItem(key, value);
      if (!tombstoned && value.includes("rr-1")) {
        tombstoned = true;
        writeChatHistoryTombstone(original, keys.snapshot, now);
      }
    };
    racing.removeItem = (key: string) => original.removeItem(key);
    const racingStore = createChatHistoryStore({ keys, storage: racing, now: clock });
    racingStore.save({ conversationId: CONVERSATION, messages: [message()], draft: "", phase: undefined });
    expect(racingStore.recordAbandonmentCancelled("rr-1")).toBe(false);
    expect(original.getItem(keys.snapshot)).toBeNull();
    expect(racingStore.isClosed()).toBe(true);
  });

  it("no stored snapshot, a malformed one, or denied storage returns false without throwing", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(false);
    storage.setItem(keys.snapshot, "not json");
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(false);
    expect(storage.getItem(keys.snapshot)).toBe("not json");
    storage.setItem(keys.snapshot, JSON.stringify({ version: 99, conversationId: "x" }));
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(false);
    const denied = new MemoryStorage();
    denied.failOn = () => true;
    const deniedStore = createChatHistoryStore({ keys, storage: denied, now: clock });
    expect(deniedStore.recordAbandonmentCancelled("rr-1")).toBe(false);
    expect(store.recordAbandonmentCancelled("")).toBe(false);
  });

  it("a malformed stored abandonmentCancelledRrIds field is replaced, not fatal", () => {
    const store = seededStore();
    const parsed = JSON.parse(String(storage.getItem(keys.snapshot))) as Record<string, unknown>;
    parsed.abandonmentCancelledRrIds = "not an array";
    storage.setItem(keys.snapshot, JSON.stringify(parsed));
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(true);
    const after = JSON.parse(String(storage.getItem(keys.snapshot))) as { abandonmentCancelledRrIds: string[] };
    expect(after.abandonmentCancelledRrIds).toEqual(["rr-1"]);
  });

  it("an oversized stored snapshot is refused without parse, degrading once — same guard as load()", () => {
    let degraded = false;
    const store = createChatHistoryStore({ keys, storage, now: clock, onDegrade: () => { degraded = true; } });
    storage.setItem(keys.snapshot, "x".repeat(CHAT_HISTORY_MAX_BYTES + 1));
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(false);
    expect(degraded).toBe(true);
    // The entry is untouched and the store stays usable (not closed).
    expect(storage.getItem(keys.snapshot)).toHaveLength(CHAT_HISTORY_MAX_BYTES + 1);
    expect(store.isClosed()).toBe(false);
  });

  it("survives a save-driven re-persist via the save input, and save omits the field when empty", () => {
    const store = seededStore();
    store.recordAbandonmentCancelled("rr-1");
    // A later save of the same conversation carries the record through.
    expect(store.save({
      conversationId: CONVERSATION,
      messages: [message()],
      draft: "",
      phase: undefined,
      abandonmentCancelledRrIds: ["rr-1"],
    })).toBe(true);
    const persisted = JSON.parse(String(storage.getItem(keys.snapshot))) as { abandonmentCancelledRrIds?: string[] };
    expect(persisted.abandonmentCancelledRrIds).toEqual(["rr-1"]);

    // An empty record is omitted so old snapshots round-trip unchanged.
    expect(store.save({
      conversationId: CONVERSATION,
      messages: [message()],
      draft: "",
      phase: undefined,
      abandonmentCancelledRrIds: [],
    })).toBe(true);
    const lean = JSON.parse(String(storage.getItem(keys.snapshot))) as { abandonmentCancelledRrIds?: string[] };
    expect(lean.abandonmentCancelledRrIds).toBeUndefined();
  });

  it("an OMITTED marker carries forward the same conversation's stored record — the automatic saves never drop it (CodeRabbit final pass)", () => {
    const store = seededStore();
    store.recordAbandonmentCancelled("rr-1");

    // The #167 automatic save path (useChatWithSession) omits the field.
    expect(store.save({
      conversationId: CONVERSATION,
      messages: [message()],
      draft: "typed meanwhile",
      phase: undefined,
    })).toBe(true);
    const after = JSON.parse(String(storage.getItem(keys.snapshot))) as { abandonmentCancelledRrIds?: string[]; draft: string };
    expect(after.abandonmentCancelledRrIds).toEqual(["rr-1"]);
    expect(after.draft).toBe("typed meanwhile");
  });

  it("ADR-014 §2: a marker in a SIBLING pane's drawer never bleeds into this pane's save (cross-drawer M-6 isolation)", async () => {
    const siblingKeys = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    if (!siblingKeys) throw new Error("key derivation unavailable in test environment");
    // A second pane's drawer carrying a cancellation marker for ITS rr.
    const sibling = createChatHistoryStore({ keys: siblingKeys, storage, now: clock });
    sibling.save({ conversationId: CONVERSATION_B, messages: [message()], draft: "", phase: undefined });
    sibling.recordAbandonmentCancelled("rr-sibling");
    expect(JSON.parse(String(storage.getItem(siblingKeys.snapshot))).abandonmentCancelledRrIds).toEqual(["rr-sibling"]);

    // This pane saves with the marker OMITTED: its drawer must carry nothing
    // — the carry-forward read matches drawer AND conversationId.
    const own = createChatHistoryStore({ keys, storage, now: clock });
    expect(own.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    const ownSnapshot = JSON.parse(String(storage.getItem(keys.snapshot))) as { abandonmentCancelledRrIds?: string[] };
    expect(ownSnapshot.abandonmentCancelledRrIds).toBeUndefined();
    // And recording against this pane appends only to its own drawer.
    own.recordAbandonmentCancelled("rr-own");
    expect(JSON.parse(String(storage.getItem(keys.snapshot))).abandonmentCancelledRrIds).toEqual(["rr-own"]);
    expect(JSON.parse(String(storage.getItem(siblingKeys.snapshot))).abandonmentCancelledRrIds).toEqual(["rr-sibling"]);
  });

  it("a foreign conversation's stored record never bleeds into this conversation's save (failed clear / second tab)", () => {
    const store = seededStore();
    store.recordAbandonmentCancelled("rr-1");
    // Simulate a failed clear (denied removal): the old conversation's
    // snapshot survives while a NEW conversation saves with the field omitted.
    const OTHER_CONVERSATION = "55555555-5555-4555-8555-555555555555";
    expect(store.save({
      conversationId: OTHER_CONVERSATION,
      messages: [message()],
      draft: "",
      phase: undefined,
    })).toBe(true);
    const after = JSON.parse(String(storage.getItem(keys.snapshot))) as { conversationId: string; abandonmentCancelledRrIds?: string[] };
    expect(after.conversationId).toBe(OTHER_CONVERSATION);
    expect(after.abandonmentCancelledRrIds).toBeUndefined();
  });

  it("an unparsable or oversized stored raw preserves nothing and never fails the save", () => {
    const store = seededStore();
    storage.setItem(keys.snapshot, "not json");
    expect(store.save({
      conversationId: CONVERSATION,
      messages: [message()],
      draft: "",
      phase: undefined,
    })).toBe(true);
    let after = JSON.parse(String(storage.getItem(keys.snapshot))) as { abandonmentCancelledRrIds?: string[] };
    expect(after.abandonmentCancelledRrIds).toBeUndefined();

    storage.setItem(keys.snapshot, "x".repeat(CHAT_HISTORY_MAX_BYTES + 1));
    expect(store.save({
      conversationId: CONVERSATION,
      messages: [message()],
      draft: "",
      phase: undefined,
    })).toBe(true);
    after = JSON.parse(String(storage.getItem(keys.snapshot))) as { abandonmentCancelledRrIds?: string[] };
    expect(after.abandonmentCancelledRrIds).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit #360 round 3 (r4937331331 fence fail-closed / r4936594206
// rotation close): a fence that cannot be READ counts as present at every
// decision site (discovery, load, save, abandonment record), and a close
// after a drawer rotation fences the CURRENT key so a second owner of the
// same drawer can never resurrect the discarded conversation.
// ---------------------------------------------------------------------------
describe("chat-history fence fail-closed and rotation close (CodeRabbit round 3)", () => {
  const CONVERSATION = "33333333-3333-4333-8333-333333333333";
  const snapshot = (messages: unknown[], draft = "") => ({
    version: 1, conversationId: CONVERSATION, savedAt: now, messages, draft, phase: null, interruptedAtSave: false,
  });

  it("load and discovery treat an unreadable fence as present — no restore, nothing deleted", () => {
    storage.setItem(keys.snapshot, JSON.stringify(snapshot([{ id: "m1", role: "user", text: "t", timestamp: 1 }])));
    storage.failRead = (key) => key === CHAT_HISTORY_TOMBSTONE_KEY;
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.load()).toBeNull();
    expect(discoverMostRecentDrawer(storage, keys, now)).toBeNull();
    storage.failRead = undefined;
    // Fail-closed is read-only: the drawer is intact once the fence is readable again.
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    expect(store.load()).not.toBeNull();
  });

  it("save refuses to write (and closes) when the fence cannot be read", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    storage.failRead = (key) => key === CHAT_HISTORY_TOMBSTONE_KEY;
    expect(store.save({ conversationId: CONVERSATION, messages: [message()], draft: "", phase: undefined })).toBe(false);
    expect(storage.getItem(keys.snapshot)).toBeNull();
    // The store stays closed (the write was refused as if fenced).
    storage.failRead = undefined;
    expect(store.save({ conversationId: CONVERSATION, messages: [message()], draft: "", phase: undefined })).toBe(false);
  });

  it("recordAbandonmentCancelled fails closed on an unreadable fence", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    store.save({ conversationId: CONVERSATION, messages: [message({ rrId: "rr-9" })], draft: "", phase: undefined });
    storage.failRead = (key) => key === CHAT_HISTORY_TOMBSTONE_KEY;
    expect(store.recordAbandonmentCancelled("rr-9")).toBe(false);
    storage.failRead = undefined;
    // The store closed; the amendment was refused, not parked for a retry
    // that could resurrect a fenced drawer.
    expect(store.isClosed()).toBe(true);
  });

  it("clearAndFenceCurrent fences the CURRENT (rotated) key — a second owner of the same drawer cannot resurrect it", async () => {
    const successor = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    if (!successor) throw new Error("key derivation unavailable in test environment");
    // The pane's store rotated A → B (the predecessor drawer was cleared by
    // the rotation); its close must fence B, never the stale key A.
    const store = createChatHistoryStore({ keys, storage, now: clock });
    store.retargetKeys(successor, CONVERSATION_B);
    // A second owner of B (another pane or tab with the same conversation).
    const second = createChatHistoryStore({ keys: successor, storage, now: clock });
    expect(second.save({ conversationId: CONVERSATION_B, messages: [message()], draft: "", phase: undefined })).toBe(true);
    expect(storage.getItem(successor.snapshot)).not.toBeNull();
    // Close: fence + remove the CURRENT key in one operation.
    expect(store.clearAndFenceCurrent()).toBe("removed");
    expect(storage.getItem(successor.snapshot)).toBeNull();
    expect(hasChatHistoryTombstone(storage, successor.snapshot)).toBe(true);
    // The second owner's next save is refused — B stays discarded.
    expect(second.save({ conversationId: CONVERSATION_B, messages: [message()], draft: "", phase: undefined })).toBe(false);
    expect(storage.getItem(successor.snapshot)).toBeNull();
  });

  it("clearAndFenceCurrent proceeds when the fence list holds malformed JSON (round 15 M4)", () => {
    // UT-CONSOLE-CHS-102 — review 6374708954: a corrupt fence blob must not
    // block pane close. Consistent with the store's lenient fence reader,
    // malformed content is treated as ABSENT and overwritten; only a DENIED
    // read/write still fails closed. Control objective: FedRAMP AU-2
    // (audit-record integrity must not depend on a corrupt client store).
    const store = createChatHistoryStore({ keys, storage, now: clock });
    store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined });
    storage.setItem(CHAT_HISTORY_TOMBSTONE_KEY, "{not json");
    expect(store.clearAndFenceCurrent()).toBe("removed");
    expect(storage.getItem(keys.snapshot)).toBeNull();
    // The corrupt blob was overwritten with a clean fence for the drawer.
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(true);
    const parsed = JSON.parse(String(storage.getItem(CHAT_HISTORY_TOMBSTONE_KEY))) as unknown[];
    expect(Array.isArray(parsed)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Round 15 A2 (review 6374708954): the drawer ownership lease. A pane-local
// destructive op must never revoke a drawer another tab still owns live
// work against. Control objective: OWASP ASVS V5.1 (data integrity on
// shared client storage).
// ---------------------------------------------------------------------------
describe("drawer ownership lease (round 15 A2)", () => {
  const seed = (k: ChatHistoryKeys, savedAt = now) =>
    storage.setItem(k.snapshot, JSON.stringify({ version: 1, conversationId: CONVERSATION_A, savedAt, messages: [{ id: "m1", role: "user", text: "live work", timestamp: 1 }], draft: "", phase: null, interruptedAtSave: false }));

  it("a fresh PEER claim skips both the delete and the fence, removes the own claim, and keeps the peer saving", async () => {
    // UT-CONSOLE-CHS-103: two tabs, one drawer. Tab B (peer) owns live work.
    seed(keys);
    const peer = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-B" });
    expect(peer.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "peer draft", phase: undefined })).toBe(true);
    const closer = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    expect(closer.clearAndFenceCurrent()).toBe("skipped-peer");
    // Nothing deleted, nothing fenced — the peer's drawer survives intact.
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(false);
    // The peer's own save discipline is unaffected (the harm A2 prevents).
    expect(peer.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "still live", phase: undefined })).toBe(true);
    // The closing tab's OWN claim (if any) is gone, so the peer's own close
    // is never self-blocked within the lease window. Round 17 R17-1: the
    // peer's claim lives in its EXCLUSIVE key and survives the closing
    // tab's writes untouched (per-claim-key ownership).
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`)).not.toBeNull();
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-A`)).toBeNull();
  });

  it("per-tab claims: interleaved refreshes cannot lose a claim (round 17 R17-1)", async () => {
    // UT-CONSOLE-CHS-135: the round-16 shared map let two tabs that both
    // read before either writes erase each other's claims (lost update).
    // Per-claim-KEY ownership removes the shared read entirely — a refresh
    // is a single-key setItem, so "both read, then both write" degenerates
    // to two independent key writes that both survive. Simulate the
    // interleaving with two store instances over one storage: A saves
    // (claim write), B saves (claim write), then A saves again — under the
    // old map, B's write would have been based on a stale read and lost
    // A's claim; here BOTH claims persist and B's close is blocked by A's.
    seed(keys);
    const tabA = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    const tabB = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-B" });
    expect(tabA.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "A live work", phase: undefined })).toBe(true);
    // B "read" the map before A's write landed (interleaving) and then
    // wrote its own claim — under the old code A's claim was erased.
    expect(tabB.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "B live work", phase: undefined })).toBe(true);
    // BOTH claims survived the interleaving.
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-A`)).not.toBeNull();
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`)).not.toBeNull();
    // The bot's required sequence: concurrent refreshes → close → peer save.
    expect(tabB.clearAndFenceCurrent()).toBe("skipped-peer");
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(false);
    expect(tabA.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "A still live", phase: undefined })).toBe(true);
    // B's own claim was removed by its close — A's claim key remains.
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`)).toBeNull();
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-A`)).not.toBeNull();
  });

  it("claim keys round-trip colon-containing drawer keys (round 17 R17-1 probe)", () => {
    // UT-CONSOLE-CHS-136: the drawer key itself contains colons
    // (v2:principal:session:conversation) — the prune must parse tabId as
    // the segment after the LAST colon, never split(":").
    seed(keys);
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    // The claim key exists and its parse (last colon) finds the drawer and
    // the tab id; pruning keeps the fresh claim for a PRESENT drawer.
    const claimKey = `${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-A`;
    expect(storage.getItem(claimKey)).not.toBeNull();
    store.refreshOwnClaim(); // prunes: the fresh claim for a present drawer survives
    expect(storage.getItem(claimKey)).not.toBeNull();
  });

  it("an old flat-claims shape is treated as unreadable — fail-safe during a mixed-version window", () => {
    // UT-CONSOLE-CHS-129 (round 16 R16-3): a `{tabId, at}` claim written by
    // the previous shape must not parse as an empty map (which would let a
    // new-code tab delete a drawer an old-code peer still owns) — it fails
    // SAFE as unreadable.
    seed(keys);
    storage.setItem(CHAT_HISTORY_OWNERS_KEY, JSON.stringify({ [keys.snapshot]: { tabId: "tab-old", at: now } }));
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    expect(store.clearAndFenceCurrent()).toBe("skipped-unreadable");
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
  });

  it("a STALE peer claim (>90s) discards normally; the own claim never blocks its own close", () => {
    // UT-CONSOLE-CHS-104.
    seed(keys);
    const owner = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    expect(owner.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    // Simulate the peer's claim aging out without a save (per-claim key).
    storage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`, String(now - CHAT_HISTORY_OWNER_LEASE_MS - 1));
    expect(owner.clearAndFenceCurrent()).toBe("removed");
    expect(storage.getItem(keys.snapshot)).toBeNull();
    // Own-claim case: fresh claim from THIS tab never blocks its own close.
    clearChatHistoryTombstone(storage, keys.snapshot); // un-fence step 5's intentional discard
    seed(keys);
    const owner2 = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    expect(owner2.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    expect(owner2.clearAndFenceCurrent()).toBe("removed");
  });

  it("unreadable claims fail safe: skip the discard (data preserved)", () => {
    // UT-CONSOLE-CHS-105: a denied claims read must not guess — the peer's
    // work outranks this pane's discard convenience. The skip reason is
    // DISTINCT from the peer case so the operator message never claims a
    // peer that may not exist (fresh-eyes round 1). Round 17 R17-1: the
    // read is now an ENUMERATION — denying it (or any claim value read)
    // fails the whole lease check.
    seed(keys);
    // Plant this tab's own claim so the enumeration finds a matching key,
    // then deny READING it — the lease check must treat that as unreadable.
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    storage.failRead = (key) => key.startsWith(`${CHAT_HISTORY_OWNERS_KEY}:`);
    expect(store.clearAndFenceCurrent()).toBe("skipped-unreadable");
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    storage.failRead = undefined;
  });

  it("a malformed claim VALUE is dropped — the other claims stay (lenient, tombstone-consistent)", () => {
    // UT-CONSOLE-CHS-114a (round 17): per-claim values are plain numbers; a
    // corrupt value is garbage (localStorage writes are atomic in practice,
    // so a torn value implies tampering — leniency matches every other
    // reader). The malformed claim is dropped, the peer's healthy claim
    // still blocks, and the discard proceeds once no healthy fresh claim
    // remains.
    seed(keys);
    const claimKey = `${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`;
    storage.setItem(claimKey, "not-a-number");
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    // The garbage claim was dropped on read — no peer claim → discard proceeds.
    expect(store.clearAndFenceCurrent()).toBe("removed");
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(storage.getItem(claimKey)).toBeNull(); // garbage collected
  });

  it("no claims at all lets the close proceed (no regression)", () => {
    // UT-CONSOLE-CHS-106: probe 10 — absent claims entirely.
    seed(keys);
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    expect(store.clearAndFenceCurrent()).toBe("removed");
  });

  it("clearConversationSnapshot (New conversation) is lease-gated the same way", () => {
    // UT-CONSOLE-CHS-107: probe 8.
    seed(keys);
    const peer = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-B" });
    expect(peer.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    const local = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    expect(local.clearConversationSnapshot()).toBe("skipped-peer");
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
  });

  it("a closed post-rotation pane with a retained drawer is still lease-aware", () => {
    // UT-CONSOLE-CHS-108: probe 7 — peekDiscardTargetKey covers the retained
    // key even on a closed store (peekCurrentSnapshotKey returns null there).
    seed(keys);
    const peer = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-B" });
    expect(peer.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    const local = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    local.retainCurrentSnapshot();
    local.close();
    expect(local.peekDiscardTargetKey()).toBe(keys.snapshot);
    expect(local.clearAndFenceCurrent()).toBe("skipped-peer");
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
  });

  it("removeCapturedSnapshot (deferred predecessor deletion) is lease-gated", () => {
    // UT-CONSOLE-CHS-109: probe 11 — an automatic rotation's deferred
    // predecessor removal skips when a peer holds a fresh claim on it.
    const predecessor = keys.snapshot;
    seed(keys);
    const peer = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-B" });
    expect(peer.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    const local = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    local.removeCapturedSnapshot(predecessor);
    expect(storage.getItem(predecessor)).not.toBeNull();
    // Without a peer claim the deferred deletion proceeds (remove the
    // peer's exclusive claim key — round 17 per-claim shape).
    storage.removeItem(`${CHAT_HISTORY_OWNERS_KEY}:${predecessor}:tab-B`);
    local.removeCapturedSnapshot(predecessor);
    expect(storage.getItem(predecessor)).toBeNull();
  });

  it("explicit retargetKeys keeps the predecessor drawer under a fresh peer claim", async () => {
    // UT-CONSOLE-CHS-110: the inline predecessor removal on an explicit
    // rotation (New conversation) honors the lease.
    seed(keys);
    const peer = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-B" });
    expect(peer.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    const local = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    const next = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    local.retargetKeys(next!, CONVERSATION_B);
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
  });

  it("claims refresh on every successful write and via the heartbeat accessor", () => {
    // UT-CONSOLE-CHS-111: probe 4 — save, recordAbandonmentCancelled, and
    // refreshOwnClaim all keep the claim inside the lease window
    // (per-claim-key shape, round 17 R17-1).
    seed(keys);
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    store.save({ conversationId: CONVERSATION_A, messages: [message({ rrId: "rr-1" })], draft: "", phase: undefined });
    const claimKey = `${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-A`;
    expect(storage.getItem(claimKey)).toBe(String(now));
    // Age the claim, then a heartbeat refresh brings it back inside.
    storage.setItem(claimKey, String(now - CHAT_HISTORY_OWNER_LEASE_MS - 1));
    store.refreshOwnClaim();
    expect(storage.getItem(claimKey)).toBe(String(now));
    // recordAbandonmentCancelled refreshes too.
    storage.setItem(claimKey, String(now - CHAT_HISTORY_OWNER_LEASE_MS - 1));
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(true);
    expect(storage.getItem(claimKey)).toBe(String(now));
  });

  it("the heartbeat prunes claim keys: stale+absent go, present+stale stays until TTL, >TTL always goes", () => {
    // UT-CONSOLE-CHS-112: probe 13 — bounded growth of the per-claim keys.
    // Round 17 R17-1: pruning rides the heartbeat (saves never pay the
    // enumeration), so the probe drives refreshOwnClaim.
    const absentStale = `${CHAT_HISTORY_DRAWER_PREFIX}gone:stale`;
    const presentStale = `${keys.drawerPrefix}present`;
    const ancient = `${CHAT_HISTORY_DRAWER_PREFIX}ancient:entry`;
    storage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${absentStale}:tab-X`, String(now - CHAT_HISTORY_OWNER_LEASE_MS - 1));
    storage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${presentStale}:tab-X`, String(now - CHAT_HISTORY_OWNER_LEASE_MS - 1));
    storage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${ancient}:tab-X`, String(now - CHAT_HISTORY_TTL_MS - 1));
    storage.setItem(presentStale, "{}");
    seed(keys);
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    store.refreshOwnClaim(); // writes this tab's claim AND prunes
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${absentStale}:tab-X`)).toBeNull(); // absent + stale: dropped
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${presentStale}:tab-X`)).not.toBeNull(); // present + stale: kept until TTL
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${ancient}:tab-X`)).toBeNull(); // > TTL: dropped
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-A`)).not.toBeNull();
  });

  it("the prune collects garbage: malformed claim keys and values, and removes the legacy map (round 17 R17-1)", () => {
    // UT-CONSOLE-CHS-137: the prune's defensive branches — a claim key with
    // NO tab segment (separator <= 0), a non-numeric claim VALUE, and the
    // legacy single-key map — are all collected during one heartbeat; the
    // healthy claim for a present drawer survives.
    storage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:`, String(now)); // no drawer/tab segments
    storage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`, "not-a-number"); // garbage value
    storage.setItem(CHAT_HISTORY_OWNERS_KEY, "{legacy map}"); // the mixed-format fail-safe key
    seed(keys);
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    store.refreshOwnClaim(); // claim write + prune
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:`)).toBeNull(); // malformed key: dropped
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`)).toBeNull(); // garbage value: dropped
    expect(storage.getItem(CHAT_HISTORY_OWNERS_KEY)).toBeNull(); // legacy map: removed by the prune
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-A`)).not.toBeNull(); // healthy claim kept
    // readClaimsFor's empty-tabId branch: a key that is exactly the drawer
    // prefix with no tab suffix is skipped, not parsed as a claim.
    storage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:`, String(now));
    const claims = store.clearAndFenceCurrent();
    expect(claims).toBe("removed"); // the malformed suffix claim does not block or crash
  });

  it("getChatHistoryTabId is stable per browsing tab (sessionStorage-backed)", () => {
    // UT-CONSOLE-CHS-113: probe 9 — a remounted same-tab owner reuses the id
    // so it never mistakes its own claim for a peer's. The sessionStorage
    // seam is isolated per test file (jsdom), so back-to-back calls match.
    const first = getChatHistoryTabId();
    const second = getChatHistoryTabId();
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f-]{36}$/i);
  });
});

// ---------------------------------------------------------------------------
// R18-7 (CodeRabbit 4956070423 / architecture review 6383678582 A-2/A-3/A-4),
// SPIKE-VALIDATED 2026-12-17 (cells CHS-138a–f) and extended to the
// retargetKeys inline predecessor removal (138g) and removeCapturedSnapshot
// (138h): serialize claim registration with drawer discard. localStorage has
// no cross-tab transactions, but each storage call is atomic; a discard that
// re-verifies the lease after writing its own fence — a SEPARATE per-drawer
// PROVISIONAL key, never the shared tombstone blob (CodeRabbit #379 round 1,
// 4970210677/4970210683) — and aborts, removing ONLY its own provisional
// key, closes both orderings:
//  - B registers BEFORE A's re-check → A aborts: drawer unchanged, the
//    committed blob untouched, A's provisional key gone.
//  - B registers in the residual window (after A's re-check) → A deletes,
//    but B's acquisition REFUSES at its next fence check (load/save) — B
//    never silently operates on a deleted drawer.
// Control objective: OWASP ASVS V5.1 (data integrity on shared client
// storage — one tab's discard must never revoke another tab's live work
// without the peer observing it).
// ---------------------------------------------------------------------------
/** Storage wrapper whose hooks fire immediately BEFORE the wrapped op —
 * the injection point stands in for a peer tab's storage write landing
 * between two of the acting tab's calls. */
class InterleavingStorage {
  private values = new Map<string, string>();
  hook: (() => void) | null = null;
  hookMatch: ((op: "set" | "remove" | "get", key: string) => boolean) | null = null;
  /** Fire on the Nth matching op (1-based) — lease checks read the same
   * keys twice (first check + re-check), so occurrence 2 stands in for the
   * peer landing between them. */
  hookOccurrence = 1;
  private occurrences = 0;
  private maybeRun(op: "set" | "remove" | "get", key: string): void {
    if (!this.hook || !this.hookMatch?.(op, key)) return;
    this.occurrences += 1;
    if (this.occurrences !== this.hookOccurrence) return;
    const run = this.hook;
    this.hook = null;
    run();
  }
  get length() { return this.values.size; }
  key(index: number): string | null { return Array.from(this.values.keys())[index] ?? null; }
  getItem(key: string): string | null { this.maybeRun("get", key); return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void {
    this.maybeRun("set", key);
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.maybeRun("remove", key);
    this.values.delete(key);
  }
}

describe("UT-CONSOLE-CHS-138: claim registration vs drawer discard serialization (R18-7)", () => {
  let istorage: InterleavingStorage;

  const seedDrawer = () => {
    istorage.setItem(keys.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId: CONVERSATION_A, savedAt: now,
      messages: [{ id: "m1", role: "user", text: "live work", timestamp: 1 }], draft: "", phase: null, interruptedAtSave: false,
    }));
  };

  /** Arms the wrapper so the NEXT matching storage op first performs the
   * peer tab's claim registration (B saving live work mid-A-discard). */
  const armPeerRegistrationAt = (match: (op: "set" | "remove" | "get", key: string) => boolean, occurrence = 1) => {
    istorage.hookMatch = match;
    istorage.hookOccurrence = occurrence;
    istorage.hook = () => {
      istorage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`, String(now));
    };
  };

  beforeEach(() => {
    istorage = new InterleavingStorage();
    seedDrawer();
  });

  it("CHS-138a: a peer claim registered BEFORE the lease check blocks the discard (existing behavior, regression guard)", () => {
    istorage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`, String(now));
    const store = createChatHistoryStore({ keys, storage: istorage as unknown as ChatHistoryStorage, now: clock, tabId: "tab-A" });
    expect(store.clearAndFenceCurrent()).toBe("skipped-peer");
    expect(istorage.getItem(keys.snapshot)).not.toBeNull();
    expect(isChatHistoryFenced(istorage as unknown as ChatHistoryStorage, keys.snapshot)).toBe(false);
  });

  it("CHS-138b: a peer claim landing between the lease check and the fence write ABORTS the discard — drawer unchanged, provisional key rolled back", () => {
    const store = createChatHistoryStore({ keys, storage: istorage as unknown as ChatHistoryStorage, now: clock, tabId: "tab-A" });
    // B registers live work exactly when A stamps its provisional fence key
    // (cross-tab interleave between A's lease read and A's provisional write;
    // A's own fence never touches the shared tombstone blob).
    armPeerRegistrationAt((op, key) => op === "set" && key === `${CHAT_HISTORY_PROVISIONAL_PREFIX}${keys.snapshot}`);
    expect(store.clearAndFenceCurrent()).toBe("skipped-peer");
    // A aborted AFTER writing its provisional key: the key must be GONE
    // (only A's own at-identity entry removed), the committed blob never
    // touched, the drawer intact, and B's claim visible.
    expect(istorage.getItem(keys.snapshot)).not.toBeNull();
    expect(istorage.getItem(`${CHAT_HISTORY_PROVISIONAL_PREFIX}${keys.snapshot}`)).toBeNull();
    expect(istorage.getItem(CHAT_HISTORY_TOMBSTONE_KEY)).toBeNull();
    expect(istorage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`)).not.toBeNull();
  });

  it("CHS-138c: same interleaving against the UNFENCED discard path (clearConversationSnapshot) aborts too", () => {
    const store = createChatHistoryStore({ keys, storage: istorage as unknown as ChatHistoryStorage, now: clock, tabId: "tab-A" });
    // The unfenced path performs no storage write between its first lease
    // check and the re-check — the peer's registration lands between them:
    // fire on the SECOND read of the owners key (the re-check's own read).
    armPeerRegistrationAt((op, key) => op === "get" && key === CHAT_HISTORY_OWNERS_KEY, 2);
    expect(store.clearConversationSnapshot()).toBe("skipped-peer");
    expect(istorage.getItem(keys.snapshot)).not.toBeNull();
  });

  it("CHS-138d: the residual window — B registering after A's final re-check still yields a REFUSING acquisition for B", () => {
    const store = createChatHistoryStore({ keys, storage: istorage as unknown as ChatHistoryStorage, now: clock, tabId: "tab-A" });
    // B lands in the sub-millisecond window between A's re-check and A's
    // removeItem: A completes the discard (B registered too late to block).
    armPeerRegistrationAt((op, key) => op === "remove" && key === keys.snapshot && istorage.getItem(CHAT_HISTORY_TOMBSTONE_KEY) !== null);
    expect(store.clearAndFenceCurrent()).toBe("removed");
    expect(istorage.getItem(keys.snapshot)).toBeNull();
    expect(isChatHistoryFenced(istorage as unknown as ChatHistoryStorage, keys.snapshot)).toBe(true);
    // B does NOT finish acquiring the discarded drawer: its fresh store
    // refuses both restore and persistence (fail closed), so B never
    // silently operates on deleted storage.
    const peerStore = createChatHistoryStore({ keys, storage: istorage as unknown as ChatHistoryStorage, now: clock, tabId: "tab-B" });
    expect(peerStore.load()).toBeNull();
    expect(peerStore.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "late", phase: undefined })).toBe(false);
    expect(peerStore.isClosed()).toBe(true);
  });

  it("CHS-138e: A's abort removes ONLY its own provisional key — a committed peer fence survives untouched", () => {
    // Another tab committed a fence for this drawer earlier (its own
    // discard): A's aborted discard must not strip that committed blob
    // entry while skipping the delete — A's rollback touches only its own
    // provisional key. The peer claim registers on the RE-CHECK's owners
    // read (occurrence 2) so the abort path actually runs.
    istorage.setItem(CHAT_HISTORY_TOMBSTONE_KEY, JSON.stringify([{ hash: keys.snapshot, at: now }]));
    const store = createChatHistoryStore({ keys, storage: istorage as unknown as ChatHistoryStorage, now: clock, tabId: "tab-A" });
    armPeerRegistrationAt((op, key) => op === "get" && key === CHAT_HISTORY_OWNERS_KEY, 2);
    expect(store.clearAndFenceCurrent()).toBe("skipped-peer");
    expect(isChatHistoryFenced(istorage as unknown as ChatHistoryStorage, keys.snapshot)).toBe(true);
    expect(istorage.getItem(keys.snapshot)).not.toBeNull();
    expect(istorage.getItem(`${CHAT_HISTORY_PROVISIONAL_PREFIX}${keys.snapshot}`)).toBeNull();
  });

  it("CHS-138f: an already-fenced drawer still discards idempotently when no peer claim appears", () => {
    const store = createChatHistoryStore({ keys, storage: istorage as unknown as ChatHistoryStorage, now: clock, tabId: "tab-A" });
    expect(store.clearAndFenceCurrent()).toBe("removed");
    expect(istorage.getItem(keys.snapshot)).toBeNull();
    // Repeat close: confirmed-removed short-circuit (R16-5 posture).
    expect(store.clearAndFenceCurrent()).toBe("removed");
  });

  it("CHS-138g: retargetKeys' inline predecessor removal re-checks the lease and aborts on a mid-check peer registration", async () => {
    // The spike protocol extended to the inline removal site: the first
    // lease check passes, the peer's claim lands during the re-check's
    // owners read (occurrence 2) — the removal ABORTS and the predecessor
    // stays at rest (TTL sweep covers); the residual window is closed on
    // the peer's side by its fence check.
    const store = createChatHistoryStore({ keys, storage: istorage as unknown as ChatHistoryStorage, now: clock, tabId: "tab-A" });
    const next = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    if (!next) throw new Error("key derivation unavailable in test environment");
    armPeerRegistrationAt((op, key) => op === "get" && key === CHAT_HISTORY_OWNERS_KEY, 2);
    store.retargetKeys(next, CONVERSATION_B);
    expect(istorage.getItem(keys.snapshot)).not.toBeNull(); // aborted: predecessor kept
    expect(istorage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`)).not.toBeNull();
  });

  it("CHS-138h: removeCapturedSnapshot re-checks the lease and aborts the deferred deletion on the same interleaving", () => {
    // Same protocol on the deferred predecessor removal: a peer claim that
    // lands after the first check aborts the removal AND retains the key
    // (R16-13) so the next explicit discard retries it.
    const store = createChatHistoryStore({ keys, storage: istorage as unknown as ChatHistoryStorage, now: clock, tabId: "tab-A" });
    armPeerRegistrationAt((op, key) => op === "get" && key === CHAT_HISTORY_OWNERS_KEY, 2);
    expect(store.removeCapturedSnapshot(keys.snapshot)).toBe(false);
    expect(istorage.getItem(keys.snapshot)).not.toBeNull(); // aborted: drawer kept
    expect(store.peekDiscardTargetKey()).toBe(keys.snapshot); // retained for retry
    // The peer's claim gone: the deferred deletion proceeds (both checks pass).
    istorage.removeItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`);
    expect(store.removeCapturedSnapshot(keys.snapshot)).toBe(true);
    expect(istorage.getItem(keys.snapshot)).toBeNull();
  });

  it("CHS-138i: a committed fence landing DURING A's discard survives the abort — rollback touches only A's provisional key (CodeRabbit 4970210683)", () => {
    // The `fencedBySelf` shared-blob guard could only protect fences that
    // PREDATED the observation; one landing after it merged under the same
    // hash and the abort cleared both intents. The provisional-key design
    // never touches the blob on abort: a concurrent sweep's committed entry
    // (here stamped LATER than A's provisional write) survives untouched.
    const store = createChatHistoryStore({ keys, storage: istorage as unknown as ChatHistoryStorage, now: clock, tabId: "tab-A" });
    // The peer claim AND the concurrent committed fence land on the
    // RE-CHECK's owners read (the second exact-key read of the owners key).
    istorage.hookMatch = (op, key) => op === "get" && key === CHAT_HISTORY_OWNERS_KEY;
    istorage.hookOccurrence = 2;
    istorage.hook = () => {
      istorage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`, String(now));
      istorage.setItem(CHAT_HISTORY_TOMBSTONE_KEY, JSON.stringify([{ hash: keys.snapshot, at: now + 5000 }]));
    };
    expect(store.clearAndFenceCurrent()).toBe("skipped-peer");
    // The committed fence (later at) survives; A's provisional key is gone;
    // the drawer is intact.
    expect(isChatHistoryFenced(istorage as unknown as ChatHistoryStorage, keys.snapshot)).toBe(true);
    expect(istorage.getItem(keys.snapshot)).not.toBeNull();
    expect(istorage.getItem(`${CHAT_HISTORY_PROVISIONAL_PREFIX}${keys.snapshot}`)).toBeNull();
  });

  it("CHS-150: two same-millisecond discard attempts keep distinct registrations — one abort never removes the other's gate (follow-up on 4970210683)", () => {
    const gate = `${CHAT_HISTORY_PROVISIONAL_PREFIX}${keys.snapshot}`;
    const store = createChatHistoryStore({ keys, storage: istorage as unknown as ChatHistoryStorage, now: clock, tabId: "tab-A" });
    // Tab B's concurrent discard of the SAME drawer overwrites the gate with
    // its own (at, nonce) — same clock millisecond as A's stamp — and
    // registers its claim, all during A's re-check read. A's abort must
    // leave B's registration alone (nonce identity: A's rollback is a
    // compare-and-delete against A's own value).
    istorage.hookMatch = (op, key) => op === "get" && key === CHAT_HISTORY_OWNERS_KEY;
    istorage.hookOccurrence = 2;
    istorage.hook = () => {
      istorage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`, String(now));
      istorage.setItem(gate, JSON.stringify({ at: now, nonce: "tab-b-concurrent-attempt" }));
    };
    expect(store.clearAndFenceCurrent()).toBe("skipped-peer");
    expect(istorage.getItem(keys.snapshot)).not.toBeNull();
    // B's gate survives A's abort — peers keep deferring through B's window.
    const surviving = JSON.parse(String(istorage.getItem(gate))) as { at: number; nonce: string };
    expect(surviving.nonce).toBe("tab-b-concurrent-attempt");
    expect(surviving.at).toBe(now);
  });

  it("CHS-151: a registration landing between the rollback's read and removal — the documented one-call residual (follow-up on 4970210683)", () => {
    const gate = `${CHAT_HISTORY_PROVISIONAL_PREFIX}${keys.snapshot}`;
    const store = createChatHistoryStore({ keys, storage: istorage as unknown as ChatHistoryStorage, now: clock, tabId: "tab-A" });
    // Interleaving 2 demanded by the review: the peer claim registers on
    // the re-check (occurrence 2 of the owners-key reads) so A aborts, and
    // tab B's registration then lands on the gate between A's rollback
    // read and its removeItem (the hook re-arms itself for the gate
    // removal). localStorage has no conditional delete, so A's removal
    // takes B's value with it — the documented one-call residual. It is
    // bounded: B's commit writes the durable tombstone blob entry BEFORE
    // its own removeItem, so a peer slipping through the lifted deferral
    // still ends refused/closed on the committed fence, and a crashed B
    // self-limits via the TTL. This cell PINS the residual so any change
    // to it is deliberate.
    istorage.hookMatch = (op, key) => op === "get" && key === CHAT_HISTORY_OWNERS_KEY;
    istorage.hookOccurrence = 2; // occurrence 1 = the first lease check's read
    istorage.hook = () => {
      istorage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`, String(now));
      // Re-arm: fire once more, on A's gate removal.
      istorage.hookMatch = (op, key) => op === "remove" && key === gate;
      istorage.hookOccurrence = 3;
      istorage.hook = () => {
        istorage.setItem(gate, JSON.stringify({ at: now + 5, nonce: "tab-b-between-read-and-remove" }));
      };
    };
    expect(store.clearAndFenceCurrent()).toBe("skipped-peer");
    expect(istorage.getItem(keys.snapshot)).not.toBeNull();
    // Residual pinned: B's gate was taken by A's removal. The drawer is
    // intact and the committed blob untouched — B's own sequence decides
    // the end state (its commit writes the durable fence before deleting).
    expect(istorage.getItem(gate)).toBeNull();
  });

  it("CHS-141: discovery skips a drawer held by a live provisional fence", async () => {
    // The provisionally-held drawer is seeded NEWER so it would WIN
    // without the skip — the assertion pins the provisional gate, not an
    // unseeded key. A healthy older sibling still wins with the gate.
    const sibling = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    if (!sibling) throw new Error("key derivation unavailable in test environment");
    istorage.setItem(keys.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId: CONVERSATION_A, savedAt: now,
      messages: [{ id: "m1", role: "user", text: "discarding", timestamp: 1 }], draft: "", phase: null, interruptedAtSave: false,
    }));
    istorage.setItem(sibling.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId: CONVERSATION_B, savedAt: now - 10,
      messages: [{ id: "m1", role: "user", text: "sibling", timestamp: 1 }], draft: "", phase: null, interruptedAtSave: false,
    }));
    istorage.setItem(`${CHAT_HISTORY_PROVISIONAL_PREFIX}${keys.snapshot}`, JSON.stringify({ at: now }));
    const discovered = discoverMostRecentDrawer(istorage as unknown as ChatHistoryStorage, keys, now);
    expect(discovered).not.toBeNull();
    expect(discovered!.key).toBe(sibling.snapshot);
    // Control: the gate removed, the newer drawer wins again.
    istorage.removeItem(`${CHAT_HISTORY_PROVISIONAL_PREFIX}${keys.snapshot}`);
    const control = discoverMostRecentDrawer(istorage as unknown as ChatHistoryStorage, keys, now);
    expect(control!.key).toBe(keys.snapshot);
  });
});

// ---------------------------------------------------------------------------
// R18-6 (CodeRabbit 4956070415 / architecture review 6383678582 A-4):
// page-unique tab identity. An opener-created tab INHERITS sessionStorage,
// so a bare `kn-dock-tab-id` is shared by two live pages — one claim key,
// and either close fences+deletes the drawer under the other. The stored
// entry must validate as THIS page's own (page-instance id) to be reused;
// otherwise a fresh crypto-random id is minted.
// Control objective: OWASP ASVS V5.1 (claim identity integrity on shared
// client storage across live pages).
// ---------------------------------------------------------------------------
describe("UT-CONSOLE-CHS-139: page-unique tab identity (R18-6)", () => {
  const TAB_KEY = "kn-dock-tab-id";

  it("CHS-139a: reuses the stored id across remounts of the same page (stable identity)", () => {
    sessionStorage.removeItem(TAB_KEY);
    const first = getChatHistoryTabId();
    const second = getChatHistoryTabId();
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f-]{36}$/i);
    const stored = JSON.parse(String(sessionStorage.getItem(TAB_KEY))) as { pageId: string; tabId: string };
    expect(stored.tabId).toBe(first);
  });

  it("CHS-139b: an opener-INHERITED entry is never reused — both live pages get distinct claim identities", () => {
    // The opener page's entry (a different pageId) sits in this tab's
    // inherited sessionStorage copy: trusting it would give both live pages
    // ONE claim key, so either close could revoke the other's drawer.
    sessionStorage.setItem(TAB_KEY, JSON.stringify({ pageId: "opener-page-instance", tabId: "tab-opener" }));
    const minted = getChatHistoryTabId();
    expect(minted).not.toBe("tab-opener");
    expect(minted).toMatch(/^[0-9a-f-]{36}$/i);
    // Stable across remounts, and the inherited entry was replaced by this
    // page's own — a later read validates and reuses it.
    expect(getChatHistoryTabId()).toBe(minted);
    const stored = JSON.parse(String(sessionStorage.getItem(TAB_KEY))) as { pageId: string; tabId: string };
    expect(stored.tabId).toBe(minted);
    expect(stored.pageId).not.toBe("opener-page-instance");
  });

  it("CHS-139c: a malformed or legacy bare-UUID entry is never trusted — a fresh id is minted each time", () => {
    sessionStorage.setItem(TAB_KEY, "not json");
    const minted = getChatHistoryTabId();
    expect(minted).toMatch(/^[0-9a-f-]{36}$/i);
    expect(getChatHistoryTabId()).toBe(minted);
    // The pre-R18-6 bare-UUID format: not this page's validated own.
    sessionStorage.setItem(TAB_KEY, "11111111-1111-4111-8111-111111111111");
    const reMinted = getChatHistoryTabId();
    expect(reMinted).not.toBe("11111111-1111-4111-8111-111111111111");
    expect(getChatHistoryTabId()).toBe(reMinted);
    // A structurally valid JSON entry with wrong-typed fields: still never trusted.
    sessionStorage.setItem(TAB_KEY, JSON.stringify({ pageId: 42, tabId: null }));
    const third = getChatHistoryTabId();
    expect(third).not.toBe(reMinted);
    expect(getChatHistoryTabId()).toBe(third);
    sessionStorage.removeItem(TAB_KEY);
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit #379 round 1: provisional-fence defer semantics, crashed-key
// cleanup, claim-scan safety, retarget retention/binding, confirmed-discard
// reset and fenced restoreSnapshot. Control objectives: OWASP ASVS V5.1
// (data integrity on shared client storage), FedRAMP AU-2/AU-3 (discarded
// audit records must not resurrect; kept records stay complete).
// ---------------------------------------------------------------------------
describe("UT-CONSOLE-CHS-142: CodeRabbit #379 round 1 — provisional fences, scan safety, retarget discipline", () => {
  const seedDrawerAt = (k: ChatHistoryKeys, savedAt = now) =>
    storage.setItem(k.snapshot, JSON.stringify({ version: 1, conversationId: CONVERSATION_A, savedAt, messages: [], draft: "", phase: null, interruptedAtSave: false }));
  const provisionalKey = `${CHAT_HISTORY_PROVISIONAL_PREFIX}`;

  it("CHS-142: a live provisional fence DEFERS the peer's save/record/load without closing; an abort restores saving (4970210677)", () => {
    seedDrawerAt(keys);
    storage.setItem(`${provisionalKey}${keys.snapshot}`, JSON.stringify({ at: now }));
    const peer = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-B" });
    expect(peer.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "deferred", phase: undefined })).toBe(false);
    expect(peer.recordAbandonmentCancelled("rr-1")).toBe(false);
    expect(peer.load()).toBeNull();
    // DEFERRED, not closed — the aborted discard's rollback leaves the peer
    // fully usable.
    expect(peer.isClosed()).toBe(false);
    storage.removeItem(`${provisionalKey}${keys.snapshot}`);
    expect(peer.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "resumed", phase: undefined })).toBe(true);
    // The own-scope activation clear (clearChatHistoryTombstone) removes
    // COMMITTED blob entries only — a LIVE provisional key (an in-flight
    // discard) keeps deferring until its owner commits or aborts.
    storage.setItem(`${provisionalKey}${keys.snapshot}`, JSON.stringify({ at: now }));
    clearChatHistoryTombstone(storage, keys.snapshot);
    expect(peer.load()).toBeNull();
    expect(peer.isClosed()).toBe(false);
    storage.removeItem(`${provisionalKey}${keys.snapshot}`);
  });

  it("CHS-143: a crashed discard's expired provisional key is ignored by readers and pruned by the heartbeat (4970210677)", () => {
    seedDrawerAt(keys);
    // Skew-tolerant expiry: the stamp is far beyond TTL + clock-skew.
    const ancient = now - CHAT_HISTORY_PROVISIONAL_TTL_MS - 10 * 60 * 1000;
    storage.setItem(`${provisionalKey}${keys.snapshot}`, JSON.stringify({ at: ancient }));
    const peer = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-B" });
    // Expired: ignored — the peer saves and loads normally.
    expect(peer.load()).not.toBeNull();
    expect(peer.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    expect(storage.getItem(`${provisionalKey}${keys.snapshot}`)).not.toBeNull(); // still at rest
    // The heartbeat prune physically collects it.
    peer.refreshOwnClaim();
    expect(storage.getItem(`${provisionalKey}${keys.snapshot}`)).toBeNull();
    // A malformed provisional value fails safe while present (readers
    // defer) and is collected the same way.
    storage.setItem(`${provisionalKey}${keys.snapshot}`, "not json");
    expect(peer.load()).toBeNull(); // fail-safe defer, store stays open
    peer.refreshOwnClaim();
    expect(storage.getItem(`${provisionalKey}${keys.snapshot}`)).toBeNull();
  });

  it("CHS-144: the claim scan never removes during the index enumeration — a peer claim behind three malformed claims still blocks (4970210647)", () => {
    // Insertion order matters: the in-loop removals of the old code shifted
    // later keys past their indices and skipped the peer's claim entirely.
    seedDrawerAt(keys);
    for (let i = 0; i < 3; i += 1) {
      storage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:bad-${i}`, "not-a-number");
    }
    storage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`, String(now));
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    expect(store.clearAndFenceCurrent()).toBe("skipped-peer");
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    // All malformed claim values were collected AFTER the scan.
    for (let i = 0; i < 3; i += 1) {
      expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:bad-${i}`)).toBeNull();
    }
    // The peer's live claim was seen at its own index (never skipped by the
    // scan's removals) and survives the skip — its own close is never
    // self-blocked within the lease window.
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`)).not.toBeNull();
  });

  it("CHS-145: retargetKeys RETAINS an unremoved predecessor — lease skip and denied removal both retry later (4970210710)", async () => {
    const predecessor = keys.snapshot;
    seedDrawerAt(keys);
    const successor = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    if (!successor) throw new Error("key derivation unavailable in test environment");
    // (a) A fresh peer claim skips the inline removal: the predecessor is
    // retained for the next explicit discard.
    const peer = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-B" });
    expect(peer.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    store.retargetKeys(successor, CONVERSATION_B);
    expect(storage.getItem(predecessor)).not.toBeNull();
    expect(store.peekDiscardTargetKey()).toBe(predecessor); // retained
    // The later Close retries BOTH drawers (lease-gated).
    storage.removeItem(`${CHAT_HISTORY_OWNERS_KEY}:${predecessor}:tab-B`);
    storage.removeItem(`${CHAT_HISTORY_OWNERS_KEY}:${successor.snapshot}:tab-B`);
    expect(store.clearAndFenceCurrent()).toBe("removed");
    expect(storage.getItem(predecessor)).toBeNull();
    expect(storage.getItem(successor.snapshot)).toBeNull();
    // (b) A denied removeItem retains the predecessor the same way, and the
    // later Close retries it once storage recovers (follow-up 4970448657).
    seedDrawerAt(keys);
    const store2 = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    storage.failOn = (key) => key === predecessor;
    store2.retargetKeys(successor, CONVERSATION_B);
    storage.failOn = undefined;
    expect(storage.getItem(predecessor)).not.toBeNull();
    expect(store2.peekDiscardTargetKey()).toBe(predecessor);
    expect(store2.clearAndFenceCurrent()).toBe("removed");
    expect(storage.getItem(predecessor)).toBeNull();
    expect(storage.getItem(successor.snapshot)).toBeNull();
    // (c) A stale retention from an earlier attempt is DROPPED once the
    // inline removal succeeds (follow-up 4970448657): the later Close
    // targets the CURRENT key, not a phantom.
    seedDrawerAt(keys);
    const store3 = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    store3.markRetainedSnapshot(predecessor); // stale retention
    store3.retargetKeys(successor, CONVERSATION_B); // inline removal succeeds
    expect(storage.getItem(predecessor)).toBeNull();
    expect(store3.peekDiscardTargetKey()).toBe(successor.snapshot); // not the stale key
    expect(store3.clearAndFenceCurrent()).toBe("removed");
    expect(storage.getItem(successor.snapshot)).toBeNull();
  });

  it("CHS-146: the drawer key and the bound conversation id change TOGETHER (4970210721)", async () => {
    const successor = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    if (!successor) throw new Error("key derivation unavailable in test environment");
    // A key change without the successor id is a contract error, not a
    // silent stale binding.
    const store = createChatHistoryStore({ keys, conversationId: CONVERSATION_A, storage, now: clock, tabId: "tab-A" });
    expect(() => store.retargetKeys(successor)).toThrow(/successor conversationId/);
    // With the id the binding moves with the key: A's saves are refused
    // into B's drawer, B's saves are accepted.
    store.retargetKeys(successor, CONVERSATION_B);
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "stale", phase: undefined })).toBe(false);
    expect(storage.getItem(successor.snapshot)).toBeNull();
    expect(store.save({ conversationId: CONVERSATION_B, messages: [message()], draft: "fresh", phase: undefined })).toBe(true);
    expect(storage.getItem(successor.snapshot)).not.toBeNull();
  });

  it("CHS-147: a successful save clears the confirmed-discard flag — a later Close deletes and fences the re-saved drawer (4970210732)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    expect(store.clearConversationSnapshot()).toBe("removed"); // sets discardConfirmed
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "re-saved", phase: undefined })).toBe(true);
    store.close();
    // Pre-fix the short-circuit reported "removed" while leaving the
    // re-saved bytes at rest and unfenced.
    expect(store.clearAndFenceCurrent()).toBe("removed");
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(true);
  });

  it("CHS-148: restoreSnapshot refuses fenced/unreadable targets and undoes a post-write fence detection (4970210699)", async () => {
    const raw = JSON.stringify({
      version: 1, conversationId: CONVERSATION_A, savedAt: now,
      messages: [{ id: "m1", role: "user", text: "captured", timestamp: 1 }], draft: "", phase: null, interruptedAtSave: false,
    });
    // The captured key's session sentinel derivation is exact.
    expect(keys.snapshot.slice(0, keys.snapshot.lastIndexOf(":"))).toBe(sessionFenceKeyOf(keys.drawerPrefix));
    // (a) A swept session (fresh sentinel) refuses the restore.
    writeSessionFenceStrict(storage, keys.drawerPrefix, now);
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    store.restoreSnapshot({ key: keys.snapshot, raw });
    expect(storage.getItem(keys.snapshot)).toBeNull();
    storage.removeItem(sessionFenceKeyOf(keys.drawerPrefix));
    // (b) A committed drawer tombstone refuses the restore.
    writeChatHistoryTombstone(storage, keys.snapshot, now);
    store.restoreSnapshot({ key: keys.snapshot, raw });
    expect(storage.getItem(keys.snapshot)).toBeNull();
    clearChatHistoryTombstone(storage, keys.snapshot);
    // (c) Healthy: the restore lands (closed-agnostic).
    store.restoreSnapshot({ key: keys.snapshot, raw });
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    storage.removeItem(keys.snapshot);
    // (d) A fence landing BETWEEN the pre-check and the write: the written
    // bytes are removed again — a swept session never holds resurrected
    // data at rest.
    const racing = new MemoryStorage();
    racing.setItem(CHAT_HISTORY_TOMBSTONE_KEY, "[]");
    const original = storage;
    racing.getItem = (key: string) => original.getItem(key);
    racing.setItem = (key: string, value: string) => {
      original.setItem(key, value);
      if (key === keys.snapshot) writeChatHistoryTombstone(original, keys.snapshot, now);
    };
    racing.removeItem = (key: string) => original.removeItem(key);
    racing.key = (index: number) => original.key(index);
    const racingStore = createChatHistoryStore({ keys, storage: racing, now: clock, tabId: "tab-A" });
    racingStore.restoreSnapshot({ key: keys.snapshot, raw });
    expect(original.getItem(keys.snapshot)).toBeNull();
    expect(hasChatHistoryTombstone(original, keys.snapshot)).toBe(true);
    clearChatHistoryTombstone(original, keys.snapshot);
    // (e) A live provisional fence (a peer discarding this drawer right
    // now) refuses the restore — never resurrect into a mid-flight delete.
    storage.setItem(`${provisionalKey}${keys.snapshot}`, JSON.stringify({ at: now }));
    store.restoreSnapshot({ key: keys.snapshot, raw });
    expect(storage.getItem(keys.snapshot)).toBeNull();
    storage.removeItem(`${provisionalKey}${keys.snapshot}`);
  });

  it("CHS-149: a restore into the CURRENT drawer clears the confirmed-discard flag (fresh-eyes round 1)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    expect(store.clearConversationSnapshot()).toBe("removed"); // discardConfirmed = true
    const captured = { key: keys.snapshot, raw: JSON.stringify({
      version: 1, conversationId: CONVERSATION_A, savedAt: now,
      messages: [{ id: "m1", role: "user", text: "recovered", timestamp: 1 }], draft: "", phase: null, interruptedAtSave: false,
    }) };
    store.restoreSnapshot(captured);
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    store.close();
    // Pre-fix the short-circuit reported "removed" leaving the recovered
    // bytes at rest, unfenced — restorable on reload despite the Close.
    expect(store.clearAndFenceCurrent()).toBe("removed");
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(hasChatHistoryTombstone(storage, keys.snapshot)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Round 15 M7 (review 6374708954): the session-wide D9 fence — the strict
// sign-out paths must block drawer saves for drawers they could NOT
// enumerate (a peer tab's unsaved draft timer). Control objective: FedRAMP
// AU-2 (audit-record completeness across session termination).
// ---------------------------------------------------------------------------
describe("session-wide D9 fence (round 15 M7)", () => {
  const seedDrawerAt = (k: ChatHistoryKeys, savedAt = now) =>
    storage.setItem(k.snapshot, JSON.stringify({ version: 1, conversationId: CONVERSATION_A, savedAt, messages: [], draft: "", phase: null, interruptedAtSave: false }));

  it("a fresh session sentinel blocks saves AND loads on an open store (CodeRabbit 4970210626)", () => {
    // UT-CONSOLE-CHS-114: the unsaved-drawer scenario — a store created for
    // a session whose sentinel says "swept" must fail closed on save.
    // Round-1 restructure: the load() refusal is proven on a FRESH, OPEN
    // store with a seeded drawer (the old cell loaded on the store the
    // rejected save() had already closed, so it passed even with the
    // session-fence check removed); an unfenced control load follows.
    writeSessionFenceStrict(storage, keys.drawerPrefix, now);
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "late draft", phase: undefined })).toBe(false);
    expect(storage.getItem(keys.snapshot)).toBeNull();
    // The session fence refuses the restore of a SEEDED drawer on a fresh,
    // open store — the session-fence behavior, not the closed-store guard.
    seedDrawerAt(keys);
    const openStore = createChatHistoryStore({ keys, storage, now: clock });
    expect(openStore.isClosed()).toBe(false);
    expect(openStore.load()).toBeNull();
    expect(openStore.isClosed()).toBe(false);
    // Control: same seeded snapshot, sentinel removed — the load succeeds.
    storage.removeItem(sessionFenceKeyOf(keys.drawerPrefix));
    const controlStore = createChatHistoryStore({ keys, storage, now: clock });
    expect(controlStore.load()).not.toBeNull();
  });

  it("an expired sentinel stops blocking; a foreign session's sentinel never blocks this one", async () => {
    // UT-CONSOLE-CHS-115: TTL-bounded — the sentinel outlives individual
    // drawer cleanup within its own session but not the retention window.
    writeSessionFenceStrict(storage, keys.drawerPrefix, now - CHAT_HISTORY_TTL_MS - 1);
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    // A FOREIGN session's fresh sentinel does not affect this session's saves.
    const foreign = await deriveChatHistoryScopeKeys(OTHER_PRINCIPAL);
    writeSessionFenceStrict(storage, foreign!.drawerPrefix, now);
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
  });

  it("an unreadable sentinel degrades and fails closed; malformed sentinel content stays lenient", () => {
    // UT-CONSOLE-CHS-116: same tri-state discipline as the per-key fence.
    writeSessionFenceStrict(storage, keys.drawerPrefix, now);
    const onDegrade = vi.fn();
    const store = createChatHistoryStore({ keys, storage, now: clock, onDegrade });
    storage.failRead = (key) => key === sessionFenceKeyOf(keys.drawerPrefix);
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(false);
    expect(onDegrade).toHaveBeenCalledTimes(1);
    storage.failRead = undefined;
    // The first store closed (fenced semantics); a fresh one proves the
    // malformed-content leniency on its own.
    storage.setItem(sessionFenceKeyOf(keys.drawerPrefix), "{not json");
    const fresh = createChatHistoryStore({ keys, storage, now: clock, onDegrade });
    expect(fresh.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
  });

  it("the session fence gates discovery; the sentinel is skipped by the scoped/stale sweeps (CodeRabbit 4970210655)", () => {
    // UT-CONSOLE-CHS-117: enumeration treatments — no sweep deletes a fresh
    // sentinel; discovery reads the sentinel as a FENCE before ranking
    // (round 1): a swept session offers no restore candidate, fenced or
    // unreadable alike, with an unfenced control and an unreadable probe.
    writeSessionFenceStrict(storage, keys.drawerPrefix, now);
    expect(discoverMostRecentDrawer(storage, keys, now)).toBeNull();
    seedDrawerAt(keys);
    // A VALID seeded drawer is NOT a candidate while its session is fenced.
    expect(discoverMostRecentDrawer(storage, keys, now)).toBeNull();
    // Unreadable sentinel: discovery fails closed the same way.
    storage.failRead = (key) => key === sessionFenceKeyOf(keys.drawerPrefix);
    expect(discoverMostRecentDrawer(storage, keys, now)).toBeNull();
    storage.failRead = undefined;
    // Control: sentinel removed — greatest-savedAt selection is unchanged.
    storage.removeItem(sessionFenceKeyOf(keys.drawerPrefix));
    const discovered = discoverMostRecentDrawer(storage, keys, now);
    expect(discovered).not.toBeNull();
    expect(discovered!.key).toBe(keys.snapshot);
    // The sweeps never delete a fresh sentinel.
    writeSessionFenceStrict(storage, keys.drawerPrefix, now);
    sweepScopedChatHistory(storage, { mode: "all", now });
    expect(storage.getItem(sessionFenceKeyOf(keys.drawerPrefix))).not.toBeNull();
    sweepStalePartitions(storage, keys, now);
    expect(storage.getItem(sessionFenceKeyOf(keys.drawerPrefix))).not.toBeNull();
  });

  it("sweepExpiredChatHistory removes an expired sentinel and keeps a fresh one", () => {
    // UT-CONSOLE-CHS-118: the TTL branch hosts the sentinel's expiry.
    writeSessionFenceStrict(storage, keys.drawerPrefix, now - CHAT_HISTORY_TTL_MS - 1);
    const foreign = `${CHAT_HISTORY_DRAWER_PREFIX}${"f".repeat(64)}:${"a".repeat(64)}`;
    storage.setItem(foreign, JSON.stringify({ kind: "session-fence", at: now }));
    sweepExpiredChatHistory(storage, now);
    expect(storage.getItem(sessionFenceKeyOf(keys.drawerPrefix))).toBeNull();
    expect(storage.getItem(foreign)).not.toBeNull();
  });

  it("removeSessionDrawers deletes its own session's sentinel; the deferred draft window is receipted", () => {
    // UT-CONSOLE-CHS-119: the auth-session-replaced path tombstones every
    // existing key (D8) and takes the sentinel with it.
    writeSessionFenceStrict(storage, keys.drawerPrefix, now);
    seedDrawerAt(keys);
    removeSessionDrawers(storage, keys.drawerPrefix, now);
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(storage.getItem(sessionFenceKeyOf(keys.drawerPrefix))).toBeNull();
    expect(hasChatHistoryTombstone(storage, sessionFenceKeyOf(keys.drawerPrefix))).toBe(true);
  });

  it("writeSessionFenceStrict throws on denial (fail cleanup BEFORE deletion)", () => {
    // UT-CONSOLE-CHS-120: the strict write propagates so the caller's
    // auth-error retry gate fires before any sweep deletes anything.
    storage.failOn = (key) => key === sessionFenceKeyOf(keys.drawerPrefix);
    expect(() => writeSessionFenceStrict(storage, keys.drawerPrefix, now)).toThrow();
    storage.failOn = undefined;
  });

  it("exact-TTL boundary is expired for the sweeps too (round 15 A1 probe)", () => {
    // UT-CONSOLE-CHS-121: `now - savedAt === CHAT_HISTORY_TTL_MS` is EXPIRED
    // (>= semantics) for sweepExpiredChatHistory, matching discovery.
    storage.setItem(keys.snapshot, JSON.stringify({
      version: 1, conversationId: CONVERSATION_A, savedAt: now - CHAT_HISTORY_TTL_MS,
      messages: [], draft: "", phase: null, interruptedAtSave: false,
    }));
    sweepExpiredChatHistory(storage, now);
    expect(storage.getItem(keys.snapshot)).toBeNull();
  });

  it("dual-prefix enumeration fails closed under a denied verify (round 15 A1 probe)", () => {
    // UT-CONSOLE-CHS-122: a v1 legacy leftover AND a v2 drawer are BOTH
    // enumerated; a denied verify-read of either fails the sweep.
    const legacyKey = `${CHAT_HISTORY_PREFIX}${keys.tombstone}:${"a".repeat(64)}`;
    storage.setItem(legacyKey, "{}");
    storage.setItem(keys.snapshot, "{}");
    storage.failRead = (key) => key === legacyKey;
    expect(() => sweepScopedChatHistory(storage, { mode: "all", now })).toThrow(/sweep failed/);
    storage.failRead = undefined;
    // With storage healthy both prefixes are swept.
    sweepScopedChatHistory(storage, { mode: "all", now });
    expect(storage.getItem(legacyKey)).toBeNull();
    expect(storage.getItem(keys.snapshot)).toBeNull();
  });

  it("the closed-store idempotent short-circuit is claim-independent (round 15 A2 probe 12 + round 16 R16-5)", () => {
    // UT-CONSOLE-CHS-123: a closed store with NO confirmed discard still
    // runs the gated discard (write closure is not deletion — an absent
    // target is a no-op success); after a CONFIRMED discard the repeat
    // short-circuits "removed" regardless of claims, so repeated "New
    // conversation" attempts never loop on the retry error.
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    store.close();
    expect(store.clearConversationSnapshot()).toBe("removed");
    // Confirmed now: a foreign claim cannot make the repeat report failure
    // (per-claim-key shape, round 17).
    storage.setItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-B`, String(now));
    expect(store.clearConversationSnapshot()).toBe("removed");
    expect(store.clearAndFenceCurrent()).toBe("removed");
  });

  it("a fence-read closure is not a deletion — the discard still runs (round 16 R16-5)", () => {
    // UT-CONSOLE-CHS-130: a temporary fence-read failure closes the store
    // mid-save WITHOUT deleting the drawer; after storage recovers, the
    // explicit discard must still remove it — never a false "removed" that
    // lets the old conversation restore on reload.
    seedDrawerAt(keys);
    const onDegrade = vi.fn();
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A", onDegrade });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    // The unreadable fence refuses the NEXT save and closes the store —
    // the drawer stays at rest.
    storage.failRead = (key) => key === CHAT_HISTORY_TOMBSTONE_KEY;
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "more", phase: undefined })).toBe(false);
    storage.failRead = undefined;
    expect(store.isClosed()).toBe(true);
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    // The explicit discard still removes it.
    expect(store.clearAndFenceCurrent()).toBe("removed");
    expect(storage.getItem(keys.snapshot)).toBeNull();
  });

  it("getChatHistoryTabId falls back to an in-memory id when sessionStorage is denied", () => {
    // UT-CONSOLE-CHS-124 (probe 15): degraded mode, fail-safe direction —
    // a denied sessionStorage mints a stable in-memory id (a remounted
    // same-tab owner may see a spurious peer-kept notice; data-preserving).
    const original = globalThis.sessionStorage;
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get() { throw new DOMException("denied", "SecurityError"); },
    });
    try {
      const first = getChatHistoryTabId();
      const second = getChatHistoryTabId();
      expect(first).toBe(second);
      expect(first).toMatch(/^[0-9a-f-]{36}$/i);
    } finally {
      Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: original });
    }
  });

  it("a denied claims read never fails the save it follows (advisory refresh)", () => {
    // UT-CONSOLE-CHS-125: refreshClaim is advisory — readOwners returning
    // null (denied read) skips the refresh silently; the drawer write
    // itself succeeds and stays.
    seedDrawerAt(keys);
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    storage.failRead = (key) => key === CHAT_HISTORY_OWNERS_KEY;
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    storage.failRead = undefined;
  });

  it("a claim write keeps entries whose existence cannot be verified", () => {
    // UT-CONSOLE-CHS-126: the prune's existence probe is denied for ANOTHER
    // tab's stale claim — the entry survives the prune (never drop what you
    // cannot verify), while this tab's claim is written. Round 17: pruning
    // rides the heartbeat, so the probe drives refreshOwnClaim.
    const otherKey = `${keys.drawerPrefix}unverifiable`;
    const otherClaim = `${CHAT_HISTORY_OWNERS_KEY}:${otherKey}:tab-X`;
    storage.setItem(otherClaim, String(now - 91_000));
    storage.failRead = (key) => key === otherKey;
    seedDrawerAt(keys);
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    store.refreshOwnClaim(); // claim write + prune (existence unverifiable: kept)
    storage.failRead = undefined;
    expect(storage.getItem(otherClaim)).not.toBeNull(); // unverifiable: kept
    expect(storage.getItem(`${CHAT_HISTORY_OWNERS_KEY}:${keys.snapshot}:tab-A`)).not.toBeNull();
  });

  it("a future-tampered sentinel timestamp does not block (skew-bounded)", () => {
    // UT-CONSOLE-CHS-127: a sentinel stamped beyond the clock-skew tolerance
    // is treated as unfenced — a tampered future timestamp must not extend
    // the save-fence window.
    writeSessionFenceStrict(storage, keys.drawerPrefix, now + 10 * 60 * 1000 + 1);
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
  });

  it("a failed predecessor cleanup retains the key — the next discard covers BOTH (round 16 R16-13)", () => {
    // UT-CONSOLE-CHS-131: terminal rotation saved drawer B but removing the
    // predecessor A FAILED; the key must stay tracked so the next explicit
    // discard (lease-gated) retries it alongside the current key instead of
    // leaving a restorable stale transcript behind.
    const predecessor = keys.snapshot;
    seedDrawerAt(keys);
    const successor = { ...keys, snapshot: `${keys.drawerPrefix}successor` };
    seedDrawerAt(successor as ChatHistoryKeys);
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    // The automatic-rotation retarget keeps the predecessor (deferred
    // deletion); A is the captured predecessor key.
    store.retargetKeys(successor, CONVERSATION_B, { keepPredecessor: true });
    // The deferred removal of A is denied.
    storage.failOn = (key) => key === predecessor;
    expect(store.removeCapturedSnapshot(predecessor)).toBe(false);
    storage.failOn = undefined;
    // A is still at rest AND retained; B is the current write key.
    expect(storage.getItem(predecessor)).not.toBeNull();
    expect(store.peekDiscardTargetKey()).toBe(predecessor);
    // Round 17 coverage margin (probes the retained-set idempotence and the
    // capture/restore guards): re-marking the SAME key does not duplicate
    // it; a closed store refuses capture; restoring a null raw is a no-op.
    store.markRetainedSnapshot(predecessor);
    store.retainCurrentSnapshot();
    store.close();
    expect(store.captureCurrentSnapshot()).toBeNull();
    store.restoreSnapshot({ key: predecessor, raw: null });
    expect(storage.getItem(predecessor)).not.toBeNull(); // untouched
    store.reopen();
    // The next explicit discard removes BOTH (no peer claims present).
    expect(store.clearAndFenceCurrent()).toBe("removed");
    expect(storage.getItem(predecessor)).toBeNull();
    expect(storage.getItem(successor.snapshot)).toBeNull();
  });

  it("the heartbeat refreshes the RETAINED drawer's claim too (round 16 R16-16)", () => {
    // UT-CONSOLE-CHS-132: after a failed rotation the predecessor is the
    // retained drawer at rest; the heartbeat must keep ITS claim fresh so
    // another tab cannot discard the only saved copy.
    const predecessor = keys.snapshot;
    seedDrawerAt(keys);
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    store.retainCurrentSnapshot();
    store.close();
    // Age the claim; the heartbeat refreshes the retained key (per-claim
    // shape, round 17).
    const claimKey = `${CHAT_HISTORY_OWNERS_KEY}:${predecessor}:tab-A`;
    storage.setItem(claimKey, String(now - CHAT_HISTORY_OWNER_LEASE_MS - 1));
    store.refreshOwnClaim();
    expect(storage.getItem(claimKey)).toBe(String(now));
  });

  it("an unverified (claim-read-refused) discard retains the old key — the next Close retries it (A-6)", async () => {
    // UT-CONSOLE-CHS-140 (architecture review 6383678582 A-6, pinning the
    // round-16 retained-set semantics): New conversation after a
    // skipped-unreadable discard must RETAIN the predecessor key so the
    // next explicit discard retries it — otherwise the old drawer could
    // restore on reload despite a later successful Close. The hook's
    // sequence: skipped clear → retainCurrentSnapshot → retarget with
    // keepPredecessor; the store's contract keeps the key in the retained
    // set so the later Close covers BOTH drawers.
    const predecessor = keys.snapshot;
    seedDrawerAt(keys);
    const store = createChatHistoryStore({ keys, storage, now: clock, tabId: "tab-A" });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "", phase: undefined })).toBe(true);
    // The claims read is denied: the discard is skipped UNVERIFIED, the
    // drawer stays at rest, and the old key must not be silently dropped.
    storage.failRead = (key) => key.startsWith(`${CHAT_HISTORY_OWNERS_KEY}:`);
    expect(store.clearConversationSnapshot()).toBe("skipped-unreadable");
    storage.failRead = undefined;
    expect(storage.getItem(predecessor)).not.toBeNull();
    store.retainCurrentSnapshot();
    const successor = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    if (!successor) throw new Error("key derivation unavailable in test environment");
    store.retargetKeys(successor, CONVERSATION_B, { keepPredecessor: true });
    // The later successful Close retries the predecessor alongside the
    // current key — the old drawer can no longer restore on reload.
    expect(store.clearAndFenceCurrent()).toBe("removed");
    expect(storage.getItem(predecessor)).toBeNull();
    expect(hasChatHistoryTombstone(storage, predecessor)).toBe(true);
    expect(storage.getItem(successor.snapshot)).toBeNull();
  });

  it("quota-blocked cleanup reclaims via the sweep, then writes the fence (round 16 R16-4)", () => {
    // UT-CONSOLE-CHS-133: a full origin rejects the sentinel write — the
    // sweep runs FIRST (reclaiming the condemned drawers' space), the fence
    // write retries, and cleanup succeeds. Non-quota denials never sweep.
    const condemned = keys.snapshot;
    seedDrawerAt(keys);
    let sweepCount = 0;
    storage.quotaOn = (key) => key === sessionFenceKeyOf(keys.drawerPrefix);
    writeSessionFenceThenSweep(storage, keys.drawerPrefix, now, () => {
      sweepCount += 1;
      // The sweep's own quota path: the reclaim frees the sentinel quota.
      storage.quotaOn = undefined;
      sweepScopedChatHistory(storage, { mode: "all", now });
    });
    // Quota path: reclaim sweep + window sweep (round 17 R17-2) = exactly 2.
    expect(sweepCount).toBe(2);
    expect(storage.getItem(condemned)).toBeNull();
    expect(storage.getItem(sessionFenceKeyOf(keys.drawerPrefix))).not.toBeNull();
    // Normal path: fence first, exactly ONE sweep (finding-5 hardening —
    // the double-sweep must never leak into the healthy path).
    storage.setItem(condemned, "{}");
    storage.removeItem(sessionFenceKeyOf(keys.drawerPrefix));
    let normalSweeps = 0;
    writeSessionFenceThenSweep(storage, keys.drawerPrefix, now, () => {
      normalSweeps += 1;
      sweepScopedChatHistory(storage, { mode: "all", now });
    });
    expect(normalSweeps).toBe(1);
    expect(storage.getItem(condemned)).toBeNull();
    // Non-quota denial: fail-closed, nothing swept or deleted.
    storage.setItem(condemned, "{}");
    storage.removeItem(sessionFenceKeyOf(keys.drawerPrefix));
    storage.failOn = (key) => key === sessionFenceKeyOf(keys.drawerPrefix);
    let sweptAgain = false;
    expect(() => writeSessionFenceThenSweep(storage, keys.drawerPrefix, now, () => { sweptAgain = true; })).toThrow();
    expect(sweptAgain).toBe(false);
    expect(storage.getItem(condemned)).not.toBeNull();
    storage.failOn = undefined;
  });

  it("a drawer saved into the quota-recovery window is removed by the second sweep (round 17 R17-2)", () => {
    // UT-CONSOLE-CHS-134: the reclaim sweep runs BEFORE the fence exists; a
    // peer save landing in that window persists a drawer the sweep never
    // enumerated. After the fence is established, cleanup sweeps AGAIN —
    // the window's write is DELETED, not left fenced-at-rest.
    const condemned = keys.snapshot;
    const windowDrawer = `${keys.drawerPrefix}window-write`;
    seedDrawerAt(keys);
    let sweepCount = 0;
    storage.quotaOn = (key) => key === sessionFenceKeyOf(keys.drawerPrefix);
    writeSessionFenceThenSweep(storage, keys.drawerPrefix, now, () => {
      sweepCount += 1;
      storage.quotaOn = undefined;
      sweepScopedChatHistory(storage, { mode: "all", now });
      if (sweepCount === 1) {
        // The interleaved peer save: a drawer the first sweep never saw,
        // written after its enumeration and before the fence landed.
        storage.setItem(windowDrawer, JSON.stringify({
          version: 1, conversationId: CONVERSATION_A, savedAt: now,
          messages: [], draft: "peer window save", phase: null, interruptedAtSave: false,
        }));
      }
    });
    expect(sweepCount).toBe(2); // reclaim + window cleanup
    expect(storage.getItem(condemned)).toBeNull();
    expect(storage.getItem(windowDrawer)).toBeNull(); // removed, not fenced-at-rest
    expect(storage.getItem(sessionFenceKeyOf(keys.drawerPrefix))).not.toBeNull();
    // The fence holds: a store bound to the window drawer refuses saves.
    const peerStore = createChatHistoryStore({ keys: { ...keys, snapshot: windowDrawer }, storage, now: clock, tabId: "tab-B" });
    expect(peerStore.save({ conversationId: CONVERSATION_A, messages: [message()], draft: "late", phase: undefined })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// CodeRabbit #360 round 5 (r4938944064): an UNREADABLE fence fails closed
// AND degrades (once) — persistence turning off must never be silent — while
// a REAL tombstone refuses silently (an intentional discard is not
// degradation). Malformed fence content stays lenient.
// ---------------------------------------------------------------------------
describe("unreadable-fence degradation (CodeRabbit round 5)", () => {
  const CONVERSATION = "33333333-3333-4333-8333-333333333333";
  const snapshot = (messages: unknown[], draft = "") => ({
    version: 1, conversationId: CONVERSATION, savedAt: now, messages, draft, phase: null, interruptedAtSave: false,
  });

  it("an unreadable fence degrades ONCE across load, record, and save — persistence off is never silent", () => {
    storage.setItem(keys.snapshot, JSON.stringify(snapshot([{ id: "m1", role: "user", text: "t", timestamp: 1 }])));
    const onDegrade = vi.fn();
    const store = createChatHistoryStore({ keys, storage, now: clock, onDegrade });
    storage.failRead = (key) => key === CHAT_HISTORY_TOMBSTONE_KEY;
    // Every operation is refused fail-closed. Order matters (round-5
    // implementation review): record runs BEFORE save — save's refusal
    // closes the store, and a closed store's record short-circuits at the
    // closed guard, never reaching its own fence branches.
    expect(store.load()).toBeNull();
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(false);
    expect(store.save({ conversationId: CONVERSATION, messages: [message()], draft: "", phase: undefined })).toBe(false);
    // ...but the degradation is reported exactly ONCE (the once-only flag).
    expect(onDegrade).toHaveBeenCalledTimes(1);
  });

  it("a REAL tombstone refuses silently — no degradation for an intentional discard", () => {
    const onDegrade = vi.fn();
    const store = createChatHistoryStore({ keys, storage, now: clock, onDegrade });
    writeChatHistoryTombstone(storage, keys.snapshot, now);
    // Record FIRST (open store): its fence branch fires, refuses silently.
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(false);
    expect(store.load()).toBeNull();
    expect(store.save({ conversationId: CONVERSATION, messages: [message()], draft: "", phase: undefined })).toBe(false);
    expect(onDegrade).not.toHaveBeenCalled();
  });

  it("a malformed fence list stays lenient — no refusal, no degradation", () => {
    const onDegrade = vi.fn();
    const store = createChatHistoryStore({ keys, storage, now: clock, onDegrade });
    storage.setItem(CHAT_HISTORY_TOMBSTONE_KEY, "{not json");
    expect(store.save({ conversationId: CONVERSATION, messages: [message()], draft: "", phase: undefined })).toBe(true);
    expect(onDegrade).not.toHaveBeenCalled();
    expect(store.load()).not.toBeNull();
  });

  it("the post-write save check removes the write AND degrades when the fence is unreadable", () => {
    const onDegrade = vi.fn();
    const store = createChatHistoryStore({ keys, storage, now: clock, onDegrade });
    // The pre-write fence read succeeds (healthy), the post-write read is
    // denied — the write must be undone and the degradation surfaced.
    let reads = 0;
    storage.failRead = (key) => key === CHAT_HISTORY_TOMBSTONE_KEY && (reads += 1) > 1;
    expect(store.save({ conversationId: CONVERSATION, messages: [message()], draft: "", phase: undefined })).toBe(false);
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(onDegrade).toHaveBeenCalledTimes(1);
    expect(store.isClosed()).toBe(true);
  });

  it("the PRE-write save fence branch is exercised on its own: refused, closed, degraded once", () => {
    // Round-2 confirmation finding: in the combined cell above, record runs
    // before save and its refusal closes the store — save's own pre-write
    // fence branch never runs there. This cell exercises it on a FRESH
    // store whose first and only operation is a save against an unreadable
    // fence.
    const onDegrade = vi.fn();
    const store = createChatHistoryStore({ keys, storage, now: clock, onDegrade });
    storage.failRead = (key) => key === CHAT_HISTORY_TOMBSTONE_KEY;
    expect(store.save({ conversationId: CONVERSATION, messages: [message()], draft: "", phase: undefined })).toBe(false);
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(store.isClosed()).toBe(true);
    expect(onDegrade).toHaveBeenCalledTimes(1);
  });

  // CodeRabbit #360 round 7 (r4939587212): the record's fence branches in
  // ISOLATION — in the combined cell above, load() consumes the once-only
  // degrade first, so the record's own notification was unprovable there.
  it("the record PRE-write fence check degrades on its own: refused, closed, drawer untouched", () => {
    const onDegrade = vi.fn();
    storage.setItem(keys.snapshot, JSON.stringify(snapshot([{ id: "m1", role: "user", text: "t", timestamp: 1 }])));
    const store = createChatHistoryStore({ keys, storage, now: clock, onDegrade });
    storage.failRead = (key) => key === CHAT_HISTORY_TOMBSTONE_KEY;
    // The record is the store's FIRST operation: the notification is
    // provably its own pre-write fence branch.
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(false);
    expect(store.isClosed()).toBe(true);
    expect(onDegrade).toHaveBeenCalledTimes(1);
    // Boundary probe: the refusal left the drawer's data untouched (a
    // pre-write refusal must not delete anything).
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
  });

  it("the record POST-write fence check undoes the amendment and degrades on its own", () => {
    const onDegrade = vi.fn();
    storage.setItem(keys.snapshot, JSON.stringify(snapshot([{ id: "m1", role: "user", text: "t", timestamp: 1 }])));
    const store = createChatHistoryStore({ keys, storage, now: clock, onDegrade });
    // The FIRST tombstone read (the pre-write check) succeeds; the SECOND
    // (the post-write check after setItem) is denied — the amendment must
    // be undone and the degradation surfaced.
    let tombstoneReads = 0;
    storage.failRead = (key) => key === CHAT_HISTORY_TOMBSTONE_KEY && (tombstoneReads += 1) > 1;
    expect(store.recordAbandonmentCancelled("rr-1")).toBe(false);
    expect(storage.getItem(keys.snapshot)).toBeNull();
    expect(store.isClosed()).toBe(true);
    expect(onDegrade).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// R18-5 (#370): the multi-target discard view the chat-surface host's
// duplicate-owner restore check consumes. Control objectives: OWASP ASVS
// V5.1 (a drawer is vouched for by exactly one owner — the restore must not
// mount a second writer), FedRAMP AU-2/AU-3 (the drawer is the local audit
// record of the investigation).
// ---------------------------------------------------------------------------
describe("listDiscardTargetKeys (R18-5 multi-target view)", () => {
  it("UT-CONSOLE-CHS-150: returns the current key alone when nothing is retained — superset of peekDiscardTargetKey", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    storage.setItem(keys.snapshot, JSON.stringify({ version: 1, conversationId: CONVERSATION_A, savedAt: now, messages: [{ id: "m1", role: "user", text: "t", timestamp: 1 }], draft: "", phase: null, interruptedAtSave: false }));
    expect(store.listDiscardTargetKeys()).toEqual([keys.snapshot]);
    expect(store.peekDiscardTargetKey()).toBe(keys.snapshot);
  });

  it("UT-CONSOLE-CHS-151: the peek returns the FIRST retained key while the list returns EVERY retained key PLUS the current one — the rotated-pane shape R18-5 exists for", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const predecessor = "kubernaut-console-history-v2:p:s:deadbeef";
    store.markRetainedSnapshot(predecessor);
    // Round 16 R16-13: retainCurrentSnapshot ADDS the current key to the set
    // without reading its raw (a denied read must not drop it).
    store.retainCurrentSnapshot();
    expect(store.peekDiscardTargetKey()).toBe(predecessor); // single-target: would MISS the current key
    expect(store.listDiscardTargetKeys()).toEqual([predecessor, keys.snapshot]);
  });

  it("UT-CONSOLE-CHS-152: read-only and closed-state-consistent — no retained-set mutation, same answer before and after close(), no duplicates", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    store.markRetainedSnapshot(keys.snapshot); // duplicate of current key — deduped, not doubled
    const before = store.listDiscardTargetKeys();
    expect(before).toEqual([keys.snapshot]);
    store.close();
    expect(store.listDiscardTargetKeys()).toEqual(before);
    // The retained set itself is untouched (a later explicit discard still
    // sees the same targets).
    expect(store.peekDiscardTargetKey()).toBe(keys.snapshot);
  });
});

// ---------------------------------------------------------------------------
// #389 strand 1: rr_id lookup (discoverDrawerByRrId) + the non-destructive
// drawer read (readChatHistoryDrawer). Control objectives: FedRAMP AU-2/AU-3
// (attribution integrity of the recorded transcript), SOC2 CC6.1, OWASP
// ASVS V4 (the lookup never presents another scope's data, never writes).
// ---------------------------------------------------------------------------
describe("discoverDrawerByRrId (#389 strand 1 — enumeration lookup by exact rrId)", () => {
  const seed = async (conversationId: string, rrIds: string[], savedAtOffset: number, extra: Partial<{ rcaRrId: string }> = {}) => {
    const derived = await deriveChatHistoryKeys(SCOPE, conversationId);
    storage.setItem(derived!.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION,
      conversationId,
      savedAt: now - savedAtOffset,
      messages: [
        { id: "m1", role: "user", text: "investigate", timestamp: 1 },
        ...rrIds.map((rrId, i) => ({ id: `m-${i}`, role: "agent", text: `summary ${rrId}`, timestamp: 2 + i, rrId })),
        ...(extra.rcaRrId ? [{ id: "m-rca", role: "agent", text: "rca", timestamp: 9, rca: { severity: "high", confidence: 0.9, causalChain: ["a"], target: "t", toolCallsCount: 1, llmTurns: 1, summary: "s", rrId: extra.rcaRrId } }] : []),
      ],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    return derived!;
  };

  it("UT-CONSOLE-CHS-160 [AU-2/AU-3]: ranks the NEWEST drawer referencing the exact rrId — message and rca matches both qualify", async () => {
    const older = await seed(CONVERSATION_A, ["rr-target"], 10_000);
    const newer = await seed(CONVERSATION_B, ["rr-other", "rr-target"], 5_000);
    const result = discoverDrawerByRrId(storage, keys, "rr-target", now);
    expect(result).toEqual({ outcome: "drawer", drawer: { key: newer.snapshot, conversationId: CONVERSATION_B, savedAt: now - 5_000 } });
    expect(result).not.toEqual({ outcome: "drawer", drawer: { key: older.snapshot, conversationId: CONVERSATION_A, savedAt: now - 10_000 } });
    // RCA-carried rrIds match too.
    const rcaDrawer = await seed("33333333-3333-4333-8333-333333333333", [], 1_000, { rcaRrId: "rr-rca" });
    expect(discoverDrawerByRrId(storage, keys, "rr-rca", now)).toEqual({ outcome: "drawer", drawer: { key: rcaDrawer.snapshot, conversationId: "33333333-3333-4333-8333-333333333333", savedAt: now - 1_000 } });
  });

  it("UT-CONSOLE-CHS-161: no referencing drawer ⇒ no-match — never a guess, never another case's transcript", async () => {
    await seed(CONVERSATION_A, ["rr-a"], 100);
    expect(discoverDrawerByRrId(storage, keys, "rr-b", now)).toEqual({ outcome: "no-match" });
    // Another session's drawers are invisible (session-scoped enumeration).
    const otherSession = await deriveChatHistoryKeys({ ...SCOPE, session: "sess-2" }, CONVERSATION_A);
    storage.setItem(otherSession!.snapshot, JSON.stringify({ version: 1, conversationId: CONVERSATION_A, savedAt: now, messages: [{ id: "m", role: "agent", text: "t", timestamp: 1, rrId: "rr-b" }], draft: "", phase: null, interruptedAtSave: false }));
    expect(discoverDrawerByRrId(storage, keys, "rr-b", now)).toEqual({ outcome: "no-match" });
  });

  it("UT-CONSOLE-CHS-162: session-fenced, per-drawer tombstoned, and provisional-fenced drawers never surface", async () => {
    await seed(CONVERSATION_A, ["rr-t"], 100);
    // Per-drawer tombstone: the candidate is skipped, and with no sibling the
    // lookup is an honest no-match.
    writeChatHistoryTombstone(storage, keys.snapshot, now);
    expect(isChatHistoryFenced(storage, keys.snapshot)).toBe(true);
    expect(discoverDrawerByRrId(storage, keys, "rr-t", now)).toEqual({ outcome: "no-match" });
    clearChatHistoryTombstone(storage, keys.snapshot);
    // Session sentinel: a fenced session enumerates NOTHING.
    writeSessionFenceStrict(storage, keys.drawerPrefix, now);
    expect(discoverDrawerByRrId(storage, keys, "rr-t", now)).toEqual({ outcome: "unavailable" });
  });

  it("UT-CONSOLE-CHS-163: malformed, oversized, TTL-expired, and skew-future snapshots are skipped, not fatal", async () => {
    await seed(CONVERSATION_A, ["rr-t"], 100);
    const bad = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    storage.setItem(bad!.snapshot, "{not-json");
    const oversized = await deriveChatHistoryKeys(SCOPE, "44444444-4444-4444-8444-444444444444");
    storage.setItem(oversized!.snapshot, "x".repeat(CHAT_HISTORY_MAX_BYTES + 1));
    const stale = await seed("55555555-5555-4555-8555-555555555555", ["rr-t"], CHAT_HISTORY_TTL_MS + 10);
    storage.setItem(stale.snapshot, JSON.stringify({ version: 1, conversationId: "55555555-5555-4555-8555-555555555555", savedAt: now + 999_999_999, messages: [{ id: "m", role: "agent", text: "t", timestamp: 1, rrId: "rr-t" }], draft: "", phase: null, interruptedAtSave: false }));
    // The valid older drawer still wins through the garbage.
    const result = discoverDrawerByRrId(storage, keys, "rr-t", now);
    expect(result.outcome).toBe("drawer");
  });

  it("UT-CONSOLE-CHS-164: a DENIED read or enumeration ⇒ unavailable — distinct from absence (CC6.1 fail-closed honesty)", async () => {
    await seed(CONVERSATION_A, ["rr-t"], 100);
    storage.failRead = () => true;
    expect(discoverDrawerByRrId(storage, keys, "rr-t", now)).toEqual({ outcome: "unavailable" });
    storage.failRead = undefined;
    // Enumeration denial (length/key throwing): MemoryStorage only models
    // read failures, so the getItem path above is the representative probe;
    // the no-match outcome with NO writes is asserted below.
    const before = JSON.stringify(Array.from({ length: storage.length }, (_, i) => storage.key(i)));
    discoverDrawerByRrId(storage, keys, "rr-none", now);
    const after = JSON.stringify(Array.from({ length: storage.length }, (_, i) => storage.key(i)));
    expect(after).toBe(before);
  });
});

describe("readChatHistoryDrawer (#389 strand 1 — non-destructive read; load()'s delete-on-reject is never exercised)", () => {
  const seedValid = (conversationId: string, savedAt = now) => {
    storage.setItem(keys.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId, savedAt,
      messages: [{ id: "m1", role: "user", text: "investigate", timestamp: 1 }, { id: "m2", role: "agent", text: "summary", timestamp: 2, rrId: "rr-1" }],
      draft: "", phase: null, interruptedAtSave: false,
    }));
  };

  it("UT-CONSOLE-CHS-170 [AU-2/AU-3]: restores a valid drawer — identical projection outcomes to load()", () => {
    seedValid(CONVERSATION_A);
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const viaLoad = store.load();
    const viaReader = readChatHistoryDrawer(storage, keys, now);
    if (viaReader.outcome !== "restored") throw new Error("expected restored");
    expect(viaReader.restored).toEqual(viaLoad);
    expect(viaReader.restored.restoredRrIds.has("rr-1")).toBe(true);
  });

  it("UT-CONSOLE-CHS-171 (the destructive-delta cell): every load()-delete reject path leaves the bytes INTACT under the reader", () => {
    // Unparsable.
    storage.setItem(keys.snapshot, "{oops");
    expect(readChatHistoryDrawer(storage, keys, now)).toEqual({ outcome: "no-match" });
    expect(storage.getItem(keys.snapshot)).toBe("{oops");
    // Oversized.
    storage.setItem(keys.snapshot, "x".repeat(CHAT_HISTORY_MAX_BYTES + 1));
    expect(readChatHistoryDrawer(storage, keys, now)).toEqual({ outcome: "no-match" });
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    // Shape-fail.
    storage.setItem(keys.snapshot, JSON.stringify({ version: 99 }));
    expect(readChatHistoryDrawer(storage, keys, now)).toEqual({ outcome: "no-match" });
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    // TTL-expired.
    seedValid(CONVERSATION_A, now - CHAT_HISTORY_TTL_MS - 1);
    expect(readChatHistoryDrawer(storage, keys, now)).toEqual({ outcome: "no-match" });
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    // Decision-critical content (D7): rejects WITHOUT deletion.
    storage.setItem(keys.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId: CONVERSATION_A, savedAt: now,
      messages: [{ id: "m", role: "agent", text: "t", timestamp: 1, approvalRequest: { id: "a" } } as never],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    expect(readChatHistoryDrawer(storage, keys, now)).toEqual({ outcome: "no-match" });
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    // load() still deletes the same content (the destructive twin).
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.load()).toBeNull();
    expect(storage.getItem(keys.snapshot)).toBeNull();
  });

  it("UT-CONSOLE-CHS-172: fences — a REAL tombstone is absence; an UNREADABLE or DENIED state is unavailability", () => {
    seedValid(CONVERSATION_A);
    writeChatHistoryTombstone(storage, keys.snapshot, now);
    expect(readChatHistoryDrawer(storage, keys, now)).toEqual({ outcome: "no-match" });
    clearChatHistoryTombstone(storage, keys.snapshot);
    // Session sentinel (post-impl review finding 4): a swept session never
    // presents — unavailable, never a guess.
    writeSessionFenceStrict(storage, keys.drawerPrefix, now);
    expect(readChatHistoryDrawer(storage, keys, now)).toEqual({ outcome: "unavailable" });
    storage.removeItem(sessionFenceKeyOf(keys.drawerPrefix));
    storage.failRead = () => true;
    expect(readChatHistoryDrawer(storage, keys, now)).toEqual({ outcome: "unavailable" });
    storage.failRead = undefined;
    // A live provisional fence defers (no-match, bytes kept).
    storage.setItem(`${CHAT_HISTORY_PROVISIONAL_PREFIX}${keys.snapshot}`, JSON.stringify({ at: now, nonce: "n" }));
    expect(readChatHistoryDrawer(storage, keys, now)).toEqual({ outcome: "no-match" });
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
  });
});


// ---------------------------------------------------------------------------
// CodeRabbit #391 round-2 findings on the #389 strand-1 store APIs (verified
// live at head): (1) a DENIED fence read — tombstone list or provisional
// key — collapsed to skip/no-match instead of the promised "unavailable"
// (CC6.1 fail-closed honesty); (2) discovery matched rrIds outside the
// RETAINED message window the reader projects (AU-2/AU-3 label honesty —
// a selected drawer must restore a transcript that still contains the
// match); (3) readChatHistoryDrawer never checked the SESSION sentinel —
// a fenced scope restored where load() and discovery refuse (the
// architecture review's outgoing-session revocation gap).
// ---------------------------------------------------------------------------
describe("CodeRabbit #391 round-2: denial-vs-fence honesty, retained-window match, session sentinel", () => {
  const seedReferencing = async (conversationId: string, rrId: string, savedAtOffset: number) => {
    const derived = await deriveChatHistoryKeys(SCOPE, conversationId);
    storage.setItem(derived!.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION,
      conversationId,
      savedAt: now - savedAtOffset,
      messages: [
        { id: "m1", role: "user", text: "investigate", timestamp: 1 },
        { id: "m2", role: "agent", text: `summary ${rrId}`, timestamp: 2, rrId },
      ],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    return derived!;
  };

  it("UT-CONSOLE-CHS-165 [CC6.1]: a DENIED tombstone or provisional-fence read is UNAVAILABILITY in discovery — never a silent no-match", async () => {
    await seedReferencing(CONVERSATION_A, "rr-t", 100);
    // Only the global tombstone key denied: every candidate's fence read
    // fails — the lookup must fail closed to unavailable, not skip every
    // drawer and report "no recorded history".
    storage.failRead = (key) => key === CHAT_HISTORY_TOMBSTONE_KEY;
    expect(discoverDrawerByRrId(storage, keys, "rr-t", now)).toEqual({ outcome: "unavailable" });
    storage.failRead = undefined;
    // Only the candidate's provisional-fence key denied: same honesty.
    await seedReferencing(CONVERSATION_B, "rr-t", 50);
    storage.failRead = (key) => key.startsWith(CHAT_HISTORY_PROVISIONAL_PREFIX);
    expect(discoverDrawerByRrId(storage, keys, "rr-t", now)).toEqual({ outcome: "unavailable" });
    storage.failRead = undefined;
    // Nothing was deleted by either denied pass.
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
  });

  it("UT-CONSOLE-CHS-166 [AU-2/AU-3]: discovery matches only inside the RETAINED message window — the reader's projection bounds the match", async () => {
    const total = CHAT_HISTORY_MAX_MESSAGES + 20;
    const fillers = (offset: number) => Array.from({ length: total - 1 }, (_, i) => ({
      id: `f-${offset}-${i}`, role: "user" as const, text: `filler ${i}`, timestamp: 10 + i,
    }));
    // The matching rrId ONLY in the dropped (oldest) window: the reader
    // would project a transcript that omits the match — discovery must not
    // select (and the view then mislabel) that drawer.
    storage.setItem(keys.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId: CONVERSATION_A, savedAt: now - 100,
      messages: [
        { id: "m-old", role: "agent" as const, text: "old summary", timestamp: 1, rrId: "rr-window" },
        ...fillers(1),
      ],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    expect(discoverDrawerByRrId(storage, keys, "rr-window", now)).toEqual({ outcome: "no-match" });
    // The same rrId inside the RETAINED (newest) window matches.
    storage.setItem(keys.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId: CONVERSATION_A, savedAt: now - 100,
      messages: [
        ...fillers(2),
        { id: "m-new", role: "agent" as const, text: "new summary", timestamp: 999, rrId: "rr-window" },
      ],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    expect(discoverDrawerByRrId(storage, keys, "rr-window", now).outcome).toBe("drawer");
  });

  it("UT-CONSOLE-CHS-173 [CC6.1]: a DENIED provisional-fence or tombstone read is UNAVAILABILITY in the reader — never a silent no-match", () => {
    storage.setItem(keys.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId: CONVERSATION_A, savedAt: now,
      messages: [
        { id: "m1", role: "user", text: "investigate", timestamp: 1 },
        { id: "m2", role: "agent", text: "summary", timestamp: 2, rrId: "rr-1" },
      ],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    storage.failRead = (key) => key === `${CHAT_HISTORY_PROVISIONAL_PREFIX}${keys.snapshot}`;
    expect(readChatHistoryDrawer(storage, keys, now)).toEqual({ outcome: "unavailable" });
    storage.failRead = (key) => key === CHAT_HISTORY_TOMBSTONE_KEY;
    expect(readChatHistoryDrawer(storage, keys, now)).toEqual({ outcome: "unavailable" });
    storage.failRead = undefined;
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
  });

  it("UT-CONSOLE-CHS-174 [AU-2/AU-3]: a SESSION-FENCED scope never restores through the reader — the same refusal as load() and discovery, bytes intact", () => {
    storage.setItem(keys.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId: CONVERSATION_A, savedAt: now,
      messages: [
        { id: "m1", role: "user", text: "investigate", timestamp: 1 },
        { id: "m2", role: "agent", text: "summary", timestamp: 2, rrId: "rr-1" },
      ],
      draft: "", phase: null, interruptedAtSave: false,
    }));
    writeSessionFenceStrict(storage, keys.drawerPrefix, now);
    expect(readChatHistoryDrawer(storage, keys, now)).toEqual({ outcome: "unavailable" });
    expect(storage.getItem(keys.snapshot)).not.toBeNull();
    // load() refuses the same scope (the parity anchor).
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.load()).toBeNull();
  });
});

describe("UT-CONSOLE-402-005..007: #402 bridge fields and the stitching-provenance stamp (D3/D4/D5/D6 — the allowlist extension)", () => {
  // Control objectives: AC-6 (fail-closed), SI-10 (input validation). The
  // named line-level defect (round-1 finding 2): the store's exhaustive
  // allowlist strips unknown message fields — without this extension
  // serverMessageId/serverTime never reach rest and D3's floor strategy
  // silently breaks.
  //
  // The raw storage.getItem/setItem writes in this block are DELIBERATE:
  // they simulate tampered snapshots (wrong-typed, empty, unpaired, wrongly
  // stamped) that a real save path could never produce — the only way to
  // probe the LOAD-side validation is to write bytes the saver would refuse.
  // The save-side probes at the end of 007 use the store's own save() for
  // the symmetric path (gate finding).

  /** The canonical valid RFC3339 serverTime (gate round: the literal was
   * repeated ~20 times across these cells — one constant, no drift). */
  const VALID_TIME = "2026-12-21T10:00:00Z";

  it("UT-CONSOLE-402-005: serverMessageId, serverTime and resyncMarker survive save → load (the round-trip cell)", async () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.save({
      conversationId: CONVERSATION_A,
      messages: [
        message({ serverMessageId: "mid-1", serverTime: VALID_TIME }),
        message({ resyncMarker: true, text: "Recorded content below this point." }),
      ],
      draft: "",
      phase: undefined,
    })).toBe(true);
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.messages[0]!.serverMessageId).toBe("mid-1");
    expect(restored!.messages[0]!.serverTime).toBe(VALID_TIME);
    expect(restored!.messages[1]!.resyncMarker).toBe(true);
  });

  it("UT-CONSOLE-402-006: the stamping invariant — provenance is stamped ONLY when the save carries ≥1 bridge id", async () => {
    const stamped = createChatHistoryStore({ keys, storage, now: clock });
    // The save SUCCEEDED before the raw parse (gate round: a silently
    // failed save left getItem null and JSON.parse(null) parsing "null").
    expect(stamped.save({
      conversationId: CONVERSATION_A,
      messages: [message({ serverMessageId: "mid-1", serverTime: VALID_TIME })],
      draft: "",
      phase: undefined,
    })).toBe(true);
    const persisted = readRawSnapshot<{ stitchingProvenance?: string }>(storage, keys!);
    expect(persisted.stitchingProvenance).toBe("bridge");

    // A bridge-era save of pre-bridge content is UNSTAMPED — it stays
    // pre-change mode (D5, round-2 N1: exact mode without a floor is the
    // duplicate-transcript path, unreachable by construction).
    const conversationB = await deriveChatHistoryKeys(SCOPE, CONVERSATION_B);
    const unstamped = createChatHistoryStore({ keys: conversationB!, storage, now: clock });
    // The save SUCCEEDED before the raw parse (gate round — same discipline
    // as the stamped probe above).
    expect(unstamped.save({
      conversationId: CONVERSATION_B,
      messages: [message({}), message({ resyncMarker: true })],
      draft: "",
      phase: undefined,
    })).toBe(true);
    const persistedB = readRawSnapshot<{ stitchingProvenance?: string }>(storage, conversationB!);
    expect(persistedB.stitchingProvenance).toBeUndefined();
  });

  /** Bulk agent messages for the trim cells (gate round: three
   * near-identical inline builders — one helper). */
  const bulkMessages = (prefix: string, length: number): ChatMessage[] =>
    Array.from({ length }, (_, i) => ({ id: `${prefix}-${i}`, role: "agent" as const, text: `${prefix} ${i}`, timestamp: i }));

  // Shared UT-007 fixtures (gate round: the bundle was split into a–d
  // cells; the write/base/msg helpers are hoisted here so every cell sees
  // the SAME shapes).
  const write007 = (value: unknown) => storage.setItem(keys.snapshot, JSON.stringify(value));
  const base007 = (messages: unknown[], extra: Record<string, unknown> = {}) => ({
    version: CHAT_HISTORY_VERSION,
    conversationId: CONVERSATION_A,
    savedAt: now,
    messages,
    draft: "",
    phase: null,
    interruptedAtSave: false,
    ...extra,
  });
  const msg007 = (extra: Record<string, unknown>) => ({
    id: "m-1", role: "agent", text: "hello", timestamp: 1234, ...extra,
  });

  it("UT-CONSOLE-402-007a: the load-side type matrix and the stamp enum (pre-#402 snapshots stay loadable)", async () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });

    // A pre-#402 snapshot (no provenance, no bridge fields) loads unchanged —
    // the RESTORED value is asserted, not just non-nullity (gate round).
    write007(base007([msg007({})]));
    const preSnapshot = store.load();
    expect(preSnapshot).not.toBeNull();
    expect(preSnapshot!.stitchingProvenance).toBeUndefined();
    expect(preSnapshot!.messages).toHaveLength(1);

    // Wrong-typed serverMessageId rejects the message and the snapshot.
    write007(base007([msg007({ serverMessageId: 42 })]));
    expect(store.load()).toBeNull();

    // Wrong-typed serverTime rejects.
    write007(base007([msg007({ serverTime: 42 })]));
    expect(store.load()).toBeNull();

    // The resync marker is true-only.
    write007(base007([msg007({ resyncMarker: false })]));
    expect(store.load()).toBeNull();

    // A wrong-valued provenance stamp rejects the whole snapshot (it decides
    // the stitching mode — not presentation-only).
    write007(base007([msg007({})], { stitchingProvenance: "pre-change" }));
    expect(store.load()).toBeNull();
    // The enum boundary: the only legal values are undefined and "bridge";
    // any other STRING is as invalid as the wrong-valued stamp above, and a
    // WRONG-TYPED value likewise (gate round: the string near-misses were
    // probed, the type near-miss was not).
    write007(base007([msg007({})], { stitchingProvenance: "BRIDGE" }));
    expect(store.load()).toBeNull();
    write007(base007([msg007({})], { stitchingProvenance: "" }));
    expect(store.load()).toBeNull();
    write007(base007([msg007({})], { stitchingProvenance: 42 }));
    expect(store.load()).toBeNull();

    // The one legal stamp value loads — with the pair and the stamp BOTH
    // visible on the restored value (gate round: non-nullity alone passes
    // for any loadable shape).
    write007(base007([msg007({ serverMessageId: "mid-1", serverTime: VALID_TIME })], { stitchingProvenance: "bridge" }));
    const legalRestored = store.load();
    expect(legalRestored).not.toBeNull();
    expect(legalRestored!.stitchingProvenance).toBe("bridge");
    expect(legalRestored!.messages).toHaveLength(1);
    expect(legalRestored!.messages[0]!.serverMessageId).toBe("mid-1");

    // SAVE-side positive probe (gate finding: the symmetry probes asserted
    // only negative properties): a GOOD pair persists and stamps.
    const positiveStore = createChatHistoryStore({ keys, storage, now: clock });
    // The save SUCCEEDED before the raw parse (gate round — the same
    // discipline as the stamped probe above).
    expect(positiveStore.save({
      conversationId: CONVERSATION_A,
      messages: [message({ serverMessageId: "mid-good", serverTime: VALID_TIME })],
      draft: "",
      phase: undefined,
    })).toBe(true);
    const positiveRaw = readRawSnapshot<RawSnapshotView>(storage, keys!);
    expect(positiveRaw.messages[0]!.serverMessageId).toBe("mid-good");
    expect(positiveRaw.messages[0]!.serverTime).toBe(VALID_TIME);
    expect(positiveRaw.stitchingProvenance).toBe("bridge");
    const restoredPositive = createChatHistoryStore({ keys, storage, now: clock }).load();
    expect(restoredPositive?.stitchingProvenance).toBe("bridge");
    expect(restoredPositive?.messages[0]!.serverMessageId).toBe("mid-good");
  });
  it("UT-CONSOLE-402-007b: the stamping invariant and the bidirectional cross-checks", async () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // The stamping-invariant boundary (gate round-3): an id WITHOUT a usable
    // serverTime is not a complete bridge pair — the stamped form REJECTS
    // (exact mode requires the floor), and the unstamped form with a lone id
    // also rejects (the pair cross-check is bidirectional).
    write007(base007([msg007({ serverMessageId: "mid-1" })], { stitchingProvenance: "bridge" }));
    expect(store.load()).toBeNull();
    write007(base007([msg007({ serverMessageId: "mid-1" })]));
    expect(store.load()).toBeNull();

    // The load-side stamping cross-check (store-review finding 4): a "bridge"
    // stamp with zero bridge ids is the tampered invariant violation — it
    // fails closed rather than running exact mode against no floor.
    write007(base007([msg007({})], { stitchingProvenance: "bridge" }));
    expect(store.load()).toBeNull();

    // Wrong-TYPED resyncMarker rejects (the id/time type probes at the top
    // of this cell already cover 42-as-id and 42-as-time; this completes
    // the type matrix — both the string and the number near-misses —
    // without duplicating them).
    write007(base007([msg007({ resyncMarker: "yes" })]));
    expect(store.load()).toBeNull();
    write007(base007([msg007({ resyncMarker: 42 })]));
    expect(store.load()).toBeNull();

    // Empty-string bridge fields are rejected (store-review finding 3): a
    // tampered empty key must not enter the dedupe set or stamp the snapshot.
    write007(base007([msg007({ serverMessageId: "" })]));
    expect(store.load()).toBeNull();
    write007(base007([msg007({ serverTime: "" })]));
    expect(store.load()).toBeNull();

    // RFC3339 near-miss probes (gate round): shapes Date.parse ACCEPTS but
    // the canonical pattern REJECTS — date-only, year-only, no timezone —
    // must never become floor candidates. The space-separator and
    // lowercase-z forms are ACCEPTED by the family pattern (probe the
    // accepted boundary positively).
    write007(base007([msg007({ serverMessageId: "mid-1", serverTime: "2026-12-21" })], { stitchingProvenance: "bridge" }));
    expect(store.load()).toBeNull();
    write007(base007([msg007({ serverMessageId: "mid-1", serverTime: "2026" })], { stitchingProvenance: "bridge" }));
    expect(store.load()).toBeNull();
    write007(base007([msg007({ serverMessageId: "mid-1", serverTime: "2026-12-21T10:00:00" })], { stitchingProvenance: "bridge" }));
    expect(store.load()).toBeNull();
    // The FAMILY CONTRACT's permissive forms, pinned as REQUIRED behavior
    // (OCR round: not implementation detail — the family pattern
    // (clusters-read.ts:46 and siblings) deliberately accepts these, so
    // the upstream may emit them; rejecting would drop recorded content):
    // the space separator and the lowercase z both form valid pairs.
    write007(base007([msg007({ serverMessageId: "mid-acc", serverTime: "2026-12-21 10:00:00Z" })], { stitchingProvenance: "bridge" }));
    const accSpace = store.load();
    expect(accSpace).not.toBeNull();
    expect(accSpace!.stitchingProvenance).toBe("bridge");
    // The PAIR survives restoration too (gate round: the stamp alone
    // passes for any loadable shape).
    expect(accSpace!.messages[0]!.serverMessageId).toBe("mid-acc");
    expect(accSpace!.messages[0]!.serverTime).toBe("2026-12-21 10:00:00Z");
    write007(base007([msg007({ serverMessageId: "mid-acc2", serverTime: "2026-12-21T10:00:00z" })], { stitchingProvenance: "bridge" }));
    const accLowerZ = store.load();
    expect(accLowerZ).not.toBeNull();
    expect(accLowerZ!.stitchingProvenance).toBe("bridge");
    expect(accLowerZ!.messages[0]!.serverMessageId).toBe("mid-acc2");
    expect(accLowerZ!.messages[0]!.serverTime).toBe("2026-12-21T10:00:00z");

    // The unstamped-with-COMPLETE-pair rejection (gate round: the reverse
    // cross-check direction had no probe — a pair present without the
    // stamp is as tampered as a stamp without a pair).
    write007(base007([msg007({ serverMessageId: "mid-unstamped", serverTime: VALID_TIME })]));
    expect(store.load()).toBeNull();

    // Pair-atomicity boundary probes (gate finding — BOTH halves): a LONE
    // TIME is as tampered as a lone id — the LOAD-side message validator
    // rejects a keyed half without its pair, and the SAVE-side
    // all-or-nothing write (probed below at the save-symmetry section)
    // never persists either half alone, in stamped OR unstamped snapshots.
    write007(base007([msg007({ serverTime: VALID_TIME })], { stitchingProvenance: "bridge" }));
    expect(store.load()).toBeNull();
    write007(base007([msg007({ serverTime: VALID_TIME })]));
    expect(store.load()).toBeNull();
    write007(base007([msg007({ serverMessageId: "mid-1", serverTime: "banana" })], { stitchingProvenance: "bridge" }));
    expect(store.load()).toBeNull();
    // The EVERY-clause boundary (gate round): a MIXED keyed set — one
    // COMPLETE pair beside one keyed-but-incomplete entry — fails the
    // load-side `keyed.every(isCompleteBridgePair)` cross-check even though
    // a complete pair exists (the some() stamp and the every() check are
    // DIFFERENT predicates; the mixed set is where they diverge).
    write007(base007([
      msg007({ serverMessageId: "mid-ok", serverTime: VALID_TIME }),
      msg007({ serverMessageId: "mid-bad" }),
    ], { stitchingProvenance: "bridge" }));
    expect(store.load()).toBeNull();
    // The WHITESPACE-ONLY id (gate round): rejected by the message
    // validator's TRIM gate (an unkeyable blank), not the cross-check's
    // keyed-every clause — the comment previously misattributed it.
    write007(base007([msg007({ serverMessageId: "   ", serverTime: VALID_TIME })], { stitchingProvenance: "bridge" }));
    expect(store.load()).toBeNull();
    // Both halves of the unstamped branch are covered by the probes in
    // this cell: the lone-TIME rejection immediately above and the earlier
    // lone-ID rejection — the cross-check rejects ANY keyed message in an
    // unstamped snapshot, so an explicit id-without-time variant would
    // duplicate the lone-ID case.

    // SAVE-side symmetry probe (gate finding): an in-memory message carrying
    // an empty or unparseable bridge value never persists EITHER half of the
    // pair — the save-side all-or-neither predicate drops both fields, so
    // the stored snapshot stays loadable and unstamped (gate round: assert
    // BOTH halves — the lone time must not persist beside the dropped id).
    const saveStore = createChatHistoryStore({ keys, storage, now: clock });
    expect(saveStore.save({
      conversationId: CONVERSATION_A,
      messages: [message({ serverMessageId: "", serverTime: VALID_TIME })],
      draft: "",
      phase: undefined,
    })).toBe(true);
    const savedRaw = readRawSnapshot<RawSnapshotView>(storage, keys!);
    expect(savedRaw.messages[0]!.serverMessageId).toBeUndefined();
    expect(savedRaw.messages[0]!.serverTime).toBeUndefined();
    expect(savedRaw.stitchingProvenance).toBeUndefined();
    expect(saveStore.save({
      conversationId: CONVERSATION_A,
      messages: [message({ serverMessageId: "mid-1", serverTime: "banana" })],
      draft: "",
      phase: undefined,
    })).toBe(true);
    const savedRaw2 = readRawSnapshot<RawSnapshotView>(storage, keys!);
    expect(savedRaw2.messages[0]!.serverMessageId).toBeUndefined();
    expect(savedRaw2.messages[0]!.serverTime).toBeUndefined();
    expect(savedRaw2.stitchingProvenance).toBeUndefined();
    // The LONE-ID half (gate round: the comment claims "never persists
    // EITHER half alone" but only the lone-TIME direction was probed
    // save-side): an id without a time drops BOTH fields.
    expect(saveStore.save({
      conversationId: CONVERSATION_A,
      messages: [message({ serverMessageId: "mid-lone" })],
      draft: "",
      phase: undefined,
    })).toBe(true);
    const savedRaw3 = readRawSnapshot<RawSnapshotView>(storage, keys!);
    expect(savedRaw3.messages[0]!.serverMessageId).toBeUndefined();
    expect(savedRaw3.messages[0]!.serverTime).toBeUndefined();
    expect(savedRaw3.stitchingProvenance).toBeUndefined();
    // WHITESPACE-ONLY id (gate round): the trim-gated predicate rejects it
    // like the empty string — neither half persists.
    expect(saveStore.save({
      conversationId: CONVERSATION_A,
      messages: [message({ serverMessageId: "   ", serverTime: VALID_TIME })],
      draft: "",
      phase: undefined,
    })).toBe(true);
    const savedRaw4 = readRawSnapshot<RawSnapshotView>(storage, keys!);
    expect(savedRaw4.messages[0]!.serverMessageId).toBeUndefined();
    expect(savedRaw4.messages[0]!.serverTime).toBeUndefined();
    expect(savedRaw4.stitchingProvenance).toBeUndefined();
    // The snapshot the strict save wrote still loads.
    expect(createChatHistoryStore({ keys, storage, now: clock }).load()).not.toBeNull();
  });
  it("UT-CONSOLE-402-007c: the restore-trim re-derivation and the trim boundaries", async () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // The RESTORE-TRIM re-derivation with the FLOOR ANCHOR (design
    // amendment): a stamped snapshot whose ONLY keyed pair sits in the
    // OLDEST region is that pair's anchor — the trim exempts it, evicts
    // keyless entries instead, and the re-derived stamp HOLDS (the pair
    // and its floor survive the restore).
    const bulkTrimMessages: ChatMessage[] = bulkMessages("bulk", CHAT_HISTORY_MAX_MESSAGES + 5);
    bulkTrimMessages[0] = { ...bulkTrimMessages[0]!, serverMessageId: "mid-trimmed", serverTime: VALID_TIME };
    write007(base007(bulkTrimMessages, { stitchingProvenance: "bridge" }));
    const trimmedRestored = store.load();
    expect(trimmedRestored).not.toBeNull();
    // The restored floor and the stamp describe the same retained bytes.
    expect(trimmedRestored!.stitchingProvenance).toBe("bridge");
    expect(trimmedRestored!.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    expect(trimmedRestored!.messages.some((m) => m.serverMessageId === "mid-trimmed")).toBe(true);

    // All-keyed: the trim evicts the OLDEST KEYED entries; the newest
    // pairs survive with the stamp.
    const edgeMessages: ChatMessage[] = bulkMessages("edge", CHAT_HISTORY_MAX_MESSAGES + 5).map((m, i) => ({ ...m, serverMessageId: `mid-edge-${i}`, serverTime: VALID_TIME }));
    write007(base007(edgeMessages, { stitchingProvenance: "bridge" }));
    const edgeRestored = store.load();
    expect(edgeRestored).not.toBeNull();
    expect(edgeRestored!.stitchingProvenance).toBe("bridge");
    expect(edgeRestored!.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    expect(edgeRestored!.messages.some((m) => m.serverMessageId === "mid-edge-4")).toBe(false);
    expect(edgeRestored!.messages.some((m) => m.serverMessageId === `mid-edge-${CHAT_HISTORY_MAX_MESSAGES + 4}`)).toBe(true);

    // A LONE pair anywhere in an over-cap snapshot is the FLOOR ANCHOR —
    // it survives the trim and the stamp holds (design amendment).
    const evictedEdgeMessages: ChatMessage[] = bulkMessages("evict-edge", CHAT_HISTORY_MAX_MESSAGES + 5);
    evictedEdgeMessages[4] = { ...evictedEdgeMessages[4]!, serverMessageId: "mid-evict-edge", serverTime: VALID_TIME };
    write007(base007(evictedEdgeMessages, { stitchingProvenance: "bridge" }));
    const evictedEdgeRestored = store.load();
    expect(evictedEdgeRestored).not.toBeNull();
    expect(evictedEdgeRestored!.stitchingProvenance).toBe("bridge");
    expect(evictedEdgeRestored!.messages.some((m) => m.serverMessageId === "mid-evict-edge")).toBe(true);

    const retainedMessages: ChatMessage[] = bulkMessages("keep", CHAT_HISTORY_MAX_MESSAGES + 5);
    retainedMessages[retainedMessages.length - 1] = { ...retainedMessages[retainedMessages.length - 1]!, serverMessageId: "mid-kept", serverTime: VALID_TIME };
    write007(base007(retainedMessages, { stitchingProvenance: "bridge" }));
    const retainedRestored = store.load();
    expect(retainedRestored).not.toBeNull();
    expect(retainedRestored!.stitchingProvenance).toBe("bridge");
    expect(retainedRestored!.messages.some((m) => m.serverMessageId === "mid-kept")).toBe(true);
  });
  it("UT-CONSOLE-402-007d: the count-cap and byte-cap eviction stamping", async () => {
    // The COUNT-CAP EVICTION boundary with the FLOOR ANCHOR (design
    // amendment): a save whose only keyed pair would have been evicted by
    // the message cap KEEPS it — the pair is the anchor, keyless fill goes
    // instead, and the save lands STAMPED. The BYTE-cap path
    // (draft-shrink, then message-trim, then text-truncate) re-serializes
    // through the SAME stamping predicate — probed directly below.
    const evictStore = createChatHistoryStore({ keys, storage, now: clock });
    expect(evictStore.save({
      conversationId: CONVERSATION_A,
      messages: [
        message({ serverMessageId: "mid-evicted", serverTime: VALID_TIME }),
        ...Array.from({ length: CHAT_HISTORY_MAX_MESSAGES + 5 }, (_, i) => message({ id: `fill-${i}`, text: `fill ${i}`, timestamp: i + 1 })),
      ],
      draft: "",
      phase: undefined,
    })).toBe(true);
    const evictRaw = readRawSnapshot<RawSnapshotView>(storage, keys!);
    expect(evictRaw.stitchingProvenance).toBe("bridge");
    // The OBSERVABLE trim: the message count is capped at MAX while the
    // anchor pair SURVIVES the cap.
    expect(evictRaw.messages).toHaveLength(CHAT_HISTORY_MAX_MESSAGES);
    expect(evictRaw.messages.some((m) => m.serverMessageId === "mid-evicted")).toBe(true);
    // The RESTORED VIEW agrees.
    const evictRestored = evictStore.load();
    expect(evictRestored).not.toBeNull();
    expect(evictRestored!.stitchingProvenance).toBe("bridge");

    // The BYTE-CAP STAMPING probe (gate round): an oversized DRAFT forces
    // the byte-cap shrink loop (draft-first eviction preference) while the
    // complete pair SURVIVES — the stamping predicate still runs and the
    // snapshot lands STAMPED through the byte path.
    const byteStore = createChatHistoryStore({ keys, storage, now: clock });
    expect(byteStore.save({
      conversationId: CONVERSATION_A,
      messages: [message({ serverMessageId: "mid-byte", serverTime: VALID_TIME })],
      draft: "x".repeat(CHAT_HISTORY_MAX_BYTES * 2),
      phase: undefined,
    })).toBe(true);
    const byteRaw = readRawSnapshot<RawSnapshotView>(storage, keys!);
    // The shrink loop converged UNDER the cap (seeded at 2× the cap, so
    // the halving loop cannot cross in a single step — gate round); the
    // stamp held through the byte path. The loop's exit condition (the
    // serialized total under the cap) is the observable; the iteration
    // count is not directly asserted. The PAIR SURVIVED the byte path
    // (gate round: the stamp alone doesn't prove it).
    expect((byteRaw.draft ?? "").length).toBeLessThan(CHAT_HISTORY_MAX_BYTES);
    expect((byteRaw.draft ?? "").length).toBeGreaterThan(0);
    expect(byteRaw.stitchingProvenance).toBe("bridge");
    expect((byteRaw.messages ?? []).some((m) => m.serverMessageId === "mid-byte" && m.serverTime === VALID_TIME)).toBe(true);
    const byteRestored = byteStore.load();
    expect(byteRestored).not.toBeNull();
    expect(byteRestored!.stitchingProvenance).toBe("bridge");
    expect(byteRestored!.messages.some((m) => m.serverMessageId === "mid-byte")).toBe(true);

    // The bulk is KEYED so the distinct pair at the NEWEST end survives
    // the replayability trim.
    const trimStore = createChatHistoryStore({ keys, storage, now: clock });
    const bulkyMessages = Array.from({ length: 60 }, (_, i) => message({ id: `bulk-${i}`, text: "y".repeat(8192), timestamp: i, serverMessageId: `mid-bulk-${i}`, serverTime: VALID_TIME }));
    bulkyMessages.push(message({ id: "pair-newest", serverMessageId: "mid-trim-byte", serverTime: VALID_TIME, timestamp: 10_000 }));
    expect(trimStore.save({
      conversationId: CONVERSATION_A,
      messages: bulkyMessages,
      draft: "",
      phase: undefined,
    })).toBe(true);
    const trimRaw = readRawSnapshot<RawSnapshotView>(storage, keys!);
    expect((trimRaw.messages ?? []).length).toBeLessThan(bulkyMessages.length);
    expect(trimRaw.stitchingProvenance).toBe("bridge");
    expect((trimRaw.messages ?? []).some((m) => m.serverMessageId === "mid-trim-byte")).toBe(true);

    // The byte-path message-trim with the FLOOR ANCHOR (design amendment):
    // the LONE pair at the OLDEST end is the anchor — the byte loop evicts
    // keyless bulk instead, and the re-serialized snapshot lands STAMPED
    // (the stamp derives from the final, trimmed array).
    const evictTrimStore = createChatHistoryStore({ keys, storage, now: clock });
    const evictBulk = Array.from({ length: 60 }, (_, i) => message({ id: `eb-${i}`, text: "w".repeat(8192), timestamp: i }));
    evictBulk.unshift(message({ id: "pair-oldest", serverMessageId: "mid-evict-trim", serverTime: VALID_TIME, timestamp: -1 }));
    expect(evictTrimStore.save({
      conversationId: CONVERSATION_A,
      messages: evictBulk,
      draft: "",
      phase: undefined,
    })).toBe(true);
    const evictTrimRaw = readRawSnapshot<RawSnapshotView>(storage, keys!);
    expect(evictTrimRaw.stitchingProvenance).toBe("bridge");
    expect((evictTrimRaw.messages ?? []).some((m) => m.serverMessageId === "mid-evict-trim")).toBe(true);

    // The EXACT-CAP pass-through (gate round: the slice boundary — a save of
    // EXACTLY MAX messages trims nothing; the pair inside stays and the
    // stamp holds).
    const exactStore = createChatHistoryStore({ keys, storage, now: clock });
    const exactMessages: ChatMessage[] = bulkMessages("exact", CHAT_HISTORY_MAX_MESSAGES);
    exactMessages[0] = { ...exactMessages[0]!, serverMessageId: "mid-exact", serverTime: VALID_TIME };
    expect(exactStore.save({
      conversationId: CONVERSATION_A,
      messages: exactMessages,
      draft: "",
      phase: undefined,
    })).toBe(true);
    const exactRaw = readRawSnapshot<RawSnapshotView>(storage, keys!);
    expect((exactRaw.messages ?? []).length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    expect(exactRaw.stitchingProvenance).toBe("bridge");

    // The byte-path TEXT-TRUNCATION stage (gate round: the draft-shrink and
    // message-trim stages were probed, this one only named): a SINGLE
    // message whose text alone exceeds the cap cannot trim further — the
    // halving loop truncates the TEXT with the explicit marker.
    const truncateStore = createChatHistoryStore({ keys, storage, now: clock });
    expect(truncateStore.save({
      conversationId: CONVERSATION_A,
      messages: [message({ id: "huge", text: "z".repeat(CHAT_HISTORY_MAX_BYTES * 2), timestamp: 1 })],
      draft: "",
      phase: undefined,
    })).toBe(true);
    const truncateRaw = readRawSnapshot<{ messages?: Array<{ text?: string }>; stitchingProvenance?: string }>(storage, keys!);
    expect(truncateRaw.messages).toHaveLength(1);
    const truncatedText = truncateRaw.messages![0]!.text ?? "";
    expect(truncatedText).toContain("[message truncated to fit browser storage limits]");
    expect(truncatedText.length).toBeLessThan(CHAT_HISTORY_MAX_BYTES);
    expect(truncatedText.length).toBeGreaterThan(0);
    // The stamp is pinned too (gate round: this is the one byte-path stage
    // whose #402 outcome went unasserted): the single truncated message
    // carries NO pair, so the snapshot lands UNSTAMPED — the honest
    // outcome, not an omission.
    expect(truncateRaw.stitchingProvenance).toBeUndefined();
  });

  it("UT-CONSOLE-425-002: save-side count-cap eviction prefers SERVER-KEYED messages — browser-only originals survive count pressure", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const originals = Array.from({ length: 40 }, (_, i) => message({ id: `c-orig-${i}`, text: `orig ${i}`, timestamp: i }));
    const keyed = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES - 30 }, (_, i) => message({ id: `c-keyed-${i}`, text: `keyed ${i}`, timestamp: 100 + i, serverMessageId: `mid-c-${i}`, serverTime: VALID_TIME }));
    expect(store.save({ conversationId: CONVERSATION_A, messages: [...originals, ...keyed], draft: "", phase: undefined })).toBe(true);
    const raw = readRawSnapshot<RawSnapshotView>(storage, keys!);
    const saved = raw.messages ?? [];
    expect(saved.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    for (const original of originals) {
      expect(saved.some((m) => m.id === original.id)).toBe(true);
    }
    expect(saved.some((m) => m.id === "c-keyed-0")).toBe(false);
    expect(saved.some((m) => m.id === `c-keyed-${keyed.length - 1}`)).toBe(true);
  });

  it("UT-CONSOLE-425-003: restore-side count-cap eviction prefers SERVER-KEYED messages too — reader and drawer discovery share the trim window", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // The oldest keyless original carries an rrId: the discovery's shared
    // trim must RETAIN it (pre-fix newest-N dropped the oldest originals,
    // so the drawer lookup found no match).
    const originals = Array.from({ length: 40 }, (_, i) => msg007({ id: `r-orig-${i}`, text: `r orig ${i}`, timestamp: i, ...(i === 0 ? { rrId: "rr-shared-window" } : {}) }));
    const keyed = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES - 25 }, (_, i) => msg007({ id: `r-keyed-${i}`, text: `r keyed ${i}`, timestamp: 100 + i, serverMessageId: `mid-r-${i}`, serverTime: VALID_TIME }));
    write007(base007([...originals, ...keyed], { stitchingProvenance: "bridge" }));
    const restored = store.load();
    expect(restored).not.toBeNull();
    const restoredIds = new Set(restored!.messages.map((m) => m.id));
    for (const original of originals) {
      expect(restoredIds.has(original.id)).toBe(true);
    }
    expect(restoredIds.has("r-keyed-0")).toBe(false);
    expect(restoredIds.has(`r-keyed-${keyed.length - 1}`)).toBe(true);
    expect(restored!.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    expect(restored!.stitchingProvenance).toBe("bridge");
    // The drawer discovery sees the SAME retained window: the rrId on the
    // oldest surviving original matches.
    expect(discoverDrawerByRrId(storage, keys, "rr-shared-window", now)).toEqual({ outcome: "drawer", drawer: { key: keys.snapshot, conversationId: CONVERSATION_A, savedAt: now } });
  });

  it("UT-CONSOLE-425-004: the byte loop's oversized-paste boundary — a keyless entry ALONE over the cap truncates in place; at or under the cap the preference keeps it intact", () => {
    // Range (b): the paste's text alone exceeds the byte cap — eviction
    // can never preserve it, so it is truncated in place FIRST and no
    // keyed pair is sacrificed for it.
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const keyed = Array.from({ length: 20 }, (_, i) => message({ id: `p-keyed-${i}`, text: "k".repeat(4 * 1024), timestamp: i, serverMessageId: `mid-p-${i}`, serverTime: VALID_TIME }));
    const paste = message({ id: "p-paste", text: "z".repeat(300 * 1024), timestamp: 100 });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [...keyed, paste], draft: "", phase: undefined })).toBe(true);
    const raw = readRawSnapshot<RawSnapshotView>(storage, keys!);
    const saved = raw.messages ?? [];
    expect(new TextEncoder().encode(String(storage.getItem(keys.snapshot))).length).toBeLessThanOrEqual(CHAT_HISTORY_MAX_BYTES);
    expect(raw.stitchingProvenance).toBe("bridge");
    expect(saved.filter((m) => m.serverMessageId !== undefined).length).toBe(keyed.length);
    const savedPaste = saved.find((m) => m.id === "p-paste") as { text?: string } | undefined;
    expect(savedPaste).toBeDefined();
    expect((savedPaste?.text ?? "").length).toBeLessThan(paste.text.length);
    expect(savedPaste?.text).toContain("[message truncated to fit browser storage limits]");

    // Range (a): the paste FITS beside the rest after keyed eviction —
    // the preference applies (keyed sacrificed first, re-readable), and
    // the paste survives INTACT.
    const storeA = createChatHistoryStore({ keys, storage, now: clock });
    const keyedA = Array.from({ length: 40 }, (_, i) => message({ id: `a-keyed-${i}`, text: "k".repeat(5 * 1024), timestamp: i, serverMessageId: `mid-a-${i}`, serverTime: VALID_TIME }));
    const pasteA = message({ id: "a-paste", text: "z".repeat(100 * 1024), timestamp: 1000 });
    expect(storeA.save({ conversationId: CONVERSATION_A, messages: [...keyedA, pasteA], draft: "", phase: undefined })).toBe(true);
    const rawA = readRawSnapshot<RawSnapshotView>(storage, keys!);
    const savedA = rawA.messages ?? [];
    expect(new TextEncoder().encode(String(storage.getItem(keys.snapshot))).length).toBeLessThanOrEqual(CHAT_HISTORY_MAX_BYTES);
    const savedPasteA = savedA.find((m) => m.id === "a-paste") as { text?: string } | undefined;
    expect(savedPasteA).toBeDefined();
    expect(savedPasteA?.text).toBe(pasteA.text);
    expect(rawA.stitchingProvenance).toBe("bridge");
    expect(savedA.filter((m) => m.serverMessageId !== undefined).length).toBeLessThan(keyedA.length);
  });

  it("UT-CONSOLE-425-011: the floor anchor — neither trim evicts the max-serverTime keyed entry, so a partial trim never orphans keyed events above the surviving floor (design amendment)", () => {
    // Save-side: excess EQUALS the keyed count. Pre-amendment the count
    // trim evicted EVERY keyed pair (oldest-first), destroying the
    // serverTime read floor; the amendment pins the max-serverTime entry
    // (the anchor) — the OLDER keyed pair and a keyless entry go instead,
    // and the save lands STAMPED with the anchor intact.
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const keyless = bulkMessages("anchor", CHAT_HISTORY_MAX_MESSAGES);
    const olderKeyed = message({ id: "anchor-old-keyed", text: "older keyed", timestamp: 200, serverMessageId: "mid-anchor-old", serverTime: "2026-12-21T09:00:00Z" });
    const anchor = message({ id: "anchor-new-keyed", text: "anchor keyed", timestamp: 201, serverMessageId: "mid-anchor-new", serverTime: VALID_TIME });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [...keyless, olderKeyed, anchor], draft: "", phase: undefined })).toBe(true);
    const raw = readRawSnapshot<RawSnapshotView>(storage, keys!);
    const saved = raw.messages ?? [];
    expect(saved).toHaveLength(CHAT_HISTORY_MAX_MESSAGES);
    expect(raw.stitchingProvenance).toBe("bridge");
    expect(saved.some((m) => m.id === "anchor-new-keyed" && m.serverTime === VALID_TIME)).toBe(true);
    expect(saved.some((m) => m.id === "anchor-old-keyed")).toBe(false);
    expect(saved.some((m) => m.id === "anchor-0")).toBe(false);
    // The RESTORED view agrees and exact mode stays armed.
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.stitchingProvenance).toBe("bridge");
    expect(restored!.messages.some((m) => m.serverMessageId === "mid-anchor-new")).toBe(true);

    // Restore-side: the SAME shape through the reader's shared trim — the
    // anchor survives the load trim and the re-derived stamp holds.
    const restoreStore = createChatHistoryStore({ keys, storage, now: clock });
    const rKeyless = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES }, (_, i) => msg007({ id: `ra-${i}`, text: `ra ${i}`, timestamp: i }));
    write007(base007([
      ...rKeyless,
      msg007({ id: "ra-old", serverMessageId: "mid-ra-old", serverTime: "2026-12-21T09:00:00Z", timestamp: 200 }),
      msg007({ id: "ra-anchor", serverMessageId: "mid-ra-anchor", serverTime: VALID_TIME, timestamp: 201 }),
    ], { stitchingProvenance: "bridge" }));
    const rRestored = restoreStore.load();
    expect(rRestored).not.toBeNull();
    expect(rRestored!.messages).toHaveLength(CHAT_HISTORY_MAX_MESSAGES);
    expect(rRestored!.stitchingProvenance).toBe("bridge");
    expect(rRestored!.messages.some((m) => m.serverMessageId === "mid-ra-anchor")).toBe(true);
    expect(rRestored!.messages.some((m) => m.serverMessageId === "mid-ra-old")).toBe(false);
  });

  it("UT-CONSOLE-488-001: the floor anchor is chronological — a fractional-seconds max survives the count-cap trim that raw string order evicts", () => {
    // Control objectives: FedRAMP AU-2/AU-3 (record reconstructability —
    // evicting the true max keyed pair orphans keyed events above the
    // surviving floor, a partial loss the degrade ladder does not cover).
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const keyless = bulkMessages("anchor-frac", CHAT_HISTORY_MAX_MESSAGES);
    // Raw string order puts the PLAIN timestamp after the fraction
    // ('.' < 'Z'), so the pre-fix anchor is the plain pair and the
    // fraction pair — chronologically LATER — loses its exemption.
    const olderKeyed = message({ id: "frac-old-keyed", text: "older keyed", timestamp: 200, serverMessageId: "mid-frac-old", serverTime: "2026-12-21T09:00:00Z" });
    const anchor = message({ id: "frac-new-keyed", text: "anchor keyed", timestamp: 201, serverMessageId: "mid-frac-new", serverTime: "2026-12-21T09:00:00.5Z" });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [...keyless, olderKeyed, anchor], draft: "", phase: undefined })).toBe(true);
    const raw = readRawSnapshot<RawSnapshotView>(storage, keys);
    const saved = raw.messages ?? [];
    expect(saved).toHaveLength(CHAT_HISTORY_MAX_MESSAGES);
    expect(raw.stitchingProvenance).toBe("bridge");
    expect(saved.some((m) => m.id === "frac-new-keyed" && m.serverTime === "2026-12-21T09:00:00.5Z")).toBe(true);
    expect(saved.some((m) => m.id === "frac-old-keyed")).toBe(false);
    expect(saved.some((m) => m.id === "anchor-frac-0")).toBe(false);
  });

  it("UT-CONSOLE-488-002: the load-side shared trim agrees — a numeric-offset entry's raw-string advantage no longer decides the anchor", () => {
    // Control objectives: FedRAMP AU-2/AU-3 (the restore trim and the
    // save trim share the anchor rule, so the retained windows cannot
    // diverge).
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const rKeyless = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES }, (_, i) => msg007({ id: `off-ra-${i}`, text: `ra ${i}`, timestamp: i }));
    write007(base007([
      ...rKeyless,
      // 10:00+01:00 == 09:00Z: chronologically EARLIER than 09:30Z but
      // raw-string GREATER ('1' > '0' at the hour digit).
      msg007({ id: "off-decoy", serverMessageId: "mid-off-decoy", serverTime: "2026-12-21T10:00:00+01:00", timestamp: 200 }),
      msg007({ id: "off-anchor", serverMessageId: "mid-off-anchor", serverTime: "2026-12-21T09:30:00Z", timestamp: 201 }),
    ], { stitchingProvenance: "bridge" }));
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.messages).toHaveLength(CHAT_HISTORY_MAX_MESSAGES);
    expect(restored!.stitchingProvenance).toBe("bridge");
    expect(restored!.messages.some((m) => m.serverMessageId === "mid-off-anchor")).toBe(true);
    expect(restored!.messages.some((m) => m.serverMessageId === "mid-off-decoy")).toBe(false);
  });

  it("UT-CONSOLE-488-003: sub-millisecond fractions order the anchor — a collapsed-millisecond tie cannot evict the later pair", () => {
    // Date.parse truncates fractions to whole milliseconds, so .0009 and
    // .0001 tie at ms; the digit-wise fraction compare retains the .0009
    // pair as the anchor. The .0009 pair PRECEDES its rival in array
    // order deliberately: a collapsed-ms compare resolves ties to the
    // array-LAST entry, so only this ordering makes that counterfactual
    // genuinely evict the .0009 pair (the reverse ordering would pass
    // under both implementations and prove nothing).
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const keyless = bulkMessages("anchor-subms", CHAT_HISTORY_MAX_MESSAGES);
    const anchor = message({ id: "subms-anchor", text: "anchor keyed", timestamp: 201, serverMessageId: "mid-subms-anchor", serverTime: "2026-12-21T09:00:00.0009Z" });
    const rival = message({ id: "subms-rival", text: "rival keyed", timestamp: 200, serverMessageId: "mid-subms-rival", serverTime: "2026-12-21T09:00:00.0001Z" });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [...keyless, anchor, rival], draft: "", phase: undefined })).toBe(true);
    const raw = readRawSnapshot<RawSnapshotView>(storage, keys);
    const saved = raw.messages ?? [];
    expect(saved).toHaveLength(CHAT_HISTORY_MAX_MESSAGES);
    expect(saved.some((m) => m.id === "subms-anchor")).toBe(true);
    expect(saved.some((m) => m.id === "subms-rival")).toBe(false);
  });

  it("UT-CONSOLE-425-005: an astral-character paste truncates on a code-point boundary — no lone surrogate survives the cut", () => {
    // The cut lands on the paste's LOW surrogate (the trailing "x" makes
    // the length odd, cut 69975 — a LOW index); the helper backs off one
    // unit so the pair stays whole. Pre-fix the slice split the pair and
    // left a lone high surrogate ahead of the marker.
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const keyed = Array.from({ length: 10 }, (_, i) => message({ id: `s-keyed-${i}`, text: "k".repeat(4 * 1024), timestamp: i, serverMessageId: `mid-s-${i}`, serverTime: VALID_TIME }));
    const paste = message({ id: "s-paste", text: "😀".repeat(70000) + "x", timestamp: 100 });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [...keyed, paste], draft: "", phase: undefined })).toBe(true);
    const raw = readRawSnapshot<RawSnapshotView>(storage, keys!);
    const savedPaste = (raw.messages ?? []).find((m) => m.id === "s-paste") as { text?: string } | undefined;
    expect(savedPaste).toBeDefined();
    expect(savedPaste?.text).toContain("[message truncated to fit browser storage limits]");
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(savedPaste?.text ?? "")).toBe(false);
    expect(raw.stitchingProvenance).toBe("bridge");
    // The HIGH-parity cut (the cut index holds a HIGH surrogate — a pair
    // starts exactly there): the slice excludes both halves, no lone
    // surrogate results. BOTH probes cut at the SAME index — 69975,
    // ⌊(140001−51)/2⌋ with the 51-char marker (its "\n\n" included) — the
    // x prefix shifts the SURROGATE at the cut index, not the cut: probe
    // B's index 69975 (odd, over the x-shifted pairs) holds a HIGH
    // surrogate, so no back-off; probe A's holds a LOW, the one-unit
    // back-off.
    const storeB = createChatHistoryStore({ keys, storage, now: clock });
    const pasteB = message({ id: "s-paste-b", text: "x" + "😀".repeat(70000), timestamp: 200 });
    expect(storeB.save({ conversationId: CONVERSATION_A, messages: [...keyed, pasteB], draft: "", phase: undefined })).toBe(true);
    const rawB = readRawSnapshot<RawSnapshotView>(storage, keys!);
    const savedPasteB = (rawB.messages ?? []).find((m) => m.id === "s-paste-b") as { text?: string } | undefined;
    expect(savedPasteB).toBeDefined();
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(savedPasteB?.text ?? "")).toBe(false);
    expect(rawB.stitchingProvenance).toBe("bridge");
  });

  it("UT-CONSOLE-425-006: repeated truncation of the same message embeds exactly ONE marker (the refutation probe for the remnant claim)", () => {
    // The 600KB paste is truncated twice by the byte loop (600→~307→~153
    // units, each halving re-entering the huge-keyless path). Each cut
    // lands at half the CONTENT length — strictly below where the previous
    // iteration's marker sits — so no marker remnant can embed.
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const keyed = Array.from({ length: 10 }, (_, i) => message({ id: `r-keyed-${i}`, text: "k".repeat(4 * 1024), timestamp: i, serverMessageId: `mid-r-${i}`, serverTime: VALID_TIME }));
    const paste = message({ id: "r-paste", text: "z".repeat(600 * 1024), timestamp: 100 });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [...keyed, paste], draft: "", phase: undefined })).toBe(true);
    const raw = readRawSnapshot<RawSnapshotView>(storage, keys!);
    const savedPaste = (raw.messages ?? []).find((m) => m.id === "r-paste") as { text?: string } | undefined;
    expect(savedPaste).toBeDefined();
    const marker = "[message truncated to fit browser storage limits]";
    expect((savedPaste?.text ?? "").split(marker).length - 1).toBe(1);
    expect(raw.stitchingProvenance).toBe("bridge");
  });

  it("UT-CONSOLE-466-002: floorAnchorIndex orders by the NORMALIZED PARSE with the fraction tie-break — a precision-differing serverTime no longer lowers the anchor", () => {
    // Named defect: the raw string compare ordered ".500Z" BELOW
    // "Z" ('.' < 'Z'), so the anchor landed on the no-fraction pair and the
    // .500 pair — the TRUE maximum — was evicted. The family convention
    // (normalizeRFC3339 + Date.parse + compareTimeFractions) keeps the true
    // max as the anchor. Control objective: AU-2/AU-3 — the anchor is the
    // resync floor's persistence-side twin.
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // 199 keyless entries + exactly TWO keyed pairs: the .500 pair is the
    // true maximum; excess 1 means the NON-ANCHOR pair is the one evicted.
    const keyless = Array.from({ length: 199 }, (_, i) => message({ id: `k-${i}`, text: "x", timestamp: i }));
    const fractionPair = message({ id: "p-max", text: "k".repeat(32), timestamp: 300, serverMessageId: "mid-p-max", serverTime: "2026-12-21T09:00:00.500Z" });
    const plainPair = message({ id: "q-plain", text: "k".repeat(32), timestamp: 301, serverMessageId: "mid-q-plain", serverTime: "2026-12-21T09:00:00Z" });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [...keyless, fractionPair, plainPair], draft: "", phase: undefined })).toBe(true);
    const raw = readRawSnapshot<{ messages: Array<{ id?: string }> }>(storage, keys!);
    expect(raw.messages).toHaveLength(CHAT_HISTORY_MAX_MESSAGES);
    // The .500 pair (the true maximum) is the anchor and SURVIVES; the
    // string compare would anchor q-plain and evict p-max.
    expect(raw.messages.some((m) => m.id === "p-max")).toBe(true);
    expect(raw.messages.some((m) => m.id === "q-plain")).toBe(false);
  });

  it("UT-CONSOLE-466-002c: the anchor survives as the OLDEST entry — array position never outranks the parsed maximum (fixture-charter arm)", () => {
    // 201 keyed pairs with the max-serverTime pair at index 0: sweep 1 must
    // sacrifice the OTHER keyed entries before the anchor, even though the
    // anchor is the oldest in array order. A position-keyed (first/last
    // without parsing) rule would evict it first.
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const anchorFirst = message({ id: "d-anchor", text: "a".repeat(32), timestamp: 0, serverMessageId: "mid-d-anchor", serverTime: "2026-12-21T23:00:00Z" });
    const rest = Array.from({ length: 200 }, (_, i) => message({ id: `d-${i}`, text: "k".repeat(32), timestamp: i + 1, serverMessageId: `mid-d-${i}`, serverTime: `2026-12-21T${String(10 + Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z` }));
    expect(store.save({ conversationId: CONVERSATION_A, messages: [anchorFirst, ...rest], draft: "", phase: undefined })).toBe(true);
    const raw = readRawSnapshot<{ messages: Array<{ id?: string }> }>(storage, keys!);
    expect(raw.messages).toHaveLength(CHAT_HISTORY_MAX_MESSAGES);
    expect(raw.messages.some((m) => m.id === "d-anchor")).toBe(true);
    expect(raw.messages.some((m) => m.id === "d-0")).toBe(false);
  });

  it("UT-CONSOLE-466-002d: the byte loop's minimal all-keyed eviction at len 2 — the non-anchor pair goes, the anchor stays (fixture-charter arm)", () => {
    // Two huge COMPLETE pairs force the byte loop at its minimal multi-entry
    // length: a non-anchor candidate must always exist (the invariant
    // throw's proof), and the ANCHOR survives. Same-serverTime arm included:
    // the last-wins tie rule keeps the second entry at len 2.
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const huge = (id: string, mid: string, time: string, timestamp: number) =>
      message({ id, text: "k".repeat(CHAT_HISTORY_MAX_BYTES), timestamp, serverMessageId: mid, serverTime: time });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [huge("two-first", "mid-2f", "2026-12-21T09:00:00Z", 1), huge("two-second", "mid-2s", "2026-12-21T10:00:00Z", 2)], draft: "", phase: undefined })).toBe(true);
    const raw = readRawSnapshot<{ messages: Array<{ id?: string }> }>(storage, keys!);
    expect(raw.messages).toHaveLength(1);
    expect(raw.messages[0]?.id).toBe("two-second"); // the max-serverTime anchor survives
    // Same-instant pair: the LAST in array order anchors (the R6 tie rule).
    const store2 = createChatHistoryStore({ keys, storage, now: clock });
    expect(store2.save({ conversationId: CONVERSATION_A, messages: [huge("tie-first", "mid-tf", "2026-12-21T09:00:00Z", 1), huge("tie-second", "mid-ts", "2026-12-21T09:00:00Z", 2)], draft: "", phase: undefined })).toBe(true);
    const raw2 = readRawSnapshot<{ messages: Array<{ id?: string }> }>(storage, keys!);
    expect(raw2.messages).toHaveLength(1);
    expect(raw2.messages[0]?.id).toBe("tie-second");
  });

  it("UT-CONSOLE-466-002b: floorAnchorIndex breaks WHOLE-MILLISECOND ties by the fraction — the sub-millisecond maximum anchors in EITHER array order (tie-break arm)", () => {
    // The parse alone cannot order these: both fractions collapse to the
    // SAME millisecond under truncating AND rounding engines (.0004 stays
    // below the .0005 rounding boundary). BOTH orders are pinned: with
    // the later fraction FIRST, a last-wins rule would anchor f-early;
    // with it LAST, a first-wins rule (no tie-advance at all) would anchor
    // f-early — only the digit-wise fraction compare picks f-late both
    // ways. 199 keyless + two same-ms pairs; excess 1 evicts the
    // NON-anchor.
    const runOrder = (messages: ReturnType<typeof message>[]) => {
      const store = createChatHistoryStore({ keys, storage, now: clock });
      expect(store.save({ conversationId: CONVERSATION_A, messages, draft: "", phase: undefined })).toBe(true);
      const raw = readRawSnapshot<{ messages: Array<{ id?: string }> }>(storage, keys!);
      expect(raw.messages).toHaveLength(CHAT_HISTORY_MAX_MESSAGES);
      expect(raw.messages.some((m) => m.id === "f-late")).toBe(true);
      expect(raw.messages.some((m) => m.id === "f-early")).toBe(false);
    };
    const keyless = Array.from({ length: 199 }, (_, i) => message({ id: `k-${i}`, text: "x", timestamp: i }));
    const laterFraction = message({ id: "f-late", text: "k".repeat(32), timestamp: 300, serverMessageId: "mid-f-late", serverTime: "2026-12-21T09:00:00.0004Z" });
    const earlierFraction = message({ id: "f-early", text: "k".repeat(32), timestamp: 301, serverMessageId: "mid-f-early", serverTime: "2026-12-21T09:00:00.0001Z" });
    runOrder([...keyless, laterFraction, earlierFraction]);
    runOrder([...keyless, earlierFraction, laterFraction]);
  });

  it("UT-CONSOLE-466-003: recordAbandonmentCancelled's amend-rewrite PRESERVES historyIncomplete (store level)", () => {
    // The amend serializes the WHOLE parsed snapshot, so the marker
    // round-trips — the store-level contract pin. The unload-window defect
    // itself is pinned end-to-end by IT-CONSOLE-466-007. Control
    // objective: AU-2/AU-3 — the abandonment record must not degrade the
    // gap marker it amends alongside.
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message({})], draft: "", phase: undefined, historyIncomplete: true })).toBe(true);
    expect(store.recordAbandonmentCancelled("rr-riding-one")).toBe(true);
    const raw = readRawSnapshot<{ historyIncomplete?: true }>(storage, keys!);
    expect(raw.historyIncomplete).toBe(true);
    expect(store.load()!.historyIncomplete).toBe(true);
  });

  it("UT-CONSOLE-425-007: the historyIncomplete marker round-trips — never-set absent, set persists, omitted carries (the M-6 rule), explicit false clears", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const content = [message({ id: "h-1", text: "gap", timestamp: 1 })];
    // Never set: the field is absent (legacy snapshots unchanged).
    expect(store.save({ conversationId: CONVERSATION_A, messages: content, draft: "", phase: undefined })).toBe(true);
    expect(store.load()!.historyIncomplete).toBeUndefined();
    // Set: persists and restores.
    expect(store.save({ conversationId: CONVERSATION_A, messages: content, draft: "", phase: undefined, historyIncomplete: true })).toBe(true);
    expect(store.load()!.historyIncomplete).toBe(true);
    // OMITTED input carries the stored value (a producer that omits the
    // field must never drop the marker — the store-level M-6 contract; the
    // current producers all pass explicitly, so the carry is exercised
    // here directly).
    expect(store.save({ conversationId: CONVERSATION_A, messages: content, draft: "", phase: undefined })).toBe(true);
    expect(store.load()!.historyIncomplete).toBe(true);
    // Explicit false clears.
    expect(store.save({ conversationId: CONVERSATION_A, messages: content, draft: "", phase: undefined, historyIncomplete: false })).toBe(true);
    expect(store.load()!.historyIncomplete).toBeUndefined();
    // A wrong-typed stored value drops the field, never rejects the snapshot.
    write007(base007([msg007({})], { historyIncomplete: "yes" }));
    const tampered = store.load();
    expect(tampered).not.toBeNull();
    expect(tampered!.historyIncomplete).toBeUndefined();
    // The SAVE-side carry over the same wrong-typed value (the fixture
    // charter's arm): an OMITTED input resolves the stored "yes" to false —
    // the save succeeds and persists NO key (the carry neither fails the
    // save nor persists garbage); an explicit true still persists.
    expect(store.save({ conversationId: CONVERSATION_A, messages: content, draft: "", phase: undefined })).toBe(true);
    const carried007 = readRawSnapshot<{ historyIncomplete?: unknown }>(storage, keys!);
    expect(carried007.historyIncomplete).toBeUndefined();
    expect(store.save({ conversationId: CONVERSATION_A, messages: content, draft: "", phase: undefined, historyIncomplete: true })).toBe(true);
    expect(readRawSnapshot<{ historyIncomplete?: true }>(storage, keys!).historyIncomplete).toBe(true);
  });

  it("UT-CONSOLE-425-001: byte-cap eviction prefers SERVER-KEYED messages — browser-only originals survive byte pressure while any replayable pair remains (CodeRabbit Major, #467)", () => {
    // Pre-fix: the byte-trim loop dropped the OLDEST message blindly, so
    // the keyless browser-only originals (the oldest entries) were evicted
    // from the SAVED copy while staying visible live — silent loss on the
    // next restore, with no storage-failure notice for the successful
    // write. Post-fix: the oldest KEYED message goes first (server content
    // is re-readable through the resync read; browser-only is not — the
    // same asymmetry the resync's count guard enforces, now enforced
    // against the BYTES actually saved).
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const originals = Array.from({ length: 30 }, (_, i) => message({ id: `orig-${i}`, text: "o".repeat(4 * 1024), timestamp: i }));
    const keyed = Array.from({ length: 50 }, (_, i) => message({ id: `keyed-${i}`, text: "k".repeat(4 * 1024), timestamp: 100 + i, serverMessageId: `mid-keyed-${i}`, serverTime: VALID_TIME }));
    expect(store.save({ conversationId: CONVERSATION_A, messages: [...originals, ...keyed], draft: "", phase: undefined })).toBe(true);
    const raw = readRawSnapshot<RawSnapshotView>(storage, keys!);
    const saved = raw.messages ?? [];
    // EVERY browser-only original survived the byte pressure.
    for (const original of originals) {
      expect(saved.some((m) => m.id === original.id)).toBe(true);
    }
    // The eviction consumed KEYED messages (re-playable), oldest-first
    // among them: keyed-0 is gone while the newest keyed survives.
    expect(saved.filter((m) => m.serverMessageId !== undefined).length).toBeLessThan(keyed.length);
    expect(saved.some((m) => m.id === "keyed-0")).toBe(false);
    expect(saved.some((m) => m.id === `keyed-${keyed.length - 1}`)).toBe(true);
    // The loop converged UNDER the byte cap.
    expect(new TextEncoder().encode(String(storage.getItem(keys.snapshot))).length).toBeLessThanOrEqual(CHAT_HISTORY_MAX_BYTES);
  });

  it("UT-CONSOLE-402-007e: recordAbandonmentCancelled round-trips the #402 fields byte-intact (gate round: the cancel amend-rewrite must not strip the stamp or the bridge pairs)", async () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    expect(store.save({
      conversationId: CONVERSATION_A,
      messages: [message({ serverMessageId: "mid-cancel", serverTime: VALID_TIME })],
      draft: "",
      phase: undefined,
    })).toBe(true);
    expect(store.recordAbandonmentCancelled("rr-cancel-1")).toBe(true);
    // The stamp AND the pair survive the cancel's amend-rewrite, and the
    // marker landed in the same snapshot.
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.stitchingProvenance).toBe("bridge");
    expect(restored!.messages[0]!.serverMessageId).toBe("mid-cancel");
    expect(restored!.messages[0]!.serverTime).toBe(VALID_TIME);
    const raw = readRawSnapshot<{ abandonmentCancelledRrIds?: string[] }>(storage, keys!);
    expect(raw.abandonmentCancelledRrIds).toEqual(["rr-cancel-1"]);
  });

});

// ─── the trim signal and the capped-gap checkpoint ───────────────────────────

describe("createChatHistoryStore trim signal (complete-pair eviction)", () => {
  const CONVERSATION_TRIM = "77777777-7777-4777-8777-777777777777";

  it("UT-CONSOLE-466-004: the signal fires when a COMPLETE pair is evicted, persists the marker store-atomically, and resets per save", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // Oversized keyed content forces the byte loop; the evicted entries are
    // COMPLETE pairs — store-observed permanent loss.
    const originals = [
      message({ id: "sig-a", text: "anchor", timestamp: 1, serverMessageId: "mid-sig-a", serverTime: "2026-12-21T09:00:00Z" }),
      message({ id: "sig-a2", text: "anchor pair", timestamp: 2, serverMessageId: "mid-sig-a", serverTime: "2026-12-21T09:00:00Z" }),
    ];
    const recovered = Array.from({ length: 12 }, (_, i) => message({ id: `sig-r-${i}`, text: "R".repeat(Math.floor(CHAT_HISTORY_MAX_BYTES / 6)), timestamp: 100 + i, serverMessageId: `mid-sig-r-${i}`, serverTime: `2026-12-21T10:00:0${i}Z` }));
    const saved = store.save({ conversationId: CONVERSATION_TRIM, messages: [...originals, ...recovered], draft: "", phase: undefined });
    expect(saved).toBe(true);
    expect(store.wasLastSaveTrimmedKeyged()).toBe(true);
    // Store-atomic: the marker landed in THIS save's output.
    const raw = readRawSnapshot<{ historyIncomplete?: boolean; messages: unknown[] }>(storage, keys!);
    expect(raw.historyIncomplete).toBe(true);
    // Per-save reset: a small save reads false (the stored marker carries).
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: [message({})], draft: "", phase: undefined })).toBe(true);
    expect(store.wasLastSaveTrimmedKeyged()).toBe(false);
    expect(readRawSnapshot<{ historyIncomplete?: boolean }>(storage, keys!).historyIncomplete).toBe(true);
  });

  it("UT-CONSOLE-466-004b: a keyless-only eviction never signals (the pre-existing browser-only protection)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // Two keyless messages with huge texts: the byte loop evicts one — no
    // COMPLETE pair involved, so no loss is recorded.
    const keyless = [
      message({ id: "kl-1", text: "K".repeat(150_000) }),
      message({ id: "kl-2", text: "K".repeat(150_000) }),
    ];
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: keyless, draft: "", phase: undefined })).toBe(true);
    expect(store.wasLastSaveTrimmedKeyged()).toBe(false);
    expect(readRawSnapshot<{ historyIncomplete?: boolean }>(storage, keys!).historyIncomplete).toBeUndefined();
  });

  it("UT-CONSOLE-466-004c: an eviction that breaks the anchor pair signals (the eviction orphans keyed content)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // One COMPLETE pair whose halves are each over the byte budget: the
    // loop's only eviction breaks the pair.
    const pair = [
      message({ id: "anc-1", text: "A".repeat(CHAT_HISTORY_MAX_BYTES), timestamp: 1, serverMessageId: "mid-anc", serverTime: "2026-12-21T09:00:00Z" }),
      message({ id: "anc-2", text: "A".repeat(CHAT_HISTORY_MAX_BYTES), timestamp: 2, serverMessageId: "mid-anc", serverTime: "2026-12-21T09:00:01Z" }),
      message({ id: "filler", text: "F".repeat(10_000), timestamp: 3 }),
    ];
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: pair, draft: "", phase: undefined })).toBe(true);
    expect(store.wasLastSaveTrimmedKeyged()).toBe(true);
  });

  it("UT-CONSOLE-466-004d: a degraded save sets the signal but persists nothing — the consumer must not act on it", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // Pairs (evictable → signal set) plus a huge-rca message the loops
    // cannot shrink: the save degrades — nothing reached at rest.
    const pairs = Array.from({ length: 4 }, (_, i) => message({ id: `dp-${i}`, text: "P".repeat(Math.floor(CHAT_HISTORY_MAX_BYTES / 5)), timestamp: i + 1, serverMessageId: `mid-dp-${i}`, serverTime: `2026-12-21T09:00:0${i}Z` }));
    // The huge-rca message is the FLOOR ANCHOR (latest serverTime) — the
    // evictor protects it, the pairs go, and the unshrinkable rca alone
    // forces the degrade exit.
    const hugeRca = message({ id: "rca-1", text: "small", timestamp: 90, serverMessageId: "mid-rca-1", serverTime: "2026-12-21T09:30:00Z", rca: { severity: "high", confidence: 0.9, causalChain: ["C".repeat(CHAT_HISTORY_MAX_BYTES)], target: "t", toolCallsCount: 1, llmTurns: 1, summary: "s" } });
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: [...pairs, hugeRca], draft: "", phase: undefined })).toBe(false);
    expect(store.wasLastSaveTrimmedKeyged()).toBe(true); // the evictions ran in memory…
    // …but nothing is at rest: no snapshot at all.
    expect(storage.getItem(keys.snapshot)).toBeNull();
  });

  // ─── the count-cap trim's keyed drops (the byte-trim signal's
  // count-cap sibling — AU-2/AU-3: the evicted pairs must not render as
  // complete history; CC6.1: the incomplete note is the honest rendering). ──

  it("UT-CONSOLE-493-001: the count-cap trim's keyed drop fires the signal and persists the marker store-atomically", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // 201 messages with TWO complete pairs (ascending serverTime): excess=1
    // and the keyed-first sweep drops the OLDEST pair — store-observed
    // permanent burial below the surviving floor (the newer pair survives
    // as the floor anchor; a single keyed pair would be the exempt anchor
    // and never drop).
    const keyedOldest = message({ id: "cc-oldest", timestamp: 1, serverMessageId: "mid-cc-oldest", serverTime: "2026-12-21T09:00:00Z" });
    const keyedAnchor = message({ id: "cc-anchor", timestamp: 2, serverMessageId: "mid-cc-anchor", serverTime: "2026-12-21T11:00:00Z" });
    const keyless = Array.from({ length: 199 }, (_, i) => message({ id: `cc-k-${i}`, timestamp: 10 + i }));
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: [keyedOldest, keyedAnchor, ...keyless], draft: "", phase: undefined })).toBe(true);
    expect(store.wasLastSaveTrimmedKeyged()).toBe(true);
    // Store-atomic: the marker landed in THIS save's output.
    expect(readRawSnapshot<{ historyIncomplete?: boolean }>(storage, keys!).historyIncomplete).toBe(true);
    // The oldest pair is gone, the anchor survives, and the marker projects on load.
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.historyIncomplete).toBe(true);
    expect(restored!.messages.some((m) => m.id === "cc-oldest")).toBe(false);
    expect(restored!.messages.some((m) => m.id === "cc-anchor")).toBe(true);
    expect(restored!.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
  });

  it("UT-CONSOLE-493-002: a keyless-only count-cap eviction never signals (the browser-only protection)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const keyless = Array.from({ length: 201 }, (_, i) => message({ id: `cc-kl-${i}`, timestamp: i + 1 }));
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: keyless, draft: "", phase: undefined })).toBe(true);
    expect(store.wasLastSaveTrimmedKeyged()).toBe(false);
    expect(readRawSnapshot<{ historyIncomplete?: boolean }>(storage, keys!).historyIncomplete).toBeUndefined();
  });

  it("UT-CONSOLE-493-003: the signal resets per save while the stored marker carries (omitted input)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const overflow = [
      message({ id: "cc-oldest", timestamp: 1, serverMessageId: "mid-cc-oldest", serverTime: "2026-12-21T09:00:00Z" }),
      message({ id: "cc-anchor", timestamp: 2, serverMessageId: "mid-cc-anchor", serverTime: "2026-12-21T11:00:00Z" }),
      ...Array.from({ length: 199 }, (_, i) => message({ id: `cc-s-${i}`, timestamp: 10 + i })),
    ];
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: overflow, draft: "", phase: undefined })).toBe(true);
    expect(store.wasLastSaveTrimmedKeyged()).toBe(true);
    // A later under-cap save with OMITTED gap inputs: the per-save signal
    // reads false while the stored marker carries (the M-6 pattern).
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: [message({ id: "cc-small" })], draft: "", phase: undefined })).toBe(true);
    expect(store.wasLastSaveTrimmedKeyged()).toBe(false);
    expect(readRawSnapshot<{ historyIncomplete?: boolean }>(storage, keys!).historyIncomplete).toBe(true);
  });

  it("UT-CONSOLE-493-004: an explicit false cannot suppress a real eviction's marker; the floor anchor survives the trim", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // 201 COMPLETE pairs (ascending serverTime): excess=1 drops the OLDEST
    // keyed; the floor anchor (max serverTime) survives — the eviction is
    // burial below the surviving floor, not anchor loss.
    const pairs = Array.from({ length: 201 }, (_, i) => message({
      id: `cc-p-${i}`,
      timestamp: i + 1,
      serverMessageId: `mid-cc-p-${i}`,
      serverTime: `2026-12-21T09:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
    }));
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: pairs, draft: "", phase: undefined, historyIncomplete: false })).toBe(true);
    expect(store.wasLastSaveTrimmedKeyged()).toBe(true);
    expect(readRawSnapshot<{ historyIncomplete?: boolean }>(storage, keys!).historyIncomplete).toBe(true);
    const raw = readRawSnapshot<{ messages: Array<{ serverMessageId?: string }> }>(storage, keys!);
    expect(raw.messages.some((m) => m.serverMessageId === "mid-cc-p-0")).toBe(false);
    expect(raw.messages.some((m) => m.serverMessageId === "mid-cc-p-200")).toBe(true);
    expect(raw.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
  });

  it("UT-CONSOLE-493-005: an exactly-at-cap save never signals (the boundary the trim hinges on)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // EXACTLY CHAT_HISTORY_MAX_MESSAGES, ALL keyed: trimToCountCap returns
    // the input unchanged (the `<=` early return) — no eviction, no
    // signal, no marker. Pins the boundary an off-by-one (`>=`) trim or a
    // keyed-count-only signal would cross (CC6.1: no false incomplete note).
    const pairs = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES }, (_, i) => message({
      id: `cc-b-${i}`,
      timestamp: i + 1,
      serverMessageId: `mid-cc-b-${i}`,
      serverTime: `2026-12-21T09:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
    }));
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: pairs, draft: "", phase: undefined })).toBe(true);
    expect(store.wasLastSaveTrimmedKeyged()).toBe(false);
    const raw = readRawSnapshot<{ historyIncomplete?: boolean; messages: unknown[] }>(storage, keys!);
    expect(raw.historyIncomplete).toBeUndefined();
    expect(raw.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
  });

  it("UT-CONSOLE-493-006: a cap+1 save whose ONLY keyed pair is the floor anchor never signals (the anchor exemption)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // 201 messages with ONE complete pair at the OLDEST position: the pair
    // is the floor anchor and exempt from both sweeps — the trim drops a
    // keyless message instead, so no keyed loss, no signal, no marker.
    const keyedAnchor = message({ id: "cc-a1", timestamp: 1, serverMessageId: "mid-cc-a1", serverTime: "2026-12-21T09:00:00Z" });
    const keyless = Array.from({ length: 200 }, (_, i) => message({ id: `cc-ak-${i}`, timestamp: 10 + i }));
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: [keyedAnchor, ...keyless], draft: "", phase: undefined })).toBe(true);
    expect(store.wasLastSaveTrimmedKeyged()).toBe(false);
    const raw = readRawSnapshot<{ historyIncomplete?: boolean; messages: Array<{ id: string }> }>(storage, keys!);
    expect(raw.historyIncomplete).toBeUndefined();
    // The anchor survived the trim.
    expect(raw.messages.some((m) => m.id === "cc-a1")).toBe(true);
    expect(raw.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
  });

  // ─── #510: the READ-side count-cap trims (legacy/foreign/tampered
  // snapshots only — save() pre-trims, so the only honest construction is a
  // raw seeded snapshot; AU-2/AU-3: the restored view never claims
  // completeness it lost; CC6.1: the incomplete note is the honest
  // rendering). ──

  /** Seeds a legacy oversized snapshot straight into storage — the shape
   * save() can never write (#493 pre-trims), so every #510 cell reaches the
   * read-side trim through the same raw-bytes path a legacy/foreign/tampered
   * store would present. The bridge stamp rides along whenever the shape
   * carries keyed messages (the #402 cross-check rejects keyed-but-
   * unstamped as tampered). */
  const seedLegacySnapshot = (messages: ChatMessage[], extra: Record<string, unknown> = {}) => {
    storage.setItem(keys.snapshot, JSON.stringify({
      version: CHAT_HISTORY_VERSION, conversationId: CONVERSATION_TRIM, savedAt: now,
      messages, draft: "", phase: null, interruptedAtSave: false,
      ...(messages.some((m) => m.serverMessageId !== undefined) ? { stitchingProvenance: "bridge" as const } : {}),
      ...extra,
    }));
  };

  /** The over-cap keyed-loss fixture 001 and 005 share: two complete pairs
   * ascending (the oldest is the trim's keyed victim, the newer the exempt
   * floor anchor) plus cap−1 keyless messages — cap+1 total, so the trim
   * drops exactly one keyed pair. */
  const overCapKeyedLossMessages = (prefix: string): ChatMessage[] => [
    message({ id: `${prefix}-oldest`, timestamp: 1, serverMessageId: `mid-${prefix}-oldest`, serverTime: "2026-12-21T09:00:00Z" }),
    message({ id: `${prefix}-anchor`, timestamp: 2, serverMessageId: `mid-${prefix}-anchor`, serverTime: "2026-12-21T11:00:00Z" }),
    ...Array.from({ length: CHAT_HISTORY_MAX_MESSAGES - 1 }, (_, i) => message({ id: `${prefix}-k-${i}`, timestamp: 10 + i })),
  ];

  /** Cap+1 keyless messages — 002/003's over-cap shape with no keyed pair. */
  const overCapKeylessMessages = (prefix: string): ChatMessage[] =>
    Array.from({ length: CHAT_HISTORY_MAX_MESSAGES + 1 }, (_, i) => message({ id: `${prefix}-${i}`, timestamp: i + 1 }));

  it("UT-CONSOLE-510-001: a read-side count-cap keyed drop marks the restored view and writes nothing", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // Cap+1 messages with TWO complete pairs (ascending serverTime): the
    // keyed-first sweep drops the OLDEST pair — keyed content buried below
    // the surviving floor anchor, rendered until now as complete history
    // (the AU-2/AU-3 gap #493 closed at the save side).
    seedLegacySnapshot(overCapKeyedLossMessages("rc"));
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.historyIncomplete).toBe(true);
    // The seed field carries the PRE-OR stored value: false while only the
    // trim set the projected marker (the hook's dirty-at-mount premise).
    expect(restored!.storedHistoryIncomplete).toBe(false);
    expect(restored!.messages.some((m) => m.id === "rc-oldest")).toBe(false);
    expect(restored!.messages.some((m) => m.id === "rc-anchor")).toBe(true);
    expect(restored!.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    // Presentation-only: load() wrote nothing — the legacy bytes keep their
    // (absent) marker AND their full window; persistence is the hook seed's
    // job (UT-CONSOLE-510-070).
    const raw001 = readRawSnapshot<{ historyIncomplete?: boolean; messages: unknown[] }>(storage, keys!);
    expect(raw001.historyIncomplete).toBeUndefined();
    expect(raw001.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES + 1);
  });

  it("UT-CONSOLE-510-002: a keyless-only read-side eviction never marks — and a wrong-typed stored marker counts as absent for both fields", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const keyless = overCapKeylessMessages("rc-kl");
    seedLegacySnapshot(keyless);
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.historyIncomplete).toBeUndefined();
    expect(restored!.storedHistoryIncomplete).toBe(false);
    expect(restored!.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    // Wrong-typed stored marker ("yes"): field-level fail-open — neither the
    // projected marker nor the seed field sees it.
    seedLegacySnapshot(keyless, { historyIncomplete: "yes" });
    const tampered = store.load();
    expect(tampered).not.toBeNull();
    expect(tampered!.historyIncomplete).toBeUndefined();
    expect(tampered!.storedHistoryIncomplete).toBe(false);
  });

  it("UT-CONSOLE-510-003: a stored marker survives a keyless-only read-side trim (the OR never loses the stored value)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const keyless = overCapKeylessMessages("rc-so");
    seedLegacySnapshot(keyless, { historyIncomplete: true });
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.historyIncomplete).toBe(true);
    // The trim RAN (the over-cap window was cut to cap) and dropped only
    // keyless messages — the stored marker survived it, not the absence of
    // a trim.
    expect(restored!.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    expect(restored!.messages.some((m) => m.id === "rc-so-0")).toBe(false);
    // The seed field sees the stored true too — projected and stored agree
    // here, so the hook's omit-carry semantics are unchanged.
    expect(restored!.storedHistoryIncomplete).toBe(true);
  });

  it("UT-CONSOLE-510-004: the anchor exemption holds on the read side — a cap+1 whose only keyed pair is the floor anchor never marks", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // Cap+1 messages with ONE complete pair at the OLDEST position: the pair is
    // the floor anchor, exempt from both sweeps — the trim drops keyless
    // only, so no keyed loss, no marker (CC6.1: no false incomplete note).
    const keyedAnchor = message({ id: "rc-a1", timestamp: 1, serverMessageId: "mid-rc-a1", serverTime: "2026-12-21T09:00:00Z" });
    const keyless = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES }, (_, i) => message({ id: `rc-ak-${i}`, timestamp: 10 + i }));
    seedLegacySnapshot([keyedAnchor, ...keyless]);
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.historyIncomplete).toBeUndefined();
    expect(restored!.messages.some((m) => m.id === "rc-a1")).toBe(true);
    expect(restored!.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
  });

  it("UT-CONSOLE-510-005: readChatHistoryDrawer projects the same marker as load() — the shared fixture and predicate make both paths mark identically", () => {
    // The #389 non-destructive reader shares projectStoredSnapshot; the
    // marker must not diverge between load() and the reader (the discovery
    // restore path routes through this reader, not load()).
    seedLegacySnapshot(overCapKeyedLossMessages("rc-r"));
    const result = readChatHistoryDrawer(storage, keys, now);
    expect(result.outcome).toBe("restored");
    if (result.outcome !== "restored") return;
    expect(result.restored.historyIncomplete).toBe(true);
    expect(result.restored.storedHistoryIncomplete).toBe(false);
    expect(result.restored.messages.some((m) => m.id === "rc-r-oldest")).toBe(false);
    expect(result.restored.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    // Non-destructive: the raw bytes are untouched — no marker AND the full
    // over-cap window still at rest (a rewrite with the trimmed window
    // would fail here).
    const raw005 = readRawSnapshot<{ historyIncomplete?: boolean; messages: unknown[] }>(storage, keys!);
    expect(raw005.historyIncomplete).toBeUndefined();
    expect(raw005.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES + 1);
  });

  it("UT-CONSOLE-510-006: BOTH OR arms at once — a stored marker over an over-cap keyed-loss trim stays true while the trim still runs", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // 001's trim-loss shape PLUS 003's stored marker: this input fails the
    // XOR combination (false where the honest OR reads true). The AND
    // combination coincides with OR here — 001 and 003's single-arm
    // shapes are what catch it. Variants that keep true on
    // (stored=true, trim=true) — e.g. stored-suppresses-trim — are
    // equivalent mutants AT THIS SURFACE (the projection's only observable
    // is the boolean); the trim-ran assertions below pin that the trim
    // itself still executed. AU-2/AU-3/CC6.1.
    seedLegacySnapshot(overCapKeyedLossMessages("rc-both"), { historyIncomplete: true });
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.historyIncomplete).toBe(true); // stored OR trim — both true
    expect(restored!.storedHistoryIncomplete).toBe(true);
    // The trim still ran: the over-cap window was cut and the oldest keyed
    // pair evicted.
    expect(restored!.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    expect(restored!.messages.some((m) => m.id === "rc-both-oldest")).toBe(false);
    expect(restored!.messages.some((m) => m.id === "rc-both-anchor")).toBe(true);
  });

  it("UT-CONSOLE-510-008: an excess ABOVE one runs BOTH sweeps — a keyed victim plus keyless drops still marks; keyless-only excess never does", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // Cap+2 with TWO keyed pairs: excess=2 — the keyed-first sweep drops
    // the OLDEST pair, then (the newer pair is the exempt anchor) the
    // keyless sweep drops one more. A detector keyed to "the one evicted
    // message was keyed" (every prior cell evicts exactly one) fails here.
    const keyedOldest = message({ id: "rc2-oldest", timestamp: 1, serverMessageId: "mid-rc2-oldest", serverTime: "2026-12-21T09:00:00Z" });
    const keyedAnchor = message({ id: "rc2-anchor", timestamp: 2, serverMessageId: "mid-rc2-anchor", serverTime: "2026-12-21T11:00:00Z" });
    const keyless = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES }, (_, i) => message({ id: `rc2-k-${i}`, timestamp: 10 + i }));
    seedLegacySnapshot([keyedOldest, keyedAnchor, ...keyless]);
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.historyIncomplete).toBe(true); // the keyed loss among a MULTI-drop trim
    expect(restored!.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    expect(restored!.messages.some((m) => m.id === "rc2-oldest")).toBe(false);
    // The mirror: cap+2 with only the ANCHOR keyed — excess=2 drops
    // keyless messages alone through both sweeps; no marker (004's
    // anchor exemption generalized past excess=1).
    const keyedAnchorOnly = message({ id: "rc2-a1", timestamp: 1, serverMessageId: "mid-rc2-a1", serverTime: "2026-12-21T09:00:00Z" });
    const keyless2 = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES + 1 }, (_, i) => message({ id: `rc2-ak-${i}`, timestamp: 10 + i }));
    seedLegacySnapshot([keyedAnchorOnly, ...keyless2]);
    const anchorOnly = store.load();
    expect(anchorOnly).not.toBeNull();
    expect(anchorOnly!.historyIncomplete).toBeUndefined();
    expect(anchorOnly!.messages.some((m) => m.id === "rc2-a1")).toBe(true);
    expect(anchorOnly!.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
  });

  it("UT-CONSOLE-510-007: an EXACTLY-at-cap snapshot restores untrimmed and unmarked — the observable at-cap behavior", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // EXACTLY CHAT_HISTORY_MAX_MESSAGES, ALL keyed: the projection's `>`
    // guard skips the trim AND trimToCountCap's own `<= cap` early return
    // would skip it too — the at-cap window restores untrimmed and
    // unmarked (CC6.1: no false incomplete note). The two layers make a
    // projection-guard off-by-one UNOBSERVABLE at this surface (the same
    // input reaches the trim's own early return); this cell pins the
    // observable BEHAVIOR, and UT-CONSOLE-493-005 pins the save-side twin.
    const pairs = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES }, (_, i) => message({
      id: `rc-b-${i}`, timestamp: i + 1, serverMessageId: `mid-rc-b-${i}`,
      serverTime: `2026-12-21T09:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
    }));
    seedLegacySnapshot(pairs);
    const restored = store.load();
    expect(restored).not.toBeNull();
    expect(restored!.historyIncomplete).toBeUndefined();
    expect(restored!.storedHistoryIncomplete).toBe(false);
    expect(restored!.messages.length).toBe(CHAT_HISTORY_MAX_MESSAGES);
    expect(restored!.messages.some((m) => m.id === "rc-b-0")).toBe(true);
  });

  it("UT-CONSOLE-466-005: the capped-gap checkpoint round-trips — set, carry, explicit clear, wrong-typed sanitize", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    const content = [message({})];
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: content, draft: "", phase: undefined, cappedGapFloor: "2026-12-21T10:00:00Z" })).toBe(true);
    expect(readRawSnapshot<{ cappedGapFloor?: string }>(storage, keys!).cappedGapFloor).toBe("2026-12-21T10:00:00Z");
    expect(store.load()!.cappedGapFloor).toBe("2026-12-21T10:00:00Z");
    // Omitted input carries (the M-6 pattern).
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: content, draft: "", phase: undefined })).toBe(true);
    expect(readRawSnapshot<{ cappedGapFloor?: string }>(storage, keys!).cappedGapFloor).toBe("2026-12-21T10:00:00Z");
    // Explicit null clears.
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: content, draft: "", phase: undefined, cappedGapFloor: null })).toBe(true);
    expect(readRawSnapshot<{ cappedGapFloor?: string }>(storage, keys!).cappedGapFloor).toBeUndefined();
    // A wrong-typed stored value drops at projection (field-level — the
    // snapshot still loads).
    const raw = JSON.parse(String(storage.getItem(keys.snapshot))) as Record<string, unknown>;
    raw.cappedGapFloor = "not-a-time";
    storage.setItem(keys.snapshot, JSON.stringify(raw));
    expect(store.load()!.cappedGapFloor).toBeUndefined();
    // The unbounded sentinel round-trips (a floor-less gap's checkpoint).
    expect(store.save({ conversationId: CONVERSATION_TRIM, messages: content, draft: "", phase: undefined, cappedGapFloor: "unbounded" })).toBe(true);
    expect(store.load()!.cappedGapFloor).toBe("unbounded");
    expect(readRawSnapshot<{ cappedGapFloor?: string }>(storage, keys!).cappedGapFloor).toBe("unbounded");
  });
});

describe("createChatHistoryStore save-input rule (the explicitly-set marker on a fresh conversation)", () => {
  it("UT-CONSOLE-466-005b: a save whose input carries historyIncomplete true persists the marker with NO prior snapshot (the no-restore branch of the input rule)", () => {
    const store = createChatHistoryStore({ keys, storage, now: clock });
    // The input rule passes an explicitly-true ref regardless of restore;
    // the store side persists it on a fresh conversation (nothing carried).
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message({})], draft: "", phase: undefined, historyIncomplete: true })).toBe(true);
    expect(readRawSnapshot<{ historyIncomplete?: boolean }>(storage, keys!).historyIncomplete).toBe(true);
    expect(store.load()!.historyIncomplete).toBe(true);
  });
});

// The rotation's predecessor read: the narrow gap-state view of the CURRENT
// drawer, validated by the shared carry-forward reader — same-conversation
// values carry; everything else fails closed to { false, null }. The
// automatic rotation reads it BEFORE retargetKeys (after the retarget the
// store's carry reads the empty successor drawer) so the successor save can
// carry the predecessor's — possibly peer-written — protection explicitly.
describe("createChatHistoryStore readPersistedGapState (CodeRabbit round 8)", () => {
  it("UT-CONSOLE-466-005c: the carried gap-state read — same-conversation values return, a wrong-typed floor sanitizes to null, a foreign id and an unbound store carry nothing", () => {
    const base = (conversationId: string, extra: Record<string, unknown> = {}) => ({
      version: CHAT_HISTORY_VERSION,
      conversationId,
      savedAt: now,
      messages: [{ id: "m-005c", role: "agent", text: "hello", timestamp: 1234 }],
      draft: "",
      phase: null,
      interruptedAtSave: false,
      ...extra,
    });

    // Bound + present: the drawer's persisted pair returns as-is.
    const store = createChatHistoryStore({ keys, conversationId: CONVERSATION_A, storage, now: clock });
    expect(store.save({ conversationId: CONVERSATION_A, messages: [message({ id: "g-005c" })], draft: "", phase: undefined, historyIncomplete: true, cappedGapFloor: "2026-12-21T10:00:00Z" })).toBe(true);
    expect(store.readPersistedGapState()).toEqual({ historyIncomplete: true, cappedGapFloor: "2026-12-21T10:00:00Z" });

    // A wrong-typed floor sanitizes to null — the same resolution the save
    // carry applies; the read never surfaces garbage and never throws.
    storage.setItem(keys.snapshot, JSON.stringify(base(CONVERSATION_A, { historyIncomplete: true, cappedGapFloor: "not-a-time" })));
    expect(store.readPersistedGapState()).toEqual({ historyIncomplete: true, cappedGapFloor: null });

    // A foreign conversation id under the key carries nothing (the carry
    // reader's drawer-AND-conversation match: a foreign drawer's gap state
    // must never bleed into this conversation's rotation).
    storage.setItem(keys.snapshot, JSON.stringify(base(CONVERSATION_B, { historyIncomplete: true, cappedGapFloor: "2026-12-21T10:00:00Z" })));
    expect(store.readPersistedGapState()).toEqual({ historyIncomplete: false, cappedGapFloor: null });

    // An absent drawer fails closed for a BOUND store too (the raw read
    // returns null — nothing to carry).
    storage.removeItem(keys.snapshot);
    expect(store.readPersistedGapState()).toEqual({ historyIncomplete: false, cappedGapFloor: null });

    // An unbound store fails closed regardless of the drawer's content.
    const unbound = createChatHistoryStore({ keys, storage, now: clock });
    expect(unbound.readPersistedGapState()).toEqual({ historyIncomplete: false, cappedGapFloor: null });
  });
});
