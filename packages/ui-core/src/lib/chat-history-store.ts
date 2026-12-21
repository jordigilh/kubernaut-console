import type { ChatMessage } from "../hooks/useChat";
import type { ChatStorage } from "./session-state";

/**
 * Browser-owned, scope-partitioned conversation history store (issue #167).
 *
 * Design contract: docs/tests/167/IMPLEMENTATION_PLAN.md (decisions D1-D11).
 * This module is a storage/validation seam only. It never authenticates:
 * the host (KubernautChat) supplies the verified scope. Never persist
 * credentials, reasoning content, live handles or pending operational
 * commands (see the save allowlist below).
 */

export const CHAT_HISTORY_PREFIX = "kubernaut-console-history-v1:"; // pre-commit:allow-sensitive (storage key name)
export const CHAT_HISTORY_TOMBSTONE_KEY = "kubernaut-console-history-logout"; // pre-commit:allow-sensitive (storage key name)

export const CHAT_HISTORY_VERSION = 1;
export const CHAT_HISTORY_MAX_MESSAGES = 200;
export const CHAT_HISTORY_MAX_BYTES = 256 * 1024;
export const CHAT_HISTORY_TTL_MS = 24 * 60 * 60 * 1000;
const TOMBSTONE_MAX_ENTRIES = 16;

/** Verified scope supplied by the host; never derived from display fields. */
export interface ChatHistoryScope {
  /** Canonical backend/source identity (config.backendUrl). */
  source: string;
  /** Verified principal key (iss+sub). */
  principal: string;
  /** Host-verified, nonsecret authenticated session generation. */
  session: string;
}

/** Storage seam with enumeration, needed by the sweeps. */
export type ChatHistoryStorage = ChatStorage & Pick<Storage, "length" | "key">;

export interface ChatHistoryKeys {
  /** Tombstone scope hash: sha256(json([source, principal])). */
  tombstone: string;
  /** Full snapshot storage key, includes the tombstone hash as a segment. */
  snapshot: string;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Eagerly derives both storage keys. Returns null when crypto.subtle is
 * unavailable (non-secure context) or the digest fails — callers must then
 * take the storage-denied page-memory degradation path (fail closed).
 */
export async function deriveChatHistoryKeys(scope: ChatHistoryScope): Promise<ChatHistoryKeys | null> {
  try {
    const encoder = new TextEncoder();
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return null;
    const [principalHash, sessionHash] = await Promise.all([
      subtle.digest("SHA-256", encoder.encode(JSON.stringify([scope.source, scope.principal]))),
      subtle.digest("SHA-256", encoder.encode(JSON.stringify([scope.source, scope.principal, scope.session]))),
    ]);
    const tombstone = toHex(principalHash);
    return { tombstone, snapshot: `${CHAT_HISTORY_PREFIX}${tombstone}:${toHex(sessionHash)}` };
  } catch {
    return null;
  }
}

/**
 * Derives only the principal hash segment (for the D9 restricted sweep when
 * the full keys were not pre-derived before invalidation).
 */
export async function derivePrincipalHash(source: string, principal: string): Promise<string | null> {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return null;
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([source, principal])));
    return toHex(digest);
  } catch {
    return null;
  }
}

/** A namespace key is `<prefix><principalHash>:<sessionHash>`. */
function principalSegmentOf(key: string): string | undefined {
  if (!key.startsWith(CHAT_HISTORY_PREFIX)) return undefined;
  const rest = key.slice(CHAT_HISTORY_PREFIX.length);
  const idx = rest.indexOf(":");
  if (idx <= 0) return undefined;
  return rest.slice(0, idx);
}

// ---------------------------------------------------------------------------
// Snapshot validation (fail closed: D6/D7 — malformed or out-of-scope data
// must never be displayed as another owner's history).
// ---------------------------------------------------------------------------

export type HistorySnapshotMessage = Pick<ChatMessage, "id" | "role" | "text" | "timestamp"> & Partial<
  Pick<ChatMessage, "phase" | "alertName" | "namespace" | "resource" | "clusterId" | "rrId" | "recoverySignal" | "rca">
>;

const PHASES = new Set(["investigation", "decision", "remediation", "verifying", "failed", "timed_out", "complete"]);
const RECOVERY_SIGNALS = new Set(["problem_resolved", "alignment_check_failed"]);

function isRca(value: unknown): value is NonNullable<ChatMessage["rca"]> {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  if (
    typeof r.severity !== "string" ||
    typeof r.confidence !== "number" ||
    !Array.isArray(r.causalChain) || !r.causalChain.every((c) => typeof c === "string") ||
    typeof r.target !== "string" ||
    typeof r.toolCallsCount !== "number" ||
    typeof r.llmTurns !== "number" ||
    typeof r.summary !== "string"
  ) return false;
  // Optional fields must be strings when present (CodeRabbit review): a
  // tampered numeric rrId must not flow into the restored-rrId set.
  for (const field of ["rrId", "signalName", "namespace", "clusterId"] as const) {
    if (r[field] !== undefined && typeof r[field] !== "string") return false;
  }
  return true;
}

/** D7 projection for the RCA sub-object: only validated fields survive. */
function projectRca(r: NonNullable<ChatMessage["rca"]>): NonNullable<ChatMessage["rca"]> {
  const out: NonNullable<ChatMessage["rca"]> = {
    severity: r.severity,
    confidence: r.confidence,
    causalChain: [...r.causalChain],
    target: r.target,
    toolCallsCount: r.toolCallsCount,
    llmTurns: r.llmTurns,
    summary: r.summary,
  };
  if (r.rrId !== undefined) out.rrId = r.rrId;
  if (r.signalName !== undefined) out.signalName = r.signalName;
  if (r.namespace !== undefined) out.namespace = r.namespace;
  if (r.clusterId !== undefined) out.clusterId = r.clusterId;
  return out;
}

/** Fields stripped on save and REJECTED on restore (decision-critical or liveness-implying — D7). */
const RESTORE_REJECTED_KEYS = [
  "workflowOptions", "approvalRequest", "approvalResolution", "alignmentVerdict",
  "verificationSteps", "targetDivergence", "thinking", "thinkingLabel",
  "isStreaming", "verifyingStartedAt", "stabilizationWindow",
] as const;

/**
 * Restore-side projection (D7): returns the allowlisted presentation view
 * of a validated message, or undefined when the object carries a
 * decision-critical field — a tampered snapshot must never resurrect
 * actionable content.
 */
export function projectRestoredMessage(value: HistorySnapshotMessage): HistorySnapshotMessage | undefined {
  for (const key of RESTORE_REJECTED_KEYS) {
    if ((value as Record<string, unknown>)[key] !== undefined) return undefined;
  }
  const out: HistorySnapshotMessage = {
    id: value.id,
    role: value.role,
    text: value.text,
    timestamp: value.timestamp,
  };
  if (value.phase !== undefined) out.phase = value.phase;
  if (value.alertName !== undefined) out.alertName = value.alertName;
  if (value.namespace !== undefined) out.namespace = value.namespace;
  if (value.resource !== undefined) out.resource = value.resource;
  if (value.clusterId !== undefined) out.clusterId = value.clusterId;
  if (value.rrId !== undefined) out.rrId = value.rrId;
  if (value.recoverySignal !== undefined) out.recoverySignal = value.recoverySignal;
  if (value.rca !== undefined) out.rca = projectRca(value.rca); // validated sub-allowlist
  return out;
}

export function isHistorySnapshotMessage(value: unknown): value is HistorySnapshotMessage {
  if (!value || typeof value !== "object") return false;
  const m = value as Record<string, unknown>;
  if (typeof m.id !== "string" || m.id.length === 0) return false;
  if (m.role !== "user" && m.role !== "agent") return false;
  if (typeof m.text !== "string") return false;
  if (typeof m.timestamp !== "number" || !Number.isFinite(m.timestamp)) return false;
  if (m.phase !== undefined && !(typeof m.phase === "string" && PHASES.has(m.phase))) return false;
  for (const field of ["alertName", "namespace", "resource", "clusterId", "rrId"] as const) {
    if (m[field] !== undefined && typeof m[field] !== "string") return false;
  }
  if (m.recoverySignal !== undefined && !(typeof m.recoverySignal === "string" && RECOVERY_SIGNALS.has(m.recoverySignal))) return false;
  if (m.rca !== undefined && !isRca(m.rca)) return false;
  return true;
}

export interface RestoredChatHistory {
  conversationId: string;
  messages: HistorySnapshotMessage[];
  draft: string;
  phase: ChatMessage["phase"] | undefined;
  interruptedAtSave: boolean;
  /** rrIds present only in restored (not live-observed) content — D10. */
  restoredRrIds: Set<string>;
  /**
   * #340 M-6: rr_ids whose investigation had a cancellation REQUESTED on
   * page abandonment (kubernaut#2370 contract; best-effort delivery, server
   * is the source of truth). Presentation honesty only — a restored
   * transcript carrying one of these renders the cancellation-request
   * notice and never attempts the session_replay handback for it.
   */
  abandonmentCancelledRrIds: string[];
}

interface StoredSnapshot {
  version: number;
  conversationId: string;
  savedAt: number;
  messages: HistorySnapshotMessage[];
  draft: string;
  phase: ChatMessage["phase"] | null;
  interruptedAtSave: boolean;
  /** Optional since #340; malformed content is ignored, never fatal (a
   * tampered marker must not destroy an otherwise valid transcript — it can
   * only influence one notice sentence). */
  abandonmentCancelledRrIds?: readonly string[];
}

/** Fields persisted per message — the exhaustive D7 allowlist. */
function toSnapshotMessage(message: ChatMessage): HistorySnapshotMessage {
  const out: HistorySnapshotMessage = {
    id: message.id,
    role: message.role,
    text: message.text,
    timestamp: message.timestamp,
  };
  if (message.phase !== undefined) out.phase = message.phase;
  if (message.alertName !== undefined) out.alertName = message.alertName;
  if (message.namespace !== undefined) out.namespace = message.namespace;
  if (message.resource !== undefined) out.resource = message.resource;
  if (message.clusterId !== undefined) out.clusterId = message.clusterId;
  if (message.rrId !== undefined) out.rrId = message.rrId;
  if (message.recoverySignal !== undefined) out.recoverySignal = message.recoverySignal;
  // Project the RCA on save too (CodeRabbit round 4): runtime objects can
  // carry extra properties past the validated shape; only approved fields
  // belong at rest, not just on restore.
  if (message.rca !== undefined) out.rca = projectRca(message.rca);
  return out;
}

// ---------------------------------------------------------------------------
// Tombstone (D8): logout-epoch markers keyed by the deleted snapshot keys
// (already hashed — no raw principal data at rest); capped; distinct from
// the snapshot namespace. Session-level granularity matters: a
// stale-partition sweep must fence only the dead session's key, never the
// successor's fresh key of the same principal.
// ---------------------------------------------------------------------------

interface TombstoneEntry { hash: string; at: number }

function readTombstones(storage: ChatHistoryStorage): TombstoneEntry[] {
  try {
    const raw = storage.getItem(CHAT_HISTORY_TOMBSTONE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is TombstoneEntry =>
        !!e && typeof e === "object" &&
        typeof (e as TombstoneEntry).hash === "string" &&
        typeof (e as TombstoneEntry).at === "number",
    );
  } catch {
    return [];
  }
}

/** Read that distinguishes a denied read from absent/malformed data. */
function readTombstonesStrict(storage: ChatHistoryStorage): TombstoneEntry[] {
  const raw = storage.getItem(CHAT_HISTORY_TOMBSTONE_KEY); // throws on denial
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (e): e is TombstoneEntry =>
      !!e && typeof e === "object" &&
      typeof (e as TombstoneEntry).hash === "string" &&
      typeof (e as TombstoneEntry).at === "number",
  );
}

function writeTombstones(storage: ChatHistoryStorage, entries: TombstoneEntry[]): void {
  // Newest first, capped: bounded growth across distinct principals/logins.
  entries.sort((a, b) => b.at - a.at);
  storage.setItem(CHAT_HISTORY_TOMBSTONE_KEY, JSON.stringify(entries.slice(0, TOMBSTONE_MAX_ENTRIES)));
}

/**
 * Fence-first variant used by sweeps: writes EVERY entry (no cap loss — the
 * sweep is rare and bounded by the partition count) and propagates storage
 * failures so a sweep never deletes snapshots it could not fence. Reads are
 * strict too: a denied read aborts the write rather than replacing the
 * existing fence list with an empty one.
 */
function writeTombstonesStrict(storage: ChatHistoryStorage, entries: TombstoneEntry[]): void {
  const merged = readTombstonesStrict(storage);
  for (const entry of entries) {
    const existing = merged.find((e) => e.hash === entry.hash);
    if (existing) existing.at = Math.max(existing.at, entry.at);
    else merged.push({ ...entry });
  }
  storage.setItem(CHAT_HISTORY_TOMBSTONE_KEY, JSON.stringify(merged));
}

/**
 * Adds a single fence entry without discarding existing fences (strict
 * merge; used for the own-scope fence after a sweep).
 */
export function addChatHistoryFence(storage: ChatHistoryStorage, hash: string, now: number): void {
  writeTombstonesStrict(storage, [{ hash, at: now }]);
}

export function writeChatHistoryTombstone(storage: ChatHistoryStorage, hash: string, now: number): void {
  try {
    const entries = readTombstones(storage).filter((e) => e.hash !== hash);
    entries.push({ hash, at: now });
    writeTombstones(storage, entries);
  } catch {
    // Storage denied: nothing was swept, so the fence is not needed.
  }
}

export function hasChatHistoryTombstone(storage: ChatHistoryStorage, hash: string): boolean {
  return readTombstones(storage).some((e) => e.hash === hash);
}

/** Scope-matched clear on fresh verified owner activation (D8). */
export function clearChatHistoryTombstone(storage: ChatHistoryStorage, hash: string): void {
  try {
    const entries = readTombstones(storage);
    const next = entries.filter((e) => e.hash !== hash);
    if (next.length === entries.length) return;
    if (next.length === 0) storage.removeItem(CHAT_HISTORY_TOMBSTONE_KEY);
    else storage.setItem(CHAT_HISTORY_TOMBSTONE_KEY, JSON.stringify(next));
  } catch {
    // Advisory; activation still proceeds.
  }
}

// ---------------------------------------------------------------------------
// Sweeps (D9). Synchronous; throws on failed verify-after-delete so callers
// surface the existing auth-error retry gate.
// ---------------------------------------------------------------------------

/**
 * Identity-loss reasons that sweep persisted history. Transient/retryable
 * failures (authentication-unavailable, backend-incarnation-*) must never
 * destroy history: "auth loading during reload is not explicit logout".
 */
export function isIdentityLossSweepReason(reason: string | undefined): boolean {
  return reason === "authentication-required" || reason === "principal-replaced" || reason === "signout-started";
}

export interface SweepOptions {
  /**
   * "all": logout/authentication-required — every namespace key (the
   * per-browser oauth2-proxy cookie ends every console session).
   * "restricted": principal replacement — only the outgoing principal's
   * partitions plus expired keys; a newer owner's data is never erased.
   * Deleted keys are tombstoned so un-notified stale tabs cannot resurrect
   * them (D8).
   */
  mode: "all" | "restricted";
  /** Restriction: the outgoing principal's hash segment. */
  principalHash?: string;
  now?: number;
}

/** Clock-skew tolerance: a savedAt further in the future is treated as
 * expired (a tampered future timestamp must not extend retention). */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Reads a namespace key's savedAt. Returns undefined for malformed data
 * (treated as expired), null when the read itself failed, or the timestamp
 * when usable. A savedAt beyond the clock-skew tolerance from `now` is
 * reported as undefined (expired): a tampered future timestamp must not
 * extend the 24h retention (CodeRabbit round 4).
 */
function readSavedAt(storage: ChatHistoryStorage, key: string, now: number): number | undefined | null {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (parsed && typeof parsed === "object" && typeof (parsed as StoredSnapshot).savedAt === "number") {
      const savedAt = (parsed as StoredSnapshot).savedAt;
      if (savedAt > now + CLOCK_SKEW_MS) return undefined;
      return savedAt;
    }
  } catch {
    // Malformed namespace entries are treated as expired and swept.
  }
  return undefined;
}

export function sweepScopedChatHistory(storage: ChatHistoryStorage, options: SweepOptions): void {
  const now = options.now ?? Date.now();
  const doomed: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (!key || !key.startsWith(CHAT_HISTORY_PREFIX)) continue;
    if (options.mode === "restricted") {
      const segment = principalSegmentOf(key);
      if (segment !== undefined && segment !== options.principalHash) {
        const savedAt = readSavedAt(storage, key, now);
        if (savedAt === null) continue; // unreadable: never delete what we cannot read
        if (savedAt !== undefined && now - savedAt < CHAT_HISTORY_TTL_MS) continue; // newer owner's data
      }
    }
    doomed.push(key);
  }
  if (doomed.length === 0) return;
  // Fence first (CodeRabbit review): if the tombstone cannot be stored, fail
  // before deleting anything — deletion without a fence lets a remote tab
  // re-persist the scope after cleanup reports success. Partial failures
  // keep the full fence set across retries because every doomed key is
  // fenced before the first deletion.
  try {
    writeTombstonesStrict(storage, doomed.map((key) => ({ hash: key, at: now })));
  } catch (error) {
    // Quota recovery (CodeRabbit review): a full origin cannot make room
    // for the fence while the doomed snapshots still occupy it. The data is
    // already condemned by the identity-loss intent, so delete first to
    // free the space, then re-attempt the fence. Only quota errors take
    // this path — a security denial still fails the sweep without deleting
    // (deletion without a fence lets remote tabs re-persist the scope).
    const isQuota = error instanceof DOMException && (error.name === "QuotaExceededError" || error.code === 22);
    if (!isQuota) throw new Error("chat history sweep failed", { cause: error });
    try {
      for (const key of doomed) storage.removeItem(key);
      writeTombstonesStrict(storage, doomed.map((key) => ({ hash: key, at: now })));
    } catch {
      throw new Error("chat history sweep failed");
    }
  }
  try {
    for (const key of doomed) storage.removeItem(key);
  } catch {
    throw new Error("chat history sweep failed");
  }
  for (const key of doomed) {
    try {
      if (storage.getItem(key) !== null) throw new Error("chat history sweep failed");
    } catch {
      // A denied verify-read cannot prove deletion: fail the sweep.
      throw new Error("chat history sweep failed");
    }
  }
}

/** Mount-time sweep: every namespace key past the TTL, any principal (D9). */
export function sweepExpiredChatHistory(storage: ChatHistoryStorage, now: number = Date.now()): void {
  const doomed: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (!key || !key.startsWith(CHAT_HISTORY_PREFIX)) continue;
    const savedAt = readSavedAt(storage, key, now);
    if (savedAt === null) continue; // unreadable: never delete what we cannot read
    if (savedAt === undefined || now - savedAt >= CHAT_HISTORY_TTL_MS) doomed.push(key);
  }
  if (doomed.length === 0) return;
  // Fence before delete: an expired old-session store that is still open
  // must not be able to re-save its deleted key.
  try {
    writeTombstonesStrict(storage, doomed.map((key) => ({ hash: key, at: now })));
  } catch {
    return; // best-effort mount sweep; fencing failure leaves data to TTL
  }
  for (const key of doomed) storage.removeItem(key);
}

/**
 * Stale-partition sweep for the same source+principal with an older
 * authSession (run by the successor owner at mount). Tombstones each
 * deleted partition's key — session-level granularity, so the successor's
 * own fresh key is never fenced — blocking an un-notified stale tab of the
 * same principal from refreshing a dead partition (D8/D9).
 */
export function sweepStalePartitions(storage: ChatHistoryStorage, keys: ChatHistoryKeys, now: number = Date.now()): void {
  const ownSegment = `${CHAT_HISTORY_PREFIX}${keys.tombstone}:`;
  const doomed: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (!key || !key.startsWith(ownSegment) || key === keys.snapshot) continue;
    doomed.push(key);
  }
  if (doomed.length === 0) return;
  // Fence before delete (CodeRabbit review): the deleted partitions stay
  // fenced even if a later deletion fails.
  writeTombstonesStrict(storage, doomed.map((key) => ({ hash: key, at: now })));
  for (const key of doomed) storage.removeItem(key);
}

// ---------------------------------------------------------------------------
// Per-owner store (D5). Created by the provider after eager key derivation;
// every method re-checks the epoch so a closed cycle can never write.
// ---------------------------------------------------------------------------

export interface ChatHistorySaveInput {
  conversationId: string;
  messages: ChatMessage[];
  draft: string;
  phase: ChatMessage["phase"] | undefined;
  /**
   * #340 M-6: the abandonment-cancellation record. `undefined` carries
   * forward the record currently stored for the SAME conversation (the
   * #167 automatic saves omit it); an explicit array — even empty — sets
   * or clears it, so a cleared conversation keeps its fresh start.
   */
  abandonmentCancelledRrIds?: readonly string[];
}

export interface ChatHistoryStore {
  load(): RestoredChatHistory | null;
  save(input: ChatHistorySaveInput): boolean;
  /**
   * #340 M-6: records that rr_id's investigation had a cancellation
   * requested on abandonment, appending `abandonmentCancelledRrIds` to the
   * currently stored snapshot — but only that SAME conversation's snapshot
   * (a failed clear or a second tab's foreign snapshot is never amended;
   * same guard as the save-time carry-forward). Called from the unload
   * handler (after the draft-flush save when that ran first), so it
   * re-reads the store's own storage, refuses when closed or tombstoned,
   * bounds the serialized size, and refreshes savedAt — the same write
   * discipline as save() (with one exception: a storage-denial,
   * unparsable, oversized, or foreign-conversation read returns false
   * WITHOUT degrade(), because the unload context cannot usefully notify
   * and the next live save()/load() degrades). Best-effort: returns false
   * without throwing.
   */
  recordAbandonmentCancelled(rrId: string, conversationId: string): boolean;
  /** False when storage denied the removal (callers must not report a
   * successful reset). */
  clearConversationSnapshot(): boolean;
  /** Fences this instance: post-close reads/writes are refused (D5). */
  close(): void;
  /** Re-opens after StrictMode's simulated cleanup remounts the effect. */
  reopen(): void;
  isClosed(): boolean;
}

export function createChatHistoryStore(options: {
  keys: ChatHistoryKeys;
  storage?: ChatHistoryStorage;
  now?: () => number;
  /** One-time notification when persistence degrades (denial/quota). */
  onDegrade?: () => void;
}): ChatHistoryStore {
  const { keys, now = Date.now, onDegrade } = options;
  const storage: ChatHistoryStorage = options.storage ?? localStorage;
  let closed = false;
  let degradedNotified = false;

  const degrade = () => {
    if (!degradedNotified) {
      degradedNotified = true;
      onDegrade?.();
    }
  };

  /**
   * #340 M-6 carry-forward read for save(): the abandonment-cancellation
   * record stored for THIS conversation, or undefined when there is nothing
   * to carry (absent snapshot, oversized/unparsable raw, foreign
   * conversationId, empty or malformed record). Best-effort by design: it
   * must never throw, degrade, or fail the save that called it.
   */
  const carriedAbandonmentCancelledRrIds = (conversationId: string): readonly string[] | undefined => {
    try {
      const raw = storage.getItem(keys.snapshot);
      if (raw === null) return undefined;
      if (BufferLike.byteLength(raw) > CHAT_HISTORY_MAX_BYTES) return undefined;
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
      const snapshot = parsed as StoredSnapshot;
      // Same-conversation guard: a failed clear (denied removal) or a second
      // tab's snapshot must not bleed a marker into this conversation's save.
      if (snapshot.version !== CHAT_HISTORY_VERSION || snapshot.conversationId !== conversationId) return undefined;
      const wire = snapshot.abandonmentCancelledRrIds;
      if (!Array.isArray(wire)) return undefined;
      const ids = wire.filter((id): id is string => typeof id === "string");
      return ids.length > 0 ? ids : undefined;
    } catch {
      return undefined;
    }
  };

  const load = (): RestoredChatHistory | null => {
    if (closed) return null;
    let raw: string | null;
    try {
      raw = storage.getItem(keys.snapshot);
    } catch {
      degrade();
      return null;
    }
    if (raw === null) return null;
    // Restore-side limits (CodeRabbit review): an oversized payload is
    // rejected before parsing; a snapshot with more messages than the save
    // cap is trimmed to the newest window.
    if (BufferLike.byteLength(raw) > CHAT_HISTORY_MAX_BYTES) {
      try { storage.removeItem(keys.snapshot); } catch { /* denied */ }
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      try { storage.removeItem(keys.snapshot); } catch { /* denied */ }
      return null;
    }
    const snapshot = parsed as StoredSnapshot;
    if (
      snapshot === null || typeof snapshot !== "object" ||
      snapshot.version !== CHAT_HISTORY_VERSION ||
      typeof snapshot.conversationId !== "string" || !UUID_V4.test(snapshot.conversationId) ||
      typeof snapshot.savedAt !== "number" || !Number.isFinite(snapshot.savedAt) ||
      !Array.isArray(snapshot.messages) || !snapshot.messages.every(isHistorySnapshotMessage) ||
      typeof snapshot.draft !== "string" ||
      (snapshot.phase !== null && !(typeof snapshot.phase === "string" && PHASES.has(snapshot.phase))) ||
      typeof snapshot.interruptedAtSave !== "boolean"
    ) {
      // Fail closed: malformed/out-of-scope data is deleted, never displayed.
      try { storage.removeItem(keys.snapshot); } catch { /* denied */ }
      return null;
    }
    if (now() - snapshot.savedAt >= CHAT_HISTORY_TTL_MS || snapshot.savedAt > now() + CLOCK_SKEW_MS) {
      // Expired, or a tampered future timestamp attempting to extend
      // retention (CodeRabbit round 4): reject and delete either way.
      try { storage.removeItem(keys.snapshot); } catch { /* denied */ }
      return null;
    }
    if (hasChatHistoryTombstone(storage, keys.snapshot)) return null;
    // D7 restore-side rejection runs BEFORE the retention trim: a
    // decision-critical field hidden on an old message (outside the newest
    // 200-message window) still rejects the whole snapshot.
    for (const message of snapshot.messages) {
      if (!projectRestoredMessage(message)) {
        try { storage.removeItem(keys.snapshot); } catch { /* denied */ }
        return null;
      }
    }
    let restoredMessages = snapshot.messages;
    if (restoredMessages.length > CHAT_HISTORY_MAX_MESSAGES) {
      restoredMessages = restoredMessages.slice(-CHAT_HISTORY_MAX_MESSAGES);
    }
    // D7 restore-side projection: drop unknown fields; reject (fail closed)
    // any message carrying decision-critical content.
    const projected: HistorySnapshotMessage[] = [];
    for (const message of restoredMessages) {
      const view = projectRestoredMessage(message);
      if (!view) {
        try { storage.removeItem(keys.snapshot); } catch { /* denied */ }
        return null;
      }
      projected.push(view);
    }
    const restoredRrIds = new Set<string>();
    for (const message of projected) {
      if (message.rrId) restoredRrIds.add(message.rrId);
      if (message.rca?.rrId) restoredRrIds.add(message.rca.rrId);
    }
    // #340 M-6: the abandonment-cancellation record. Malformed content is
    // ignored (never fatal — see StoredSnapshot.abandonmentCancelledRrIds).
    const cancelledWire = snapshot.abandonmentCancelledRrIds;
    const abandonmentCancelledRrIds = Array.isArray(cancelledWire)
      ? cancelledWire.filter((id): id is string => typeof id === "string")
      : [];
    return {
      conversationId: snapshot.conversationId,
      messages: projected,
      draft: snapshot.draft,
      phase: snapshot.phase ?? undefined,
      interruptedAtSave: snapshot.interruptedAtSave,
      restoredRrIds,
      abandonmentCancelledRrIds,
    };
  };

  const save = (input: ChatHistorySaveInput): boolean => {
    if (closed) return false;
    if (hasChatHistoryTombstone(storage, keys.snapshot)) {
      closed = true;
      return false;
    }
    const interruptedAtSave = input.messages.some((m) => m.isStreaming === true);
    let messages = input.messages.slice(-CHAT_HISTORY_MAX_MESSAGES).map(toSnapshotMessage);
    let draft = input.draft;
    // #340 M-6 (CodeRabbit final pass): the #167 automatic saves
    // (useChatWithSession's message-change effect) omit the marker, so an
    // OMITTED input carries forward the currently stored record — but only
    // for the SAME conversation, and best-effort: an absent, unparsable,
    // oversized, or foreign-conversation stored value preserves nothing and
    // never fails or degrades the save. An EXPLICIT array (even empty) sets
    // or clears the record, which is how a cleared conversation keeps its
    // fresh start. Resolved ONCE here so the size-cap re-serialization
    // loops below serialize a stable field.
    let abandonmentCancelledRrIds: readonly string[] | undefined = input.abandonmentCancelledRrIds;
    if (abandonmentCancelledRrIds === undefined) {
      abandonmentCancelledRrIds = carriedAbandonmentCancelledRrIds(input.conversationId);
    }
    const serialize = (): string => JSON.stringify({
      version: CHAT_HISTORY_VERSION,
      conversationId: input.conversationId,
      savedAt: now(),
      messages,
      draft,
      phase: input.phase ?? null,
      interruptedAtSave,
      ...(abandonmentCancelledRrIds && abandonmentCancelledRrIds.length > 0
        ? { abandonmentCancelledRrIds }
        : {}),
    } satisfies StoredSnapshot);
    try {
      let serialized = serialize();
      // Size cap, in eviction-preference order (CodeRabbit round 4): shorten
      // the draft first (an oversized draft must not evict history that
      // would fit beside a shortened draft), then trim oldest messages, then
      // truncate a single oversized message's text (with an explicit marker)
      // rather than dropping persistence for the live save.
      const DRAFT_MARKER = "…[draft truncated]";
      while (BufferLike.byteLength(serialized) > CHAT_HISTORY_MAX_BYTES && draft.length > DRAFT_MARKER.length) {
        draft = draft.slice(0, Math.max(0, Math.floor((draft.length - DRAFT_MARKER.length) / 2))) + DRAFT_MARKER;
        serialized = serialize();
      }
      while (BufferLike.byteLength(serialized) > CHAT_HISTORY_MAX_BYTES && messages.length > 1) {
        messages = messages.slice(1);
        serialized = serialize();
      }
      if (BufferLike.byteLength(serialized) > CHAT_HISTORY_MAX_BYTES && messages.length === 1) {
        const TRUNCATION_MARKER = "\n\n[message truncated to fit browser storage limits]";
        let text = messages[0].text;
        // Each step strictly shortens the message (halve the content minus
        // the marker so the marker cannot stall the loop at a fixed point).
        while (BufferLike.byteLength(serialized) > CHAT_HISTORY_MAX_BYTES && text.length > TRUNCATION_MARKER.length) {
          text = text.slice(0, Math.max(0, Math.floor((text.length - TRUNCATION_MARKER.length) / 2))) + TRUNCATION_MARKER;
          messages = [{ ...messages[0], text }];
          serialized = serialize();
        }
      }
      if (BufferLike.byteLength(serialized) > CHAT_HISTORY_MAX_BYTES) {
        // Still oversized after bounding: do not write an invalid snapshot.
        degrade();
        return false;
      }
      storage.setItem(keys.snapshot, serialized);
      // Post-write fence re-check (CodeRabbit review): a cross-tab sweep may
      // have fenced this key between the pre-write check and the setItem.
      // If so, remove the write and close so this store can never resurrect
      // a swept scope.
      if (hasChatHistoryTombstone(storage, keys.snapshot)) {
        try { storage.removeItem(keys.snapshot); } catch { /* denied */ }
        closed = true;
        return false;
      }
      return true;
    } catch {
      degrade();
      return false;
    }
  };

  const recordAbandonmentCancelled = (rrId: string, conversationId: string): boolean => {
    if (closed || !rrId || !conversationId) return false;
    if (hasChatHistoryTombstone(storage, keys.snapshot)) {
      closed = true;
      return false;
    }
    try {
      const raw = storage.getItem(keys.snapshot);
      if (raw === null) return false; // nothing to record against
      // Same oversized-raw guard as load(): a tampered multi-megabyte entry
      // under this key must not be parsed and re-serialized synchronously
      // inside the unload handler. No degrade() here — the unload context
      // cannot usefully notify (see the interface doc); the next live
      // save()/load() degrades for its own condition.
      if (BufferLike.byteLength(raw) > CHAT_HISTORY_MAX_BYTES) {
        return false;
      }
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
      const snapshot = parsed as StoredSnapshot & { abandonmentCancelledRrIds?: unknown };
      // Identity guard: only the store's own shape is amended, and only the
      // SAME conversation's snapshot — a failed clear (denied removal) or a
      // second tab's snapshot must never receive this conversation's marker
      // (same guard as carriedAbandonmentCancelledRrIds; OCR review).
      if (
        snapshot.version !== CHAT_HISTORY_VERSION ||
        typeof snapshot.conversationId !== "string" ||
        snapshot.conversationId !== conversationId
      ) return false;
      const existing = Array.isArray(snapshot.abandonmentCancelledRrIds)
        ? snapshot.abandonmentCancelledRrIds.filter((id): id is string => typeof id === "string")
        : [];
      if (existing.includes(rrId)) return true;
      snapshot.abandonmentCancelledRrIds = [...existing, rrId];
      // The record counts as a save: refresh savedAt so the marker cannot
      // ride an expiring timestamp, and bound the serialized size.
      snapshot.savedAt = now();
      const serialized = JSON.stringify(parsed);
      if (BufferLike.byteLength(serialized) > CHAT_HISTORY_MAX_BYTES) {
        // No degrade() on the unload path (OCR review): the host callback
        // has no observable effect during teardown and its latch would
        // suppress the notification a later live save()/load() issues.
        return false;
      }
      storage.setItem(keys.snapshot, serialized);
      // Post-write fence re-check, same as save().
      if (hasChatHistoryTombstone(storage, keys.snapshot)) {
        try { storage.removeItem(keys.snapshot); } catch { /* denied */ }
        closed = true;
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  /** Deletes the conversation snapshot; false when storage denied the
   * removal (the caller must not report a successful reset). */
  const clearConversationSnapshot = (): boolean => {
    if (closed) return false;
    try {
      storage.removeItem(keys.snapshot);
      return true;
    } catch {
      degrade();
      return false;
    }
  };

  return {
    load,
    save,
    recordAbandonmentCancelled,
    clearConversationSnapshot,
    close() { closed = true; },
    reopen() { closed = false; },
    isClosed: () => closed,
  };
}

// Node/browser byte-length without importing node:buffer.
const BufferLike = {
  byteLength(value: string): number {
    return new TextEncoder().encode(value).length;
  },
};
