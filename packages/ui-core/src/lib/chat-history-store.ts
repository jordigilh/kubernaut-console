import type { ChatMessage } from "../hooks/useChat";
import { isApprovalRefMarker } from "./approval-ref";
import { generateConversationId } from "./investigation-pane-registry";
import type { ChatStorage } from "./session-state";
// #402: the canonical RFC3339 timestamp shape (gate round: this was the
// codebase's eighth verbatim copy of the pattern; the sibling-file
// consolidation is #424-class family debt).
import { compareRFC3339, isValidRFC3339Timestamp } from "./rfc3339";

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
// CodeRabbit review 6374708954 (round 15, A1): drawers live under their OWN
// prefix so the merge-base console — whose sweeps match every
// `kubernaut-console-history-v1:` key of the principal — can never fence or
// delete a drawer (rollback data loss). Legacy v1 keys remain in the
// namespace ONLY as pre-upgrade leftovers; every sweep enumerates BOTH
// prefixes (legacy entries are swept as normal namespace members per
// ADR-014's migration boundary).
export const CHAT_HISTORY_DRAWER_PREFIX = "kubernaut-console-history-v2:"; // pre-commit:allow-sensitive (storage key name)
export const CHAT_HISTORY_TOMBSTONE_KEY = "kubernaut-console-history-logout"; // pre-commit:allow-sensitive (storage key name)

export const CHAT_HISTORY_VERSION = 1;
export const CHAT_HISTORY_MAX_MESSAGES = 200;
/**
 * The checkpoint value for a gap whose lower bound is UNKNOWN: a
 * pre-change (legacy, floor-less) walk that ended truncated left un-walked
 * pages below whose times are unbounded — no `after` floor exists to bound
 * them. Converts on the FIRST computed bridge floor (any floor may exclude
 * the interval). Distinct from every RFC3339 value by construction.
 */
export const CAPPED_GAP_FLOOR_UNBOUNDED = "unbounded";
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

export interface ChatHistoryScopeKeys {
  /** Tombstone scope hash: sha256(json([source, principal])). */
  tombstone: string;
  /**
   * This session's drawer segment (ADR-014 §2, round 15 A1):
   * `${CHAT_HISTORY_DRAWER_PREFIX}${tombstone}:${sessionHash}:` — every
   * conversation drawer of this {source, principal, session} scope starts
   * with it. The legacy pre-drawer snapshot key lacks the trailing
   * conversation segment and never matches it; the drawer prefix is
   * deliberately a namespace older readers cannot enumerate, so a rolled
   * back console cannot sweep new drawers.
   */
  drawerPrefix: string;
}

export interface ChatHistoryKeys extends ChatHistoryScopeKeys {
  /**
   * Drawer key for ONE conversation (ADR-014 §2):
   * `${drawerPrefix}${conversationHash}` where
   * `conversationHash = sha256(json([source, principal, session, conversationId]))`.
   * The {source, principal} tombstone segment still governs ownership and
   * the sign-out wipe; the session segment + conversation id choose the drawer.
   */
  snapshot: string;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Eagerly derives the scope's drawer segment. Returns null when
 * crypto.subtle is unavailable (non-secure context) or the digest fails —
 * callers must then take the storage-denied page-memory degradation path
 * (fail closed).
 */
export async function deriveChatHistoryScopeKeys(scope: ChatHistoryScope): Promise<ChatHistoryScopeKeys | null> {
  try {
    const encoder = new TextEncoder();
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return null;
    const [principalHash, sessionHash] = await Promise.all([
      subtle.digest("SHA-256", encoder.encode(JSON.stringify([scope.source, scope.principal]))),
      subtle.digest("SHA-256", encoder.encode(JSON.stringify([scope.source, scope.principal, scope.session]))),
    ]);
    const tombstone = toHex(principalHash);
    return { tombstone, drawerPrefix: `${CHAT_HISTORY_DRAWER_PREFIX}${tombstone}:${toHex(sessionHash)}:` };
  } catch {
    return null;
  }
}

/**
 * Derives the full keys for ONE conversation drawer (ADR-014 §2). The
 * conversation hash extends the same digest discipline by one segment, so
 * concurrent live chats write separate drawers and never race one snapshot.
 */
export async function deriveChatHistoryKeys(scope: ChatHistoryScope, conversationId: string): Promise<ChatHistoryKeys | null> {
  const scopeKeys = await deriveChatHistoryScopeKeys(scope);
  if (!scopeKeys) return null;
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return null;
    const conversationHash = await subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify([scope.source, scope.principal, scope.session, conversationId])),
    );
    return { ...scopeKeys, snapshot: `${scopeKeys.drawerPrefix}${toHex(conversationHash)}` };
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

/**
 * A history-namespace key: legacy v1 (pre-upgrade leftovers) or a v2
 * drawer/sentinel key. Sweeps enumerate BOTH prefixes (round 15 A1): legacy
 * entries are swept as normal namespace members (ADR-014 migration
 * boundary), drawers under their own prefix.
 */
function isHistoryNamespaceKey(key: string): boolean {
  return key.startsWith(CHAT_HISTORY_PREFIX) || key.startsWith(CHAT_HISTORY_DRAWER_PREFIX);
}

/** A namespace key is `<prefix><principalHash>:<sessionHash>` (any prefix). */
function principalSegmentOf(key: string): string | undefined {
  const rest = key.startsWith(CHAT_HISTORY_PREFIX)
    ? key.slice(CHAT_HISTORY_PREFIX.length)
    : key.startsWith(CHAT_HISTORY_DRAWER_PREFIX)
      ? key.slice(CHAT_HISTORY_DRAWER_PREFIX.length)
      : undefined;
  if (rest === undefined) return undefined;
  const idx = rest.indexOf(":");
  if (idx <= 0) return undefined;
  return rest.slice(0, idx);
}

// ---------------------------------------------------------------------------
// Snapshot validation (fail closed: D6/D7 — malformed or out-of-scope data
// must never be displayed as another owner's history).
// ---------------------------------------------------------------------------

export type HistorySnapshotMessage = Pick<ChatMessage, "id" | "role" | "text" | "timestamp"> & Partial<
  Pick<ChatMessage, "phase" | "alertName" | "namespace" | "resource" | "clusterId" | "rrId" | "recoverySignal" | "rca" | "approvalRef" | "serverMessageId" | "serverTime" | "resyncMarker">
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
  // The approval reference marker survives restore
  // (validated above; inert, candidate-only content). Explicit {ref, source}
  // projection (D7, mirrors projectRca): extra keys on a tampered snapshot
  // marker never reach the restored message.
  if (value.approvalRef !== undefined) out.approvalRef = { ref: value.approvalRef.ref, source: value.approvalRef.source };
  // #402 (D4/D5): bridge identity + server time + the resync marker survive
  // save and restore — the allowlist exists precisely so these are not
  // stripped at rest (adversarial-loop round-1 finding 2).
  if (value.serverMessageId !== undefined) out.serverMessageId = value.serverMessageId;
  if (value.serverTime !== undefined) out.serverTime = value.serverTime;
  if (value.resyncMarker === true) out.resyncMarker = true;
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
  // The approval reference marker — validated, non-actionable (a
  // tampered marker can only influence inert transcript text; it backs no
  // link or action without live verification against the approvals read).
  if (m.approvalRef !== undefined && !isApprovalRefMarker(m.approvalRef)) return false;
  // #402: bridge fields validate strictly — a wrong-typed identity must
  // reject the message (and therefore the snapshot), never flow into the
  // exact-key stitching; the marker is true-only (and saves copy TRUE only,
  // keeping save/load symmetric); empty strings are rejected to match the
  // stream and adapter's non-empty requirement; serverTime must parse as a
  // finite timestamp (a tampered non-timestamp value must not silently
  // become a floor candidate).
  // TRIM-gated id (gate round: a whitespace-only id is an unkeyable blank —
  // the same predicate isCompleteBridgePair enforces, kept in lockstep).
  if (m.serverMessageId !== undefined && (typeof m.serverMessageId !== "string" || m.serverMessageId.trim().length === 0)) return false;
  // serverTime must be a full RFC3339 timestamp — the SAME shape and parse
  // the bridge-pair predicate enforces, INLINED here (gate round: delegating
  // through isCompleteBridgePair with a synthetic id coupled this
  // single-field check to the id's semantics).
  if (m.serverTime !== undefined && (typeof m.serverTime !== "string" || !isValidRFC3339Timestamp(m.serverTime))) return false;
  if (m.resyncMarker !== undefined && m.resyncMarker !== true) return false;
  return true;
}

export interface RestoredChatHistory {
  conversationId: string;
  /**
   * #392 CodeRabbit round-3 (r4994311326): the VALIDATED snapshot's
   * savedAt — the read-time value, not a discovery-time one. Consumers
   * ranking candidates across concurrent rewrites must rank on THIS (the
   * messages and the timestamp describe the same bytes).
   */
  savedAt: number;
  messages: HistorySnapshotMessage[];
  draft: string;
  phase: ChatMessage["phase"] | undefined;
  interruptedAtSave: boolean;
  /** rrIds present only in restored (not live-observed) content — D10. */
  restoredRrIds: Set<string>;
  /**
   * #402 (D5): "bridge" when the PROJECTED messages carry ≥1 COMPLETE bridge
   * pair (non-empty serverMessageId + RFC3339 serverTime — exact-key
   * stitching mode with a floor) and the raw snapshot carried the stamp;
   * undefined on pre-#402 snapshots, pair-less saves, and over-trimmed
   * restores (pre-change labeled recorded append).
   */
  stitchingProvenance?: "bridge";
  /**
   * Set when recorded progress was permanently lost: a truncated resync
   * that left a gap the floor can no longer reach, a save-time eviction of
   * a COMPLETE bridge pair (byte-trim or count-cap trim — store-atomic
   * persist), a read-side count-cap trim of a legacy/foreign/tampered
   * snapshot that evicted a COMPLETE pair (projection-derived — the stored
   * bytes keep their own marker state; persistence rides the hook's
   * seed-diff into the next save), or a capped gap a later floor passed
   * (the checkpoint convert). The incomplete-history note renders from
   * this across remounts, independent of the latest read's completeness.
   */
  historyIncomplete?: true;
  /**
   * #510 (D6): the STORED marker at load time — the pre-OR value the
   * projection read from the snapshot's own bytes. The hook's dirty-omit
   * seed uses this instead of a second storage read: the seed is then
   * race-free by construction (a peer write between load and mount cannot
   * make the seed disagree with the restored view's own source bytes —
   * the omit-carry path reads the fresh bytes at save time and preserves
   * the peer's protection) and costs no render-phase I/O.
   */
  storedHistoryIncomplete: boolean;
  /**
   * The recoverable-gap checkpoint: the earliest time among the tail events
   * the eviction guard's cap WITHHELD (they stay re-fetchable while the
   * read floor does not pass it), or the unbounded sentinel when the gap's
   * lower bound is unknown (a floor-less pre-change walk that ended
   * truncated — the un-walked region converts on the first bridge floor).
   * Sanitized at projection — a non-RFC3339, non-sentinel stored value
   * drops (field-level, like the marker above; never rejects the
   * snapshot).
   */
  cappedGapFloor?: string;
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
  /**
   * #402 (D5, round-2 N2): the stitching-provenance marker — stamped ONLY
   * when the save carries ≥1 COMPLETE bridge pair (serverMessageId AND a
   * parseable serverTime — exact mode needs both the key and the floor), so
   * exact mode always has a floor by construction. Optional and
   * load-compatible: absent on every pre-#402 snapshot, and a wrong-typed
   * or wrong-valued stamp rejects the whole snapshot (it decides the
   * stitching mode — it is not presentation-only).
   */
  stitchingProvenance?: "bridge";
  /**
   * Sticky on saves whose conversation has an unresolved recorded-
   * progress gap (a truncated resync) or a store-observed keyed eviction
   * (byte-cap or count-cap trim); the incomplete-history note renders
   * from it across remounts. Optional and load-compatible: absent on every
   * legacy snapshot; a wrong-typed value rejects the field (presentation-
   * only, never fatal).
   */
  historyIncomplete?: true;
  /**
   * The recoverable-gap checkpoint (earliest withheld event time). Absent
   * on legacy snapshots; a non-RFC3339 stored value drops at projection
   * (field-level fail-open — never rejects the snapshot, never NaN-compares
   * downstream).
   */
  cappedGapFloor?: string;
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
  // Persist the approval reference marker (durable lightweight
  // reference — the transcript's only approval surface). Gated by
  // isApprovalRefMarker like the restore side: a runtime marker that fails
  // validation is DROPPED here, never persisted — an unvalidatable marker
  // at rest would reject the whole snapshot at load. Valid markers get the
  // explicit {ref, source} projection (D7, mirrors the projectRca
  // precedent above): runtime objects can carry extra properties past the
  // validated shape; only approved fields belong at rest.
  if (message.approvalRef !== undefined && isApprovalRefMarker(message.approvalRef)) out.approvalRef = { ref: message.approvalRef.ref, source: message.approvalRef.source };
  // #402 (D4): the bridge pair (serverMessageId + parseable serverTime) is
  // ATOMIC at rest: the id saves only with a usable time, matching the
  // load-side pair cross-check exactly (a lone id — e.g. the stream stamped
  // message_id but no event timestamp yet — is not persisted until paired;
  // without the time it cannot participate in the floor anyway). The marker
  // saves as true ONLY (save/load symmetry). The predicate is the ONE
  // shared isCompleteBridgePair — a value the load side would reject never
  // persists.
  if (isCompleteBridgePair(message)) {
    out.serverMessageId = message.serverMessageId;
    out.serverTime = message.serverTime;
  }
  if (message.resyncMarker === true) out.resyncMarker = true;
  return out;
}

/**
 * #402 (D4/D5): the COMPLETE BRIDGE PAIR predicate — the ONE definition
 * shared by the save side (toSnapshotMessage), the stamping (serialize),
 * the load-side cross-check and the restore-trim re-derivation. A pair is
 * a non-empty string serverMessageId with an RFC3339-shaped serverTime;
 * anything less never persists and never stamps.
 */
function isCompleteBridgePair(message: Pick<ChatMessage, "serverMessageId" | "serverTime">): boolean {
  return (
    // TRIM-gated id (gate round: a whitespace-only id passed the
    // zero-length check — an unkeyable blank masquerading as a key).
    // The id is stored RAW (gate round: a PADDED but non-blank id like
    // " mid-1 " is ACCEPTED and kept byte-for-byte — the stream stamp,
    // the resync event key and the stored copy must key-match exactly or
    // adoption and dedupe miss; the trim GATE tests keyability, it never
    // normalizes identity).
    typeof message.serverMessageId === "string" && message.serverMessageId.trim().length > 0 &&
    // The FULL predicate (CodeRabbit): calendar-invalid but
    // native-parseable dates never form a pair.
    typeof message.serverTime === "string" && isValidRFC3339Timestamp(message.serverTime)
  );
}

/**
 * #402 (D5): the load-side stamping cross-check — pair-atomicity, BOTH
 * halves, both directions. At rest a message carries the COMPLETE pair
 * (non-empty id + parseable time) or NEITHER: the save-side never persists
 * a lone half. Stamped: >=1 pair and every half paired. Unstamped: zero
 * bridge fields of either kind (any lone id OR lone time is tampered —
 * the save could not have written it).
 */
function stampingCrossCheckHolds(stamp: "bridge" | undefined, messages: HistorySnapshotMessage[]): boolean {
  const keyed = messages.filter((message) => message.serverMessageId !== undefined || message.serverTime !== undefined);
  if (stamp === "bridge") {
    return keyed.length > 0 && keyed.every((message) => isCompleteBridgePair(message));
  }
  return keyed.length === 0;
}

/**
 * Floor anchor: the index of the COMPLETE bridge pair carrying the
 * MAXIMUM serverTime as a PARSED INSTANT — normalized milliseconds plus
 * a digit-wise fraction tie-break (the validation gate deliberately
 * admits permissive RFC3339 forms — fractional seconds, numeric
 * offsets, lowercase t/z, space separators — whose raw string order is
 * not chronological; a mixed-format snapshot must never let a
 * string-greater-but-earlier pair steal the exemption, or the true
 * max's eviction orphans keyed events above the surviving floor). Ties
 * at full precision resolve to the LAST in array order, or -1 when no
 * complete pair exists. Computed per trim invocation.
 */
function floorAnchorIndex<T extends Pick<ChatMessage, "serverMessageId" | "serverTime">>(messages: T[]): number {
  let anchor = -1;
  let anchorTime = "";
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (!isCompleteBridgePair(message)) continue;
    if (anchor === -1 || compareRFC3339(message.serverTime!, anchorTime) >= 0) {
      anchor = i;
      anchorTime = message.serverTime!;
    }
  }
  return anchor;
}

/**
 * The COMPLETE-pair count of a message window — one shared counter for the
 * save-side count-trim detection, the byte-trim loop's eviction accounting,
 * and the read-side projection's keyed-loss detection (#510; all three
 * count the same predicate).
 */
function completePairCount<T extends Pick<ChatMessage, "serverMessageId" | "serverTime">>(messages: T[]): number {
  return messages.filter(isCompleteBridgePair).length;
}

/**
 * #493/#510: true when a count-cap trim evicted a COMPLETE bridge pair —
 * the ONE shared keyed-loss predicate for the save-side trim (store-atomic
 * marker persist) and the read-side projection (restored-view marker), so
 * the two detections cannot drift apart.
 */
function countTrimDroppedKeyedPair<T extends Pick<ChatMessage, "serverMessageId" | "serverTime">>(before: T[], after: T[]): boolean {
  return completePairCount(after) < completePairCount(before);
}

/**
 * Count-cap trim in two sweeps, both in array order: SERVER-KEYED messages
 * first — their CONTENT is re-readable through the resync read while it
 * stays newer than the retained floor, which re-derives from whatever
 * survives — keyless browser-only entries only when no
 * keyed message remains to sacrifice. The FLOOR ANCHOR — the complete
 * pair with the MAXIMUM serverTime — is exempt from BOTH sweeps: evicting
 * it orphans keyed events older than the surviving floor (partial loss
 * the degrade ladder does not cover). Degenerate exception: when the cap
 * cannot be met without the anchor, the anchor goes — the degrade path
 * already covers total loss. Shared by the save-side count cap and both
 * restore-side trims so the retained windows cannot diverge.
 */
function trimToCountCap<T extends Pick<ChatMessage, "serverMessageId" | "serverTime">>(messages: T[]): T[] {
  if (messages.length <= CHAT_HISTORY_MAX_MESSAGES) return messages;
  const excess = messages.length - CHAT_HISTORY_MAX_MESSAGES;
  const anchor = floorAnchorIndex(messages);
  const drop = new Set<number>();
  for (let i = 0; i < messages.length && drop.size < excess; i++) {
    if (i !== anchor && isCompleteBridgePair(messages[i]!)) drop.add(i);
  }
  for (let i = 0; i < messages.length && drop.size < excess; i++) {
    if (!drop.has(i) && i !== anchor && !isCompleteBridgePair(messages[i]!)) drop.add(i);
  }
  // Degenerate exception: the cap cannot be met without the anchor.
  if (drop.size < excess && anchor !== -1) drop.add(anchor);
  return messages.filter((_, i) => !drop.has(i));
}

/**
 * One byte-trim eviction step: same preference, per-iteration (the loop's
 * exit is the serialized byte length). The FLOOR ANCHOR — the complete
 * pair with the MAXIMUM serverTime — is never evicted: non-anchor keyed
 * entries go first (oldest in array order), keyless entries only when no
 * non-anchor keyed message remains. Degenerate exception: when the anchor
 * is the only eviction candidate left, it goes — the degrade path already
 * covers total loss.
 */
function evictOneByReplayability<T extends Pick<ChatMessage, "serverMessageId" | "serverTime">>(messages: T[]): T[] {
  const anchor = floorAnchorIndex(messages);
  let drop = -1;
  for (let i = 0; i < messages.length && drop === -1; i++) {
    if (i !== anchor && isCompleteBridgePair(messages[i]!)) drop = i;
  }
  for (let i = 0; i < messages.length && drop === -1; i++) {
    if (i !== anchor && !isCompleteBridgePair(messages[i]!)) drop = i;
  }
  if (drop === -1) drop = anchor === -1 ? 0 : anchor;
  return [...messages.slice(0, drop), ...messages.slice(drop + 1)];
}

/** Halve a message's text with the explicit storage-limit marker (shared by the byte loop and the single-message fallback). The cut backs off a low surrogate so it never splits a pair; text at most marker-length passes through (the bare marker would GROW it). */
function truncateMessageText<T extends { text: string }>(message: T, marker: string): T {
  if (message.text.length <= marker.length) return message;
  let cut = Math.max(0, Math.floor((message.text.length - marker.length) / 2));
  const unit = message.text.charCodeAt(cut);
  if (unit >= 0xdc00 && unit <= 0xdfff) cut = Math.max(0, cut - 1);
  return { ...message, text: message.text.slice(0, cut) + marker };
}

/**
 * CodeRabbit review 6374708954 (round 15, M5) + round 16 R16-15: the
 * snapshot-shape validation load() enforces (version, UUID conversation id,
 * finite savedAt, message array, draft, phase, interruptedAtSave) — shared
 * with discovery so a drawer load() would REJECT can never WIN ranking and
 * then poison the restore with a paneless dock (an older eligible sibling
 * must win instead). Round 16: the DECISION-FIELD rejection
 * (RESTORE_REJECTED_KEYS via projectRestoredMessage) is part of the shared
 * predicate, so a tampered workflowOptions snapshot cannot outrank a
 * restorable sibling either. TTL/skew windows and fence checks stay at
 * their own call sites.
 */
function isLoadableStoredSnapshotShape(parsed: unknown): parsed is StoredSnapshot {
  if (typeof parsed !== "object" || parsed === null) return false;
  const snapshot = parsed as StoredSnapshot;
  return (
    snapshot.version === CHAT_HISTORY_VERSION &&
    typeof snapshot.conversationId === "string" && UUID_V4.test(snapshot.conversationId) &&
    typeof snapshot.savedAt === "number" && Number.isFinite(snapshot.savedAt) &&
    Array.isArray(snapshot.messages) && snapshot.messages.every(isHistorySnapshotMessage) &&
    // Decision-critical content (D7) rejects the whole snapshot — at
    // DISCOVERY time too, not only at load.
    snapshot.messages.every((message) => projectRestoredMessage(message) !== undefined) &&
    typeof snapshot.draft === "string" &&
    (snapshot.phase === null || (typeof snapshot.phase === "string" && PHASES.has(snapshot.phase))) &&
    typeof snapshot.interruptedAtSave === "boolean" &&
    // #402 (D5): the load-side stamping cross-check (store-review finding 4 +
    // gate finding): the FULL pair-atomicity invariant, matching the
    // save-side exactly — a "bridge" stamp requires >=1 COMPLETE bridge pair
    // (id AND parseable serverTime) with every id paired; an UNstamped
    // snapshot carries NO ids at all (the save-side pair-atomicity drops
    // lone ids, so any id without the stamp is tampered). Either mismatch
    // is tampered data that never reaches exact mode.
    (snapshot.stitchingProvenance === undefined || snapshot.stitchingProvenance === "bridge") &&
    stampingCrossCheckHolds(snapshot.stitchingProvenance, snapshot.messages)
  );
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
  const raw = storage.getItem(CHAT_HISTORY_TOMBSTONE_KEY); // throws on denial (fail closed)
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // CodeRabbit review 6374708954 (round 15): malformed fence JSON is
    // treated as ABSENT — consistent with the store's advisory fence reader
    // — so writeTombstonesStrict can overwrite the corrupt blob and the
    // pane-close discard proceeds. Only a denied READ (the getItem above)
    // stays a hard failure: unreadable fences fail closed.
    return [];
  }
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
 * existing fence list with an empty one. Round 15 M4 exception: MALFORMED
 * fence JSON is treated as absent (matching the lenient readers), so a
 * corrupt blob is overwritten instead of bricking every fence write.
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

// ---------------------------------------------------------------------------
// Drawer ownership lease (CodeRabbit review 6374708954, round 15 A2 + round
// 16 R16-3 + round 17 R17-1): a pane-local destructive action (pane close,
// New conversation, rotation cleanup) must not revoke a drawer another tab
// still owns live work against. Every successful drawer write refreshes a
// PER-TAB claim stored in a key the acting tab EXCLUSIVELY owns
// (`${CHAT_HISTORY_OWNERS_KEY}:${drawerKey}:${tabId}`) — there is no shared
// map to read-modify-write, so two tabs interleaving their updates can
// never erase each other's claims (the round-16 shared-map shape lost
// claims to a last-write-wins race). A discard first checks for a
// FRESH PEER claim and — when one exists — skips BOTH
// the delete and the fence (a kept drawer needs no fence; fencing it would
// degrade the peer's store — the exact harm this lease exists to prevent).
// Security sweeps (logout/principal) are intentionally NOT gated: the D8/D9
// wipe outranks leases. Best-effort by design; unreadable claims fail safe
// for the PEER's work (skip the discard) while surfacing the existing
// degradation notice.
// ---------------------------------------------------------------------------

export const CHAT_HISTORY_OWNERS_KEY = "kubernaut-console-history-owners-v1"; // pre-commit:allow-sensitive (storage key name)
/** A claim older than this is stale: no save cadence or throttled heartbeat
 * (background tabs: ≥60s) lands outside the window. */
export const CHAT_HISTORY_OWNER_LEASE_MS = 90 * 1000;

// ---------------------------------------------------------------------------
// Provisional discard fences (CodeRabbit #379 round 1, 4970210677/4970210683):
// a fenced discard's OWN fence is written to a SEPARATE per-drawer
// provisional key — never into the shared tombstone blob — so that
//  - rollback removes ONLY this attempt's key (identity = the `at` value it
//    wrote): an aborted discard can never clear a peer's or a sweep's
//    committed tombstone entry, however concurrently it landed (the
//    `fencedBySelf` shared-blob guard it replaces could);
//  - a peer whose save/load/record hits a LIVE provisional key DEFERS
//    (refused, store stays OPEN, silent) instead of closing on it — if the
//    discard aborts, the peer resumes saving with nothing lost; if it
//    commits, the committed blob entry takes over with the permanent
//    close semantics;
//  - a crashed discard's leftover key is IGNORED once older than the TTL
//    below (plus clock-skew tolerance) and physically collected by the
//    heartbeat prune (bounded staleness — a dead tab cannot brick a live
//    drawer's persistence).
// The provisional window is the discard's synchronous sequence, so the TTL
// only ever bites on a crashed/killed tab. The storage key is per-DRAWER
// (peers read one fixed key — saves never pay an enumeration); the
// per-ATTEMPT identity is the (at, nonce) pair in the value (CodeRabbit
// follow-up on 4970210683): two tabs discarding the same drawer — even in
// the same millisecond — hold distinct registrations, one attempt's
// rollback can never remove the other's, and a value landing between the
// rollback's read and removal is restored. A leaked gate only defers peer
// writes until the TTL/prune covers; a live owner never loses data.
// ---------------------------------------------------------------------------

export const CHAT_HISTORY_PROVISIONAL_PREFIX = "kubernaut-console-history-prov:"; // pre-commit:allow-sensitive (storage key name)
export const CHAT_HISTORY_PROVISIONAL_TTL_MS = CHAT_HISTORY_OWNER_LEASE_MS;

/** The provisional-fence key for one drawer (peers read this one key — no
 * per-save enumeration; the per-attempt identity lives in the VALUE). */
function provisionalFenceKeyOf(drawerKey: string): string {
  return `${CHAT_HISTORY_PROVISIONAL_PREFIX}${drawerKey}`;
}

/**
 * Stamp this attempt's provisional fence. The per-attempt identity is the
 * (at, nonce) pair in the value: two tabs discarding the same drawer in the
 * same millisecond remain distinguishable, so one attempt's rollback can
 * never remove the other's registration (CodeRabbit follow-up on
 * 4970210683). Last-writer-wins on the shared key is deliberate: the gate
 * is binary (defer or not) and each attempt's rollback is a compare-and-
 * delete against its own (at, nonce).
 */
function writeProvisionalFenceStrict(storage: ChatHistoryStorage, drawerKey: string, at: number, nonce: string): void {
  storage.setItem(provisionalFenceKeyOf(drawerKey), JSON.stringify({ at, nonce }));
}

/**
 * Best-effort removal of THIS attempt's provisional fence only
 * ((at, nonce)-identity): a concurrent or later attempt's registration is
 * left in place. If another attempt's value lands between the read and the
 * removal, the removed bytes are RESTORED (best-effort) so the remaining
 * attempt's gate is not lost. A leaked or failed gate self-limits via the
 * TTL (bounded degradation — readers defer until the prune covers).
 */
function clearProvisionalFence(storage: ChatHistoryStorage, drawerKey: string, at: number, nonce: string): void {
  const key = provisionalFenceKeyOf(drawerKey);
  const own = JSON.stringify({ at, nonce });
  try {
    const current = storage.getItem(key);
    if (current === null) return;
    if (current !== own) return; // another attempt's registration: keep it
    storage.removeItem(key);
    // Restore a value another attempt wrote between the read and the
    // removal — its owner still needs the gate.
    const replacement = storage.getItem(key);
    if (replacement !== null && replacement !== own) {
      try { storage.setItem(key, replacement); } catch { /* best-effort */ }
    }
  } catch {
    // Best-effort: the TTL makes a leaked provisional key self-limiting.
  }
}

/**
 * True while a live provisional fence holds the drawer (defer saves/loads,
 * skip discovery candidates). An EXPIRED key is a crashed discard's leftover:
 * ignored here and collected by the heartbeat prune. Malformed content and
 * an UNREADABLE key both fail safe (defer) like every other unverifiable
 * fence. Clock-skew tolerant: a writer whose clock runs behind must not
 * have its live stamp judged expired (and pruned) early.
 */
function provisionalFenceActive(storage: ChatHistoryStorage, drawerKey: string, now: number): boolean {
  try {
    const raw = storage.getItem(provisionalFenceKeyOf(drawerKey));
    if (raw === null) return false;
    const parsed = JSON.parse(raw) as { at?: unknown };
    if (!parsed || typeof parsed.at !== "number") return true; // malformed: fail-safe defer
    return now - parsed.at < CHAT_HISTORY_PROVISIONAL_TTL_MS + CLOCK_SKEW_MS;
  } catch {
    return true; // unreadable: fail-safe defer
  }
}

/**
 * CodeRabbit #391 round 2: the TRI-STATE provisional-fence read. The
 * boolean above is the fail-safe projection for the store's own save/load
 * gates (defer on ANY unverifiable state); the read-only #389 APIs must
 * instead DISTINGUISH a denied read ("unreadable" — the lookup is
 * UNAVAILABLE, CC6.1 fail-closed honesty) from a live or malformed fence
 * ("fenced" — fail-safe skip/defer, the boolean's own semantics).
 */
function readProvisionalFenceState(storage: ChatHistoryStorage, drawerKey: string, now: number): FenceReadState {
  let raw: string | null;
  try {
    raw = storage.getItem(provisionalFenceKeyOf(drawerKey));
  } catch {
    return "unreadable";
  }
  if (raw === null) return "unfenced";
  try {
    const parsed = JSON.parse(raw) as { at?: unknown };
    if (!parsed || typeof parsed.at !== "number") return "fenced"; // malformed: fail-safe defer
    return now - parsed.at < CHAT_HISTORY_PROVISIONAL_TTL_MS + CLOCK_SKEW_MS ? "fenced" : "unfenced";
  } catch {
    return "fenced"; // malformed: fail-safe defer
  }
}

/**
 * Heartbeat-ridden collection of expired/malformed provisional keys
 * (bounded cadence; saves never pay an enumeration). Collect-then-remove —
 * never mutates during the index enumeration. Uses the SAME skew-tolerant
 * expiry predicate as provisionalFenceActive so a live in-flight fence can
 * never be pruned by a tab whose clock runs ahead.
 */
function pruneProvisionalFences(storage: ChatHistoryStorage, now: number): void {
  try {
    const doomed: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key || !key.startsWith(CHAT_HISTORY_PROVISIONAL_PREFIX)) continue;
      let expired = false;
      try {
        const parsed = JSON.parse(String(storage.getItem(key))) as { at?: unknown };
        // Malformed content: collect immediately (a torn/tampered stamp
        // must not defer peers forever — it fails safe while present, and
        // the prune replaces it with nothing).
        expired = !parsed || typeof parsed.at !== "number" || now - parsed.at >= CHAT_HISTORY_PROVISIONAL_TTL_MS + CLOCK_SKEW_MS;
      } catch {
        expired = true; // unparseable: expired garbage
      }
      if (expired) doomed.push(key);
    }
    for (const key of doomed) {
      try { storage.removeItem(key); } catch { /* best-effort */ }
    }
  } catch {
    // Enumeration denied: pruning is best-effort; readers already ignore
    // expired keys.
  }
}


/**
 * Round 17 R17-1 (CodeRabbit): each tab's claim on a drawer lives in a key
 * only that tab writes — a refresh is a single-key setItem and a release a
 * single-key removeItem, eliminating the lost-update race of the former
 * shared map.
 */
/** The exclusive storage key for one tab's claim on one drawer. */
function claimKeyOf(drawerKey: string, tabId: string): string {
  return `${CHAT_HISTORY_OWNERS_KEY}:${drawerKey}:${tabId}`;
}

/** A per-BROWSING-TAB id: stable across provider/store remounts (route
 * changes, Suspense) so a remounted same-tab owner never mistakes its own
 * ≤lease-old claim for a peer's. sessionStorage-denied contexts fall back
 * to an in-memory per-page-load id — degraded mode, data-preserving
 * direction (receipted in review replies).
 *
 * R18-6 (CodeRabbit 4956070415 / architecture review 6383678582 A-4): an
 * opener-created tab INHERITS the opener's sessionStorage, so a bare
 * `kn-dock-tab-id` value is shared by two live pages — both would write ONE
 * claim key and either close could fence+delete the drawer under the other.
 * The identity must be unique per LIVE page AND stable across remounts:
 * the stored entry carries the PAGE-INSTANCE id (minted once per page
 * load), and a stored value is reused ONLY when it validates as this
 * page's own — an inherited, malformed, or foreign entry is never trusted;
 * a fresh crypto-random id is minted (and stored) instead.
 */
const CHAT_HISTORY_TAB_ID_STORAGE_KEY = "kn-dock-tab-id"; // pre-commit:allow-sensitive (storage key name)

/** Minted once per page load (module evaluation) — the page-instance id. */
const pageInstanceId = generateConversationId();

/** Validates a stored tab-id entry as THIS page's own; null otherwise. */
function readOwnTabIdEntry(raw: string): { pageId: string; tabId: string } | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const entry = parsed as { pageId?: unknown; tabId?: unknown };
    if (typeof entry.pageId !== "string" || typeof entry.tabId !== "string") return null;
    if (entry.pageId !== pageInstanceId) return null; // inherited/foreign: not this page's own
    return { pageId: entry.pageId, tabId: entry.tabId };
  } catch {
    return null; // malformed (incl. the legacy bare-UUID format): mint a fresh id
  }
}

export function getChatHistoryTabId(): string {
  try {
    const raw = globalThis.sessionStorage?.getItem(CHAT_HISTORY_TAB_ID_STORAGE_KEY);
    if (raw) {
      const own = readOwnTabIdEntry(raw);
      if (own) return own.tabId; // stable across remounts of THIS page
    }
    const minted = generateConversationId();
    globalThis.sessionStorage?.setItem(
      CHAT_HISTORY_TAB_ID_STORAGE_KEY,
      JSON.stringify({ pageId: pageInstanceId, tabId: minted }),
    );
    return minted;
  } catch {
    return fallbackTabId;
  }
}
const fallbackTabId = generateConversationId();

/**
 * Reads every tab's claim for one drawer. Returns null when enumeration or
 * a read is DENIED (fail-safe skip). Malformed claim VALUES are dropped
 * (garbage collection) — the other claims stay intact.
 */
function readClaimsFor(storage: ChatHistoryStorage, drawerKey: string): Array<{ tabId: string; at: number }> | null {
  const prefix = `${CHAT_HISTORY_OWNERS_KEY}:${drawerKey}:`;
  try {
    const claims: Array<{ tabId: string; at: number }> = [];
    // CodeRabbit 4970210647: malformed claim keys are COLLECTED during the
    // index enumeration and removed AFTER it — an in-loop removeItem shifts
    // later keys past their indices and can skip a LIVE peer claim entirely
    // (three malformed claims ahead of a fresh peer claim let both the first
    // scan and the recheck delete garbage while never reading the peer).
    const malformed: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const tabId = key.slice(prefix.length);
      if (!tabId) continue;
      const raw = storage.getItem(key);
      const at = Number(raw);
      if (raw === null || !Number.isFinite(at)) {
        // Malformed claim VALUE: garbage (localStorage writes are atomic in
        // practice, so a torn value implies tampering — leniency here matches
        // every other storage reader instead of bricking discards).
        malformed.push(key);
        continue;
      }
      claims.push({ tabId, at });
    }
    for (const key of malformed) {
      try { storage.removeItem(key); } catch { /* best-effort */ }
    }
    return claims;
  } catch {
    return null;
  }
}

/**
 * Round 17 R17-1: the single-key MAP format written by earlier commits on
 * this unreleased branch. It never shipped, but if present (a mixed-format
 * window) a discard must not guess: treat it as UNREADABLE — fail-safe for
 * the peer whose claims we cannot interpret.
 */
function legacyOwnersMapPresent(storage: ChatHistoryStorage): boolean {
  try {
    return storage.getItem(CHAT_HISTORY_OWNERS_KEY) !== null;
  } catch {
    return true; // unreadable: fail-safe
  }
}

/**
 * Bounded growth (round 17 R17-1): claims are tiny per-(drawer, tab) keys
 * but nothing else removes them, so the dock HEARTBEAT prunes (bounded
 * cadence, no throttle needed; saves never pay the enumeration). Claims
 * older than the history TTL go; claims whose drawer no longer exists go
 * once stale (a present drawer with a merely lease-stale claim stays until
 * TTL; an absent drawer with a FRESH claim stays — it may be mid-write).
 * Best-effort and silent.
 */
function pruneClaims(storage: ChatHistoryStorage, now: number): void {
  try {
    const candidates: Array<{ key: string; drawerKey: string }> = [];
    const prefix = `${CHAT_HISTORY_OWNERS_KEY}:`;
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      // rest = drawerKey:tabId — the drawer key itself contains colons, so
      // parse from the RIGHT: the last segment is the tab id.
      const separator = rest.lastIndexOf(":");
      if (separator <= 0) { candidates.push({ key, drawerKey: "" }); continue; }
      candidates.push({ key, drawerKey: rest.slice(0, separator) });
    }
    for (const { key, drawerKey } of candidates) {
      // Re-evaluate the FULL prune predicate on the CURRENT value right
      // before removing (finding-1 mitigation): if the claim FRESHENED
      // between the enumeration and now (its owner's heartbeat/save raced
      // us), the fresh value's own evaluation decides — the residual
      // window is one synchronous JS turn, and claims are advisory either
      // way.
      const at = Number(storage.getItem(key));
      if (drawerKey === "" || !Number.isFinite(at)) {
        try { storage.removeItem(key); } catch { /* best-effort */ }
        continue;
      }
      if (now - at >= CHAT_HISTORY_TTL_MS) {
        try { storage.removeItem(key); } catch { /* best-effort */ }
        continue;
      }
      let exists = true;
      try {
        exists = storage.getItem(drawerKey) !== null;
      } catch { /* keep when unverifiable */ }
      if (!exists && now - at >= CHAT_HISTORY_OWNER_LEASE_MS) {
        try { storage.removeItem(key); } catch { /* best-effort */ }
      }
    }
    // The legacy single-key map (mixed-format window): remove it once we
    // can — its claims are unreadable to us and the fail-safe would
    // otherwise block discards forever. A denied removal leaves it (and
    // the fail-safe) in place.
    if (legacyOwnersMapPresent(storage)) {
      try { storage.removeItem(CHAT_HISTORY_OWNERS_KEY); } catch { /* best-effort */ }
    }
  } catch {
    // Enumeration denied: pruning is best-effort.
  }
}

/** Best-effort claim refresh after a successful drawer write — this tab's
 * EXCLUSIVE key only (round 17 R17-1: no shared map, no lost updates). */
function refreshClaim(storage: ChatHistoryStorage, key: string, tabId: string, now: number): void {
  try {
    storage.setItem(claimKeyOf(key, tabId), String(now));
  } catch {
    // Claims are advisory: a denied write never fails the save it follows.
  }
}

/** Best-effort removal of this tab's own claim (every close, discard or
 * skip) — a single-key removeItem; other tabs' claims are untouched. */
function removeOwnClaim(storage: ChatHistoryStorage, key: string, tabId: string): void {
  try {
    storage.removeItem(claimKeyOf(key, tabId));
  } catch {
    // Advisory; staleness covers a denied removal.
  }
}

/** The lease decision for a destructive op against `key`. */
export type DiscardLeaseDecision = "proceed" | "skip-peer" | "skip-unreadable";

function leaseDecision(storage: ChatHistoryStorage, key: string, tabId: string, now: number): DiscardLeaseDecision {
  if (legacyOwnersMapPresent(storage)) return "skip-unreadable";
  const claims = readClaimsFor(storage, key);
  if (claims === null) return "skip-unreadable";
  // R16-3/R17-1: ANY other tab's fresh claim blocks; this tab's own claim
  // never blocks its own close.
  for (const claim of claims) {
    if (claim.tabId === tabId) continue;
    if (now - claim.at < CHAT_HISTORY_OWNER_LEASE_MS) return "skip-peer";
  }
  return "proceed";
}

// ---------------------------------------------------------------------------
// Session-wide D9 fence (CodeRabbit review 6374708954, round 15 M7): the
// strict sign-out/source-change paths must block drawer saves for drawers
// they could NOT enumerate — a peer tab's unsaved drawer whose draft timer
// fires after cleanup. The fence is a SENTINEL key under the drawer prefix
// with exactly two segments (`<drawerPrefix minus trailing colon>`), value
// `{"kind":"session-fence","at":<ms>}`, written STRICTLY (fence-first)
// BEFORE the sweeps so a write failure fails cleanup before any deletion —
// with the round 16 R16-4 quota exception: a full origin reclaims via the
// sweep first, then retries the fence (writeSessionFenceThenSweep).
// Enumeration treatment (per consumer, review-verified):
//  - sweepScopedChatHistory (both modes) and sweepStalePartitions SKIP
//    sentinel keys (no freshness read; a successor session must not remove
//    a live session's save-fence).
//  - sweepExpiredChatHistory hosts the sentinel-TTL branch: expired or
//    malformed sentinels are doomed with the sweep's fail-closed
//    discipline; fresh foreign-session sentinels stay.
//  - removeSessionDrawers DELETES its own session's sentinel (receipted:
//    the per-key D8 tombstones cover re-saves of existing keys; the
//    residual unsaved-draft window is bounded by the successor's mount
//    sweeps and the sentinel's TTL expiry).
//  - discoverMostRecentDrawer never matches it (three-segment drawer keys
//    only); fenceSessionDrawers never matches it (own prefix ends ":").
// ---------------------------------------------------------------------------

/** The sentinel key for a session's drawer prefix. */
export function sessionFenceKeyOf(drawerPrefix: string): string {
  return drawerPrefix.slice(0, -1); // drop the trailing ":"
}

/** Two segments after the drawer prefix = a session-fence sentinel. */
export function isSessionFenceKey(key: string): boolean {
  if (!key.startsWith(CHAT_HISTORY_DRAWER_PREFIX)) return false;
  return key.slice(CHAT_HISTORY_DRAWER_PREFIX.length).split(":").length === 2;
}

/** Strict write (throws on denial): fence BEFORE the sweep deletes. */
export function writeSessionFenceStrict(storage: ChatHistoryStorage, drawerPrefix: string, now: number): void {
  storage.setItem(sessionFenceKeyOf(drawerPrefix), JSON.stringify({ kind: "session-fence", at: now }));
}

/**
 * Round 16 R16-4 + Round 17 R17-2 (CodeRabbit): fence-first cleanup with
 * QUOTA recovery. On a quota error the strict fence write cannot land while
 * the condemned drawers still occupy the space — so the SWEEP runs first
 * (its own quota recovery reclaims the room, exactly as the merge base did),
 * then the fence write retries; a failure of either still throws BEFORE
 * cleanup reports success. NON-quota denials stay fail-closed: the throw
 * propagates without sweeping anything. The sweep closure runs EXACTLY once
 * on the normal path (fence written, then sweep).
 * Round 17 R17-2: after the fence is established on the QUOTA path, the
 * sweep runs a SECOND time — the reclaim sweep executed before the fence
 * existed, so a peer's save landing in that window persisted a drawer the
 * sweep never enumerated; the fence blocks FUTURE saves (and any save
 * racing the second sweep self-removes via its post-write sentinel
 * recheck), so the window's writes are deleted here instead of merely
 * fenced-at-rest by the caller's fenceSessionDrawers.
 */
export function writeSessionFenceThenSweep(
  storage: ChatHistoryStorage,
  drawerPrefix: string,
  now: number,
  runSweep: () => void,
): void {
  try {
    writeSessionFenceStrict(storage, drawerPrefix, now);
  } catch (error) {
    const isQuota = error instanceof DOMException && (error.name === "QuotaExceededError" || error.code === 22);
    if (!isQuota) throw error;
    runSweep(); // reclaim space; a sweep failure throws before any fence claim
    writeSessionFenceStrict(storage, drawerPrefix, now); // still strict
    runSweep(); // remove writes that slipped in before the fence existed
    return;
  }
  runSweep();
}

/** The session-fence read behind the store's save-time block. */
function readSessionFenceState(storage: ChatHistoryStorage, drawerPrefix: string, now: number): FenceReadState {
  return readSessionFenceStateAtKey(storage, sessionFenceKeyOf(drawerPrefix), now);
}

/**
 * Sentinel read by its exact STORAGE key — restoreSnapshot uses this with the
 * captured key's own session sentinel (a captured drawer key
 * `<prefix>:<conversationHash>` carries its session segment: the sentinel is
 * the key minus its trailing conversation segment).
 */
function readSessionFenceStateAtKey(storage: ChatHistoryStorage, sentinelKey: string, now: number): FenceReadState {
  let raw: string | null;
  try {
    raw = storage.getItem(sentinelKey);
  } catch {
    return "unreadable";
  }
  if (raw === null) return "unfenced";
  try {
    const parsed = JSON.parse(raw) as { kind?: unknown; at?: unknown };
    if (parsed && typeof parsed === "object" && parsed.kind === "session-fence" && typeof parsed.at === "number") {
      // Fresh within the history TTL and skew-bounded: the session was
      // swept and this store must not re-persist into it.
      if (now - parsed.at < CHAT_HISTORY_TTL_MS && parsed.at <= now + CLOCK_SKEW_MS) return "fenced";
    }
  } catch {
    // Malformed sentinel content: lenient, same as the fence reader.
  }
  return "unfenced";
}

/** Sentinel-expiry read for sweepExpiredChatHistory's TTL branch. */
function sessionFenceExpired(storage: ChatHistoryStorage, key: string, now: number): boolean | null {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null; // unreadable: never delete what we cannot read
  }
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { kind?: unknown; at?: unknown };
    if (parsed && typeof parsed === "object" && parsed.kind === "session-fence" && typeof parsed.at === "number") {
      return now - parsed.at >= CHAT_HISTORY_TTL_MS || parsed.at > now + CLOCK_SKEW_MS;
    }
  } catch {
    // Malformed sentinel: expired garbage, doomed.
  }
  return true;
}

export function hasChatHistoryTombstone(storage: ChatHistoryStorage, hash: string): boolean {
  return readTombstones(storage).some((e) => e.hash === hash);
}

/**
 * CodeRabbit #360 round 3 (fence fail-closed): the DECISION sites —
 * discovery, load, save, and the abandonment record — must treat a fence
 * they cannot READ as present. `hasChatHistoryTombstone` is advisory (a
 * denied read parses as "no fence"), which would let a drawer whose fence
 * was written by another tab (or whose fence list is unreadable) restore,
 * resurrecting a discarded conversation. Absent or malformed content stays
 * lenient (tampered entries are ignored, matching every other reader).
 */
export type FenceReadState = "unfenced" | "fenced" | "unreadable";

/**
 * Round 5 (r4938944064): the tri-state read behind the boolean — the store
 * sites need to DISTINGUISH an unreadable fence (fail closed AND notify via
 * degrade(): persistence is unavailable, never silently) from a real
 * tombstone (fail closed silently — an intentional discard is not
 * degradation). Malformed content stays lenient/unfenced.
 */
function readFenceState(storage: ChatHistoryStorage, hash: string): FenceReadState {
  let raw: string | null;
  try {
    raw = storage.getItem(CHAT_HISTORY_TOMBSTONE_KEY);
  } catch {
    return "unreadable";
  }
  if (!raw) return "unfenced";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return "unfenced";
    return parsed.some(
      (e): e is TombstoneEntry =>
        !!e && typeof e === "object" &&
        typeof (e as TombstoneEntry).hash === "string" &&
        typeof (e as TombstoneEntry).at === "number" &&
        (e as TombstoneEntry).hash === hash,
    ) ? "fenced" : "unfenced";
  } catch {
    return "unfenced"; // malformed content: advisory, same as readTombstones
  }
}

/** Boolean projection for fail-closed callers that do not notify (discovery). */
export function isChatHistoryFenced(storage: ChatHistoryStorage, hash: string): boolean {
  return readFenceState(storage, hash) !== "unfenced";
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
    if (!key || !isHistoryNamespaceKey(key)) continue;
    if (isSessionFenceKey(key)) continue; // round 15 M7: sentinels survive; the TTL sweep owns their expiry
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
    if (!key || !isHistoryNamespaceKey(key)) continue;
    // Round 15 M7: the sentinel-TTL branch — expired or malformed sentinels
    // are doomed with the sweep's fail-closed discipline; fresh foreign-
    // session sentinels stay (a successor session must not remove a live
    // session's save-fence).
    if (isSessionFenceKey(key)) {
      const expired = sessionFenceExpired(storage, key, now);
      if (expired === null) continue; // unreadable: never delete what we cannot read
      if (expired) doomed.push(key);
      continue;
    }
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
 * authSession (run by the successor owner at mount). ADR-014 §2 segment
 * rule: the sweep dooms every key under this principal's segment that is
 * NOT under the live session's drawer prefix — other sessions' drawers
 * (fenced so an un-notified stale tab cannot refresh them, D8/D9) and any
 * legacy pre-drawer key of this principal (stale by the conversation-keyed
 * format; the new store reads drawers only). The live session's sibling
 * drawers are preserved.
 */
export function sweepStalePartitions(storage: ChatHistoryStorage, keys: ChatHistoryScopeKeys, now: number = Date.now()): void {
  const doomed: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (!key || !isHistoryNamespaceKey(key)) continue;
    // Same principal's segment only — under EITHER prefix (round 15 A1:
    // legacy v1 leftovers of this principal are swept exactly as the
    // legacy console swept them; v2 covers other sessions' drawers).
    if (principalSegmentOf(key) !== keys.tombstone) continue;
    if (isSessionFenceKey(key)) continue; // round 15 M7: sentinels survive; the TTL sweep owns their expiry
    if (key.startsWith(keys.drawerPrefix)) continue; // this session's drawers stay
    doomed.push(key);
  }
  if (doomed.length === 0) return;
  // Fence before delete (CodeRabbit review): the deleted partitions stay
  // fenced even if a later deletion fails.
  writeTombstonesStrict(storage, doomed.map((key) => ({ hash: key, at: now })));
  for (const key of doomed) storage.removeItem(key);
}

// ---------------------------------------------------------------------------
// Drawer discovery and session-drawer cleanup (ADR-014 §2)
// ---------------------------------------------------------------------------

/** A restore candidate drawer discovered under the session's segment. */
export interface DiscoveredDrawer {
  /** The drawer's storage key (already includes the conversation hash). */
  key: string;
  /** The conversation id stored inside the drawer's snapshot. */
  conversationId: string;
  savedAt: number;
}

/**
 * ADR-014 §2 dock-restore rule, discovery half: enumerate this session's
 * drawers and return the one with the GREATEST savedAt (the shipped
 * latest-saved rule — restoration is not tied to any active-at-unload
 * signal, and minimize state never suppresses it). The session fence gates
 * the whole enumeration first (CodeRabbit 4970210655); a live provisional
 * discard fence skips its drawer; in-TTL and skew-bounded
 * (the same retention window load() enforces); malformed/oversized entries
 * are skipped, a denied read aborts discovery (fail closed: no restore
 * rather than a wrong one). Returns null when no drawer qualifies — the
 * console then opens fresh and previously-live conversations stay at rest
 * until TTL (v1: no sibling auto-rehydration).
 */
export function discoverMostRecentDrawer(storage: ChatHistoryStorage, keys: ChatHistoryScopeKeys, now: number = Date.now()): DiscoveredDrawer | null {
  // CodeRabbit 4970210655: the session fence gates discovery BEFORE
  // enumeration — a swept session must not offer any drawer for ranking
  // (fenced or UNREADABLE both fail closed), matching the refusal load()
  // would apply and preventing a discovered-then-refused mismatch.
  if (readSessionFenceState(storage, keys.drawerPrefix, now) !== "unfenced") return null;
  let best: DiscoveredDrawer | null = null;
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key || !key.startsWith(keys.drawerPrefix)) continue;
      // A live provisional fence means a discard of this drawer is in
      // flight — never rank it as a restore candidate (fail-safe; the
      // discard either removes it or aborts before this matters).
      if (provisionalFenceActive(storage, key, now)) continue;
      // CodeRabbit #360 round 3 (finding: rank only drawers that can be
      // RESTORED): a fenced drawer (closed by this or another tab) must
      // never be a candidate — clearing its fence at activation would
      // resurrect a discarded conversation, and ranking it would mask a
      // valid older sibling that load() would accept.
      // CodeRabbit #360 round 3 (fence fail-closed): the strict check —
      // an UNREADABLE fence list skips the drawer too (never guesses).
      if (isChatHistoryFenced(storage, key)) continue;
      let raw: string | null;
      try {
        raw = storage.getItem(key);
      } catch {
        return null; // denied read: discovery unavailable — never guess
      }
      if (raw === null) continue;
      // Same oversized-raw guard as load(): a tampered multi-megabyte entry is
      // never parsed synchronously here.
      if (BufferLike.byteLength(raw) > CHAT_HISTORY_MAX_BYTES) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      // Same validation load() applies (round 15 M5): a candidate the store
      // would REJECT is skipped BEFORE ranking instead of winning as the
      // newest and then poisoning the restore with an empty pane — the
      // decision-critical message checks included, so `messages: null`
      // cannot outrank a restorable older sibling.
      if (!isLoadableStoredSnapshotShape(parsed)) continue;
      const snapshot = parsed as StoredSnapshot;
      if (now - snapshot.savedAt >= CHAT_HISTORY_TTL_MS || snapshot.savedAt > now + CLOCK_SKEW_MS) continue;
      if (!best || snapshot.savedAt > best.savedAt) {
        best = { key, conversationId: snapshot.conversationId, savedAt: snapshot.savedAt };
      }
    }
  } catch {
    // ENUMERATION denied (storage.length/key throwing — CodeRabbit #360):
    // discovery is unavailable, fail closed. The caller proceeds to a fresh
    // page-memory pane; the operator loses nothing already rendered.
    return null;
  }
  return best;
}

// ---------------------------------------------------------------------------
// #389 strand 1: rr_id lookup of saved conversations (enumeration, not
// re-keying — docs/tests/389/IMPLEMENTATION_PLAN.md §3.2). Discovery ranks
// the greatest-savedAt drawer whose messages reference the requested rrId,
// with discoverMostRecentDrawer's discipline verbatim; the read is
// NON-DESTRUCTIVE (§3.4c — load() deletes on reject; the read-only history
// view must never erase a drawer a live sibling still needs).
// ---------------------------------------------------------------------------

/** #389: the discriminated lookup result — absence and unavailability are
 * DISTINCT honest outcomes (a denied read is never "no recorded history"). */
export type DrawerByRrIdResult =
  | { outcome: "drawer"; drawer: DiscoveredDrawer }
  | { outcome: "no-match" }
  | { outcome: "unavailable" };

/** Does a validated stored snapshot reference the rrId (message or RCA)? */
function snapshotReferencesRrId(snapshot: StoredSnapshot, rrId: string): boolean {
  for (const message of snapshot.messages) {
    if (message.rrId === rrId) return true;
    if (message.rca?.rrId === rrId) return true;
  }
  return false;
}

/**
 * #389 strand 1: enumerate this session's drawers and rank the
 * greatest-`savedAt` one whose messages reference the exact requested rrId
 * (`m.rrId` or `m.rca?.rrId`). Same fail-closed discipline as
 * discoverMostRecentDrawer: the session sentinel gates the whole
 * enumeration first (fenced or UNREADABLE ⇒ unavailable); a live
 * provisional fence skips its drawer; a fenced/unreadable per-drawer
 * tombstone skips the candidate; shape validation is the shared predicate;
 * TTL/skew windows match load(). Enumeration or read DENIAL fails the whole
 * lookup to "unavailable" — never a guess. No candidate ⇒ "no-match".
 * The lookup NEVER writes or deletes anything.
 *
 * #394 latent-Minor companion: `excludeKeys` lets a consumer re-verify the
 * rrId at the point of read and fall back to the NEXT-BEST candidate when a
 * concurrently-rewritten drawer no longer references the case — consume-time
 * re-verification per the kubernaut-development-methodology skill.
 */
export function discoverDrawerByRrId(
  storage: ChatHistoryStorage,
  keys: ChatHistoryScopeKeys,
  rrId: string,
  now: number = Date.now(),
  excludeKeys?: ReadonlySet<string>,
): DrawerByRrIdResult {
  if (readSessionFenceState(storage, keys.drawerPrefix, now) !== "unfenced") return { outcome: "unavailable" };
  let best: DiscoveredDrawer | null = null;
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key || !key.startsWith(keys.drawerPrefix)) continue;
      if (excludeKeys !== undefined && excludeKeys.has(key)) continue;
      // CodeRabbit #391 round 2: a DENIED fence read is UNAVAILABILITY
      // (CC6.1 fail-closed honesty — never a silent skip to no-match);
      // only a REAL fence (live/malformed provisional, real tombstone)
      // skips the candidate.
      const provisionalState = readProvisionalFenceState(storage, key, now);
      if (provisionalState === "unreadable") return { outcome: "unavailable" };
      if (provisionalState === "fenced") continue;
      const fenceState = readFenceState(storage, key);
      if (fenceState === "unreadable") return { outcome: "unavailable" };
      if (fenceState === "fenced") continue;
      let raw: string | null;
      try {
        raw = storage.getItem(key);
      } catch {
        return { outcome: "unavailable" }; // denied read: never guess
      }
      if (raw === null) continue;
      if (BufferLike.byteLength(raw) > CHAT_HISTORY_MAX_BYTES) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!isLoadableStoredSnapshotShape(parsed)) continue;
      const snapshot = parsed as StoredSnapshot;
      if (now - snapshot.savedAt >= CHAT_HISTORY_TTL_MS || snapshot.savedAt > now + CLOCK_SKEW_MS) continue;
      // CodeRabbit #391 round 2: match only inside the RETAINED window the
      // reader projects — a drawer whose only referencing message falls
      // outside the retained window would restore a transcript that omits
      // the match (an AU-2/AU-3 label-honesty gap). The reader and this
      // discovery share trimToCountCap so the windows cannot diverge.
      const retainedMessages = trimToCountCap(snapshot.messages);
      if (!snapshotReferencesRrId({ ...snapshot, messages: retainedMessages }, rrId)) continue;
      if (!best || snapshot.savedAt > best.savedAt) {
        best = { key, conversationId: snapshot.conversationId, savedAt: snapshot.savedAt };
      }
    }
  } catch {
    // Enumeration denied: lookup unavailable, fail closed.
    return { outcome: "unavailable" };
  }
  return best ? { outcome: "drawer", drawer: best } : { outcome: "no-match" };
}

/** The pure projection load() and the reader share: validated snapshot →
 * the restored presentation view (message projection, retention trim,
 * restored-rrId set, abandonment-cancellation record). Null = a message
 * carrying decision-critical content (D7 rejects the whole snapshot). */
function projectStoredSnapshot(snapshot: StoredSnapshot): RestoredChatHistory | null {
  for (const message of snapshot.messages) {
    if (!projectRestoredMessage(message)) return null;
  }
  let restoredMessages = snapshot.messages;
  let capTrimKeyedLoss = false;
  if (restoredMessages.length > CHAT_HISTORY_MAX_MESSAGES) {
    // Reachable only on legacy/foreign/tampered snapshots — save() never
    // writes over the cap. #510: a keyed drop here is the same permanent
    // burial the save-side count trim marks (#493) — pair-count the trim
    // and OR the loss into the projected marker below.
    const countTrimmed = trimToCountCap(restoredMessages);
    // The over-cap guard above makes the trim's `<= cap` early return
    // unreachable here, so unlike the save side no `!==` check is needed.
    capTrimKeyedLoss = countTrimDroppedKeyedPair(restoredMessages, countTrimmed);
    restoredMessages = countTrimmed;
  }
  const projected: HistorySnapshotMessage[] = [];
  for (const message of restoredMessages) {
    const view = projectRestoredMessage(message);
    if (!view) return null;
    projected.push(view);
  }
  const restoredRrIds = new Set<string>();
  for (const message of projected) {
    if (message.rrId) restoredRrIds.add(message.rrId);
    if (message.rca?.rrId) restoredRrIds.add(message.rca.rrId);
  }
  const cancelledWire = snapshot.abandonmentCancelledRrIds;
  const abandonmentCancelledRrIds = Array.isArray(cancelledWire)
    ? cancelledWire.filter((id): id is string => typeof id === "string")
    : [];
  // #510: the pre-OR stored marker, computed once — the projected marker's
  // first arm and the hook's race-free seed (storedHistoryIncomplete) share
  // it; parenthesized so the OR-then-ternary reads unambiguously.
  const storedMarker = snapshot.historyIncomplete === true;
  return {
    conversationId: snapshot.conversationId,
    savedAt: snapshot.savedAt,
    messages: projected,
    draft: snapshot.draft,
    phase: snapshot.phase ?? undefined,
    interruptedAtSave: snapshot.interruptedAtSave,
    restoredRrIds,
    abandonmentCancelledRrIds,
    // #402 (D5): the stitching-mode provenance — "bridge" only when the
    // PROJECTED messages (post-retention-trim) carry >=1 COMPLETE bridge
    // pair AND the raw snapshot carried the stamp. The trim can remove the
    // snapshot's only keyed messages: the restored provenance re-derives
    // from what the resync will actually see, so an over-trimmed restore
    // falls back to pre-change semantics (gate round: passing the raw stamp
    // through armed exact mode with no floor).
    stitchingProvenance: stampingCrossCheckHolds(snapshot.stitchingProvenance, projected) ? snapshot.stitchingProvenance : undefined,
    // Presentation-only — a wrong-typed stored value drops the field
    // rather than rejecting the snapshot (unlike the stitching stamp, it
    // decides no mode). #510: ORs the read-side count-trim keyed loss
    // (capTrimKeyedLoss above) with the stored marker — the restored view
    // never claims completeness the trim removed. The pre-OR stored value
    // rides alongside for the hook's race-free seed (D6).
    storedHistoryIncomplete: storedMarker,
    historyIncomplete: (storedMarker || capTrimKeyedLoss) ? true : undefined,
    cappedGapFloor: typeof snapshot.cappedGapFloor === "string" && (isValidRFC3339Timestamp(snapshot.cappedGapFloor) || snapshot.cappedGapFloor === CAPPED_GAP_FLOOR_UNBOUNDED) ? snapshot.cappedGapFloor : undefined,
  };
}

/** #389: the non-destructive read's discriminated result (§3.4c — the
 * success tag is `restored`; the structure otherwise mirrors
 * DrawerByRrIdResult's three-way honesty). */
export type DrawerReadResult =
  | { outcome: "restored"; restored: RestoredChatHistory }
  | { outcome: "no-match" }
  | { outcome: "unavailable" };

/**
 * #389 strand 1: read ONE drawer's snapshot WITHOUT touching storage —
 * every reject path that load() answers with a delete (oversized,
 * unparsable, shape-fail, TTL-expire, decision-critical content) here
 * returns "no-match" with the bytes INTACT. Fences (CodeRabbit #391
 * round 2): the session sentinel precedes the read (a fenced/UNREADABLE
 * scope refuses like load() and discovery); a live provisional fence
 * defers to "no-match" while a DENIED provisional or tombstone read is
 * "unavailable"; a REAL per-drawer tombstone is an intentional discard
 * ⇒ "no-match" (never a guess, never a deletion). The reader has NO
 * degrade() side effects on any live store.
 */
export function readChatHistoryDrawer(
  storage: ChatHistoryStorage,
  keys: ChatHistoryKeys,
  now: number = Date.now(),
): DrawerReadResult {
  // CodeRabbit #391 round 2 (architecture Major): the session sentinel
  // precedes the read — a fenced or UNREADABLE session scope refuses
  // exactly like load() and discovery (the outgoing session's revocation
  // is enforced at the point of read), never restores, never deletes.
  if (readSessionFenceState(storage, keys.drawerPrefix, now) !== "unfenced") return { outcome: "unavailable" };
  let raw: string | null;
  try {
    raw = storage.getItem(keys.snapshot);
  } catch {
    return { outcome: "unavailable" };
  }
  if (raw === null) return { outcome: "no-match" };
  if (BufferLike.byteLength(raw) > CHAT_HISTORY_MAX_BYTES) return { outcome: "no-match" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { outcome: "no-match" };
  }
  const snapshot = parsed as StoredSnapshot;
  if (
    !isLoadableStoredSnapshotShape(parsed) ||
    now - snapshot.savedAt >= CHAT_HISTORY_TTL_MS || snapshot.savedAt > now + CLOCK_SKEW_MS
  ) {
    return { outcome: "no-match" };
  }
  // CodeRabbit #391 round 2: the TRI-STATE provisional read — a DENIED
  // read is unavailability (never a silent no-match); a live/malformed
  // fence defers (no-match, bytes kept — the boolean's fail-safe skip).
  const provisionalState = readProvisionalFenceState(storage, keys.snapshot, now);
  if (provisionalState === "unreadable") return { outcome: "unavailable" };
  if (provisionalState === "fenced") return { outcome: "no-match" };
  // Per-drawer tombstone: a REAL fence is an intentional discard (absence);
  // an unreadable fence list is unavailability — never a guess.
  const fenceState = readFenceState(storage, keys.snapshot);
  if (fenceState === "fenced") return { outcome: "no-match" };
  if (fenceState === "unreadable") return { outcome: "unavailable" };
  const restored = projectStoredSnapshot(snapshot);
  if (restored === null) return { outcome: "no-match" };
  return { outcome: "restored", restored };
}

/**
 * Best-effort removal of EVERY drawer under a session's segment
 * (auth-session-replaced path): fence first, then delete — the same
 * D8 discipline as the single-snapshot removal, generalized to N drawers.
 * Storage denials never throw (CodeRabbit #360 round: the ENUMERATION is
 * guarded too, so an access exception cannot interrupt the caller's
 * lifecycle transition); the TTL sweep remains the backstop.
 */
export function removeSessionDrawers(storage: ChatHistoryStorage, drawerPrefix: string, now: number = Date.now()): void {
  const doomed: string[] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key || !key.startsWith(drawerPrefix)) continue;
      doomed.push(key);
    }
  } catch {
    // Enumeration denied: nothing was deleted, nothing throws — the TTL
    // sweep covers; the caller's lifecycle transition must proceed.
    return;
  }
  if (doomed.length === 0) return;
  try {
    writeTombstonesStrict(storage, doomed.map((key) => ({ hash: key, at: now })));
  } catch {
    // Fence failed: still delete (the identity-loss intent condemned the
    // data) but a stale tab may re-persist; the TTL sweep covers.
  }
  for (const key of doomed) {
    try { storage.removeItem(key); } catch { /* best-effort */ }
  }
  // Round 15 M7: the dying session's OWN sentinel goes with it (receipted
  // in the review reply): the per-key D8 tombstones above cover re-saves
  // of existing keys; the residual unsaved-draft window is bounded by the
  // successor's mount sweeps and the sentinel's TTL expiry.
  try {
    const sentinel = sessionFenceKeyOf(drawerPrefix);
    if (storage.getItem(sentinel) !== null) {
      writeTombstonesStrict(storage, [{ hash: sentinel, at: now }]);
      storage.removeItem(sentinel);
    }
  } catch { /* best-effort; TTL sweep covers */ }
}

/**
 * Fences every drawer under a session's segment (sweep-retry path).
 * Fresh-eyes round 5: the enumeration is guarded like its twin
 * removeSessionDrawers — a storage ACCESS exception mid-loop never throws
 * (best-effort; the TTL sweep covers), instead of escalating to the
 * auth-error retry gate.
 */
export function fenceSessionDrawers(storage: ChatHistoryStorage, drawerPrefix: string, now: number = Date.now()): void {
  const doomed: string[] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key || !key.startsWith(drawerPrefix)) continue;
      doomed.push(key);
    }
  } catch {
    // Enumeration denied: nothing was fenced, nothing throws.
    return;
  }
  for (const key of doomed) {
    try { addChatHistoryFence(storage, key, now); } catch { /* best-effort */ }
  }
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
   * The gap marker. `true` persists it, `false` clears it, and
   * `undefined` CARRIES FORWARD the same conversation's stored value (the
   * M-6 rule — the draft/pagehide flushes omit the field and must never
   * drop the marker). A byte-trim or count-cap-trim eviction of a
   * COMPLETE pair overrides the resolved value to `true` inside save()
   * (store-atomic persist).
   */
  historyIncomplete?: boolean;
  /**
   * The recoverable-gap checkpoint (earliest withheld event time).
   * `undefined` carries forward the stored value (the M-6 rule);
   * `null` clears; an RFC3339 string sets. Sanitized at projection: a
   * non-RFC3339 value drops (fail-open to no-checkpoint).
   */
  cappedGapFloor?: string | null;
  /**
   * #340 M-6: the abandonment-cancellation record. `undefined` carries
   * forward the record currently stored for the SAME conversation (the
   * #167 automatic saves omit it); an explicit array — even empty — sets
   * or clears it, so a cleared conversation keeps its fresh start.
   */
  abandonmentCancelledRrIds?: readonly string[];
}

/**
 * Round 15 A2 (review 6374708954): the discard outcome. `removed` — gone
 * and fenced; `skipped-peer` — a fresh PEER claim holds the drawer, so
 * NOTHING was deleted or fenced (a kept drawer needs no fence) and this
 * tab's own claim was removed; `skipped-unreadable` — the claims map
 * itself could not be READ (denied storage access), so the discard was
 * skipped fail-safe for the peer's work WITHOUT claiming a peer exists;
 * `failed` — storage denied the discard (the caller must not report a
 * successful reset).
 */
export type DiscardResult = "removed" | "skipped-peer" | "skipped-unreadable" | "failed";

export interface ChatHistoryStore {
  load(): RestoredChatHistory | null;
  save(input: ChatHistorySaveInput): boolean;
  /**
   * True when the LAST save()'s byte trim or count-cap trim evicted a
   * COMPLETE bridge pair (store-observed permanent loss). Read right after
   * a save() that returned TRUE — a false return means nothing reached at
   * rest (the degrade and fence-rollback exits), so the signal must not be
   * acted on. Reset at each save's start.
   */
  wasLastSaveTrimmedKeyged(): boolean;
  /**
   * #340 M-6: records that rr_id's investigation had a cancellation
   * requested on abandonment, appending `abandonmentCancelledRrIds` to the
   * currently stored snapshot. Called from the unload handler (after the
   * draft-flush save when that ran first), so it re-reads the store's own storage,
   * refuses when closed or tombstoned, bounds the serialized size, and
   * refreshes savedAt — the same write discipline as save(). Fence refusals
   * follow save()'s round-5 semantics: an UNREADABLE fence degrades (the
   * once-only flag makes the unload-context call harmless and keeps the
   * next save()/load() refusal consistent), while a real tombstone refuses
   * silently. A storage-denial or unparsable SNAPSHOT read still returns
   * false without further degrade (the unload context cannot usefully
   * notify; the fence check has already degraded). Best-effort: returns
   * false without throwing.
   */
  recordAbandonmentCancelled(rrId: string): boolean;
  /**
   * Round 15 A2 (review 6374708954): tri-state discard — see DiscardResult.
   */
  clearConversationSnapshot(): DiscardResult;
  /** Fences this instance: post-close reads/writes are refused (D5). */
  close(): void;
  /** Re-opens after StrictMode's simulated cleanup remounts the effect. */
  reopen(): void;
  isClosed(): boolean;
  /**
   * CodeRabbit #360 round 3: discard the CURRENT drawer — remove + fence in
   * ONE store operation, so the fenced key always matches the key the store
   * is actually writing (a pane that rotated via "New conversation" or the
   * terminal reset must not fence its ORIGINAL key while writing the
   * rotated one). Round 15 A2: tri-state with the ownership lease — a fresh
   * peer claim (or unreadable claims) skips BOTH the fence and the delete.
   */
  clearAndFenceCurrent(): DiscardResult;
  /**
   * ADR-014 §2: re-target this store instance to a NEW conversation's
   * drawer. The "New conversation" clear path rotates the conversation id,
   * so the successor conversation must not keep writing the predecessor's
   * drawer. Call AFTER clearConversationSnapshot() removed the old drawer.
   * Refused while closed. CodeRabbit #379 round 1 (4970210721): a DRAWER
   * KEY CHANGE requires the successor `conversationId` — the key and the
   * bound id change together (throws without it). An unremoved/unverifiable
   * predecessor is retained for the next explicit discard (4970210710).
   */
  retargetKeys(keys: ChatHistoryKeys, conversationId?: string, options?: { keepPredecessor?: boolean }): void;
  /** Round 9 (r4948673737): suspend/resume writes around a pending rekey
   * (epoch-aware; silent — see the implementation comment). */
  /**
   * Round 18 (#377 review): `allowPredecessorWrites` (AUTOMATIC rotations
   * only) keeps persistence ALIVE during the rekey window. A write arriving
   * mid-window — the hook's persist effect, the owner's debounced draft
   * flush, or the PAGEHIDE flush — is persisted under the CURRENT
   * (predecessor) drawer key with the store's BOUND predecessor conversation
   * id: the successor id never lands through the predecessor key, the
   * automatic completion re-saves the latest state to the successor and
   * removes the predecessor, and a page ending mid-window reloads the
   * predecessor with the LATEST transcript (honest recoverability) instead
   * of losing the accepted work. EXPLICIT clears pass no option and keep the
   * hard suspension (a write there would recreate a drawer the operator
   * discarded, under the wrong lineage).
   */
  suspendForRekey(epoch: number, options?: { allowPredecessorWrites?: boolean }): void;
  /**
   * Round 18 (#377 review): the abandonment-cancellation markers currently
   * stored for THIS drawer, best-effort (absent/unreadable/oversized → []).
   * The automatic-rotation re-save carries them to the successor drawer —
   * without this, a marker recorded during the window (or before it) would
   * be dropped when the predecessor's key is removed.
   */
  readAbandonmentCancelledRrIds(): string[];
  /**
   * Round 8 (review 943ce0f0): the CURRENT drawer's persisted gap state
   * (marker + checkpoint), validated by the shared carry-forward reader —
   * same-conversation values carry; a foreign id, an absent drawer, or an
   * unbound store fails closed to { historyIncomplete: false,
   * cappedGapFloor: null }. The automatic rotation reads it BEFORE
   * retargetKeys (after the retarget the store's carry reads the empty
   * successor drawer) so the successor save can carry the predecessor's —
   * possibly peer-written — protection explicitly. Best-effort by design:
   * it must never throw, degrade, or fail the rekey that called it.
   */
  readPersistedGapState(): { historyIncomplete: boolean; cappedGapFloor: string | null };
  resumeFromRekey(epoch: number): void;
  /** Round 9: capture the current drawer's key+raw before a retarget
   * (suspension in effect — artifact-free); refuses when closed. */
  captureCurrentSnapshot(): { key: string; raw: string | null } | null;
  /** Round 9: best-effort recovery write of a captured snapshot
   * (closed-agnostic; see the implementation comment). */
  restoreSnapshot(captured: { key: string; raw: string | null }): void;
  /** Round 10: best-effort removal of a CAPTURED predecessor key after
   * its successor save succeeded (completes the deferred deletion).
   * Round 15 A2: gated by the ownership lease — a fresh peer claim keeps
   * the predecessor (the deferred deletion is simply not completed; the
   * TTL sweep covers).
   * Round 16 R16-13: returns the outcome; a failure or lease-skip RETAINS
   * the key so the next explicit discard retries it alongside the current
   * key. */
  removeCapturedSnapshot(key: string): boolean;
  /**
   * Round 15 A2 (review 6374708954): the discard target regardless of
   * closed state — the FIRST retained key when set (single-target,
   * backward-compatible view for the dock's duplicate-owner check), else
   * the current key. Round 16 R16-13: the retained set can hold multiple
   * keys; full coverage flows through the discard methods themselves.
   */
  peekDiscardTargetKey(): string;
  /**
   * R18-5 (#370): EVERY discard target regardless of closed state — the
   * retained set PLUS the current key (the same set the discard methods and
   * the heartbeat operate on). The single-target peek is not enough for the
   * host's duplicate-owner restore check: a rotated pane that saved drawer
   * B but failed to remove predecessor A keeps A as its FIRST retained key
   * while its CURRENT key is B — the peek misses B and a second owner
   * mounts on one drawer (mutual overwrite of the saved transcript).
   */
  listDiscardTargetKeys(): string[];
  /**
   * Round 15 A2 + Round 16 R16-16: refresh this tab's claims for the
   * current drawer AND every retained drawer (heartbeat for idle-open
   * panes; a predecessor left at rest by a failed rotation stays
   * protected). Best-effort, silent.
   */
  refreshOwnClaim(): void;
  /** Round 10 (r4949584084): marks the drawer a failed automatic rotation
   * preserved — explicit discard targets it even on a closed store. */
  markRetainedSnapshot(key: string): void;
  /** Round 11 (r4949800749): retains the current drawer's key without
   * reading its raw (a denied read must not degrade the retained key). */
  retainCurrentSnapshot(): void;
  /** Round 12 (r4949885668): the current drawer's key without reading its
   * raw (the automatic-rotation capture; read-independent). */
  peekCurrentSnapshotKey(): string | null;
}

export function createChatHistoryStore(options: {
  keys: ChatHistoryKeys;
  /**
   * #358 (ADR-014 §2, review finding 1b): the conversation this drawer was
   * keyed for — when supplied, recordAbandonmentCancelled refuses to amend
   * a snapshot whose conversationId is foreign (the clear-path race where a
   * successor conversation briefly shares the predecessor's drawer must not
   * misfile the M-6 marker).
   */
  conversationId?: string;
  storage?: ChatHistoryStorage;
  now?: () => number;
  /**
   * Round 15 A2 (review 6374708954): the browsing-tab identity behind the
   * ownership lease's claims. Defaults to the sessionStorage-backed
   * per-tab id, so EVERY store (including the workspace console's) gets
   * lease behavior; an explicit id is used by tests simulating peers.
   */
  tabId?: string;
  /** One-time notification when persistence degrades (denial/quota). */
  onDegrade?: () => void;
}): ChatHistoryStore {
  const { now = Date.now, onDegrade } = options;
  const storage: ChatHistoryStorage = options.storage ?? localStorage;
  const tabId = options.tabId ?? getChatHistoryTabId();
  let keys = options.keys;
  let expectedConversationId = options.conversationId;
  let closed = false;
  let degradedNotified = false;
  let rekeySuspendedEpoch: number | null = null;
  // Round 18: automatic rotations keep predecessor-bound writes alive during
  // the window (see suspendForRekey's receipt).
  let rekeyAllowPredecessorWrites = false;
  // Round 10 (r4949584084) + Round 16 R16-13 (CodeRabbit re-review): the
  // RETAINED drawers — a failed automatic rotation's preserved predecessor,
  // AND a predecessor whose deferred removal FAILED after the successor's
  // save (its key must not be lost: the next explicit discard retries it
  // alongside the current key, subject to the peer lease). Explicit discard
  // (pane close / New conversation) covers ALL retained keys plus the
  // current key even when the store is closed and writes are disabled.
  let retainedSnapshotKeys: string[] = [];
  // Round 16 R16-5: write closure is NOT confirmed deletion — a store
  // closed by a fence-read failure may still have its drawer at rest. The
  // idempotent "removed" short-circuit requires a CONFIRMED prior discard.
  let discardConfirmed = false;

  /** Every destructive target: retained keys plus the current write key. */
  const discardTargets = (): string[] => {
    const targets = [...retainedSnapshotKeys];
    if (!targets.includes(keys.snapshot)) targets.push(keys.snapshot);
    return targets;
  };

  /**
   * Round 16 R16-5/13: the multi-target discard core. Aggregation per the
   * review contract: `failed` if any target's removal/fence was denied
   * (higher precedence — the caller retries; removeItem is idempotent);
   * `skipped-peer` if any target had a fresh peer claim; then
   * `skipped-unreadable`; `removed` only when EVERY target was removed.
   * A peer-claimed target is neither fenced nor deleted; a removed target
   * drops out of the retained set immediately (partial failure keeps the
   * rest for the next discard). discardConfirmed is set only when ALL
   * targets were removed.
   */
  const discardAll = (fence: boolean): DiscardResult => {
    const targets = discardTargets();
    let anySkippedPeer = false;
    let anySkippedUnreadable = false;
    let failed = false;
    let removedCount = 0;
    for (const target of targets) {
      const lease = leaseDecision(storage, target, tabId, now());
      if (lease !== "proceed") {
        // Round 15 A2: skip BOTH the fence and the delete; remove the own
        // claim so the pane's close cannot block the peer's later close.
        removeOwnClaim(storage, target, tabId);
        if (lease === "skip-peer") anySkippedPeer = true;
        else anySkippedUnreadable = true;
        continue;
      }
      // CodeRabbit #379 round 1 (4970210677/4970210683): this attempt's own
      // fence is a PROVISIONAL key under the drawer — never the shared
      // tombstone blob. Rollback removes only this attempt's key
      // (at-identity), so an abort can never clear a concurrently added
      // committed fence; a peer hitting the live provisional key DEFERS
      // instead of closing (see provisionalFenceActive).
      const fenceAt = now();
      const fenceNonce = generateConversationId();
      let provisioned = false;
      if (fence) {
        try {
          writeProvisionalFenceStrict(storage, target, fenceAt, fenceNonce);
          provisioned = true;
        } catch {
          failed = true;
          continue;
        }
      }
      try {
        // R18-7 spike / architecture 6383678582 A-2/A-3: localStorage has no
        // cross-tab transactions, but each storage call is atomic — so a
        // peer's claim registration can land between any two of this
        // sequence's calls. Re-verify the lease immediately before the
        // IRREVERSIBLE step: a fresh peer claim that arrived after the first
        // check aborts the discard, removing only this attempt's provisional
        // key (the fence is reversible; the deletion is not). The residual
        // sub-millisecond window (peer registering after this re-check) is
        // closed on the PEER'S side: its store refuses load/save against the
        // committed fence, so it never silently operates on a deleted drawer
        // (CHS-138d).
        const recheck = leaseDecision(storage, target, tabId, now());
        if (recheck !== "proceed") {
          if (provisioned) clearProvisionalFence(storage, target, fenceAt, fenceNonce);
          removeOwnClaim(storage, target, tabId);
          if (recheck === "skip-peer") anySkippedPeer = true;
          else anySkippedUnreadable = true;
          continue;
        }
        if (provisioned) {
          // Commit BEFORE the irreversible removeItem (fence-first): the
          // committed blob entry is the durable refusal a peer closes
          // against; the provisional key is retired right after. A commit
          // failure rolls the provisional key back and fails the target.
          writeTombstonesStrict(storage, [{ hash: target, at: fenceAt }]);
        }
        storage.removeItem(target);
        retainedSnapshotKeys = retainedSnapshotKeys.filter((k) => k !== target);
        removeOwnClaim(storage, target, tabId);
        removedCount += 1;
        if (provisioned) clearProvisionalFence(storage, target, fenceAt, fenceNonce);
      } catch {
        // Either the commit (writeTombstonesStrict) or the removeItem was
        // denied. Commit-denied: the provisional key is rolled back, no
        // committed fence exists, the drawer stays for the retry.
        // RemoveItem-denied after commit: the drawer is fenced and stays
        // at rest for the retry (removeItem is idempotent). Either way the
        // provisional key is retired so peers stop deferring and see the
        // committed fence (or nothing) instead.
        if (provisioned) clearProvisionalFence(storage, target, fenceAt, fenceNonce);
        failed = true;
      }
    }
    if (failed) return "failed";
    if (anySkippedPeer) return "skipped-peer";
    if (anySkippedUnreadable) return "skipped-unreadable";
    discardConfirmed = removedCount === targets.length && targets.length > 0;
    return "removed";
  };

  const degrade = () => {
    if (!degradedNotified) {
      degradedNotified = true;
      onDegrade?.();
    }
  };

  /**
   * CodeRabbit #360 round 5 (r4938944064): the fence check for the store's
   * decision sites. Fail closed for BOTH a real tombstone and an UNREADABLE
   * fence — but only unreadability degrades (once-only): a real tombstone is
   * an intentional discard, not unavailable persistence; an unreadable fence
   * means persistence is off and the operator must be told, never silently.
   * Round 15 M7 (review 6374708954): the SESSION-WIDE D9 fence is checked
   * the same way — a fresh sentinel means the session was swept and this
   * store (or a peer's unsaved draft timer) must not re-persist into it;
   * an unreadable sentinel degrades like any other unverifiable fence.
   */
  const fenceBlocksAndNotifies = (): boolean => {
    const state = readFenceState(storage, keys.snapshot);
    const sessionState = readSessionFenceState(storage, keys.drawerPrefix, now());
    if (state === "unreadable" || sessionState === "unreadable") {
      degrade();
      return true;
    }
    return state === "fenced" || sessionState === "fenced";
  };

  /**
   * #340 M-6 carry-forward read for save(): the abandonment-cancellation
   * record stored for THIS conversation, or undefined when there is nothing
   * to carry (absent snapshot, oversized/unparsable raw, foreign
   * conversationId, empty or malformed record). Best-effort by design: it
   * must never throw, degrade, or fail the save that called it.
   */
  // The shared carry-forward reader: the same-conversation, parseable,
  // in-budget stored snapshot — the M-6 rule's guards, one definition for
  // all carried fields (a second tab's snapshot must never bleed a marker
  // or a checkpoint into this conversation's save).
  const readCarryableSnapshot = (conversationId: string): StoredSnapshot | undefined => {
    try {
      const raw = storage.getItem(keys.snapshot);
      if (raw === null) return undefined;
      if (BufferLike.byteLength(raw) > CHAT_HISTORY_MAX_BYTES) return undefined;
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
      const snapshot = parsed as StoredSnapshot;
      if (snapshot.version !== CHAT_HISTORY_VERSION || snapshot.conversationId !== conversationId) return undefined;
      return snapshot;
    } catch {
      return undefined;
    }
  };

  // The M-6 ids extractor for the carry rule above.
  const carriedIdsFrom = (snapshot: StoredSnapshot | undefined): readonly string[] | undefined => {
    const wire = snapshot?.abandonmentCancelledRrIds;
    if (!Array.isArray(wire)) return undefined;
    const ids = wire.filter((id): id is string => typeof id === "string");
    return ids.length > 0 ? ids : undefined;
  };

  // The gap-state resolution for the carried fields (marker + checkpoint),
  // ONE definition for the save carry and the rotation's predecessor read
  // (the read must resolve exactly what a carry would). The restore-side
  // projection keeps its own undefined-vs-null copy in projectStoredSnapshot
  // — a different nullability contract, deliberately not consolidated.
  const carriedGapStateFrom = (snapshot: StoredSnapshot | undefined): { historyIncomplete: boolean; cappedGapFloor: string | null } => ({
    historyIncomplete: snapshot?.historyIncomplete === true,
    cappedGapFloor:
      typeof snapshot?.cappedGapFloor === "string" && (isValidRFC3339Timestamp(snapshot.cappedGapFloor) || snapshot.cappedGapFloor === CAPPED_GAP_FLOOR_UNBOUNDED)
        ? snapshot.cappedGapFloor
        : null,
  });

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
    // cap is trimmed by the replayability preference.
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
    // Round 15 (M5): the shape checks live in the shared predicate; load()
    // keeps its delete-on-reject behavior and its own TTL/fence windows.
    if (
      !isLoadableStoredSnapshotShape(parsed) ||
      now() - snapshot.savedAt >= CHAT_HISTORY_TTL_MS || snapshot.savedAt > now() + CLOCK_SKEW_MS
    ) {
      // Fail closed: malformed/out-of-scope data is deleted, never displayed.
      try { storage.removeItem(keys.snapshot); } catch { /* denied */ }
      return null;
    }
    // CodeRabbit #360 round 3 (fence fail-closed): a fence that cannot be
    // READ counts as present — never restore a drawer whose fence state is
    // unverifiable (another tab may have fenced it after discovery). Round 5:
    // an unreadable fence also degrades (once) — the restore refusal is a
    // persistence-unavailable state the operator must see.
    // CodeRabbit #379 round 1 (4970210677): a live provisional fence defers
    // the restore the same way (null, store stays open).
    if (provisionalFenceActive(storage, keys.snapshot, now())) return null;
    if (fenceBlocksAndNotifies()) return null;
    // D7 restore-side rejection runs BEFORE the retention trim: a
    // decision-critical field hidden on an old message (outside the
    // retained window) still rejects the whole snapshot. The projection
    // itself is the shared core (projectStoredSnapshot — #389: the
    // non-destructive reader uses the same sequence); load() keeps its
    // delete-on-reject behavior on every reject path.
    const restoredView = projectStoredSnapshot(snapshot);
    if (restoredView === null) {
      try { storage.removeItem(keys.snapshot); } catch { /* denied */ }
      return null;
    }
    return restoredView;
  };

  // Per-save signal — true when THIS save's byte trim or count-cap trim
  // evicted a COMPLETE bridge pair (store-observed permanent loss: the
  // evicted pairs sit below the surviving floor anchor and can never be
  // re-fetched). Reset at each save's start; read by the hook's save
  // consumers right after the save returns so the sticky marker's
  // ref/state sync in the SAME task.
  let lastSaveTrimmedKeyged = false;

  const save = (input: ChatHistorySaveInput): boolean => {
    if (closed) return false;
    lastSaveTrimmedKeyged = false;
    // CodeRabbit #360 round 10 (r4949584068): a save whose conversation id
    // does not match the store's BOUND drawer is an artifact of a rotation
    // race — refuse it rather than landing B's id under A's key (the
    // bound id is only set for discovered/rotated stores; page-memory
    // owners and fresh drawers are unaffected).
    // Round 18 (#377 review): during an AUTOMATIC rotation's window, a write
    // carrying the TRANSITION's successor id is persisted under the current
    // (predecessor) key with the store's BOUND predecessor id — see
    // suspendForRekey. Everywhere else the id guard and the suspension are
    // unchanged.
    const allowedPredecessorWrite = rekeySuspendedEpoch !== null && rekeyAllowPredecessorWrites && expectedConversationId !== undefined;
    if (expectedConversationId !== undefined && input.conversationId !== expectedConversationId && !allowedPredecessorWrite) return false;
    // CodeRabbit #360 round 9: a pending drawer rekey suspends writes —
    // silently (no degrade; the completion re-save persists the final
    // state). This gates every write path: the hook's persist effect, the
    // owner's debounced draft flush, and the pagehide flush. Round 18: the
    // automatic mode's predecessor-bound writes are the deliberate exception.
    if (rekeySuspendedEpoch !== null && !allowedPredecessorWrite) return false;
    // CodeRabbit #379 round 1 (4970210677): a LIVE provisional fence means a
    // discard of this drawer is in flight — DEFER the write (open, silent)
    // instead of closing on it; an aborted discard removes its provisional
    // key and this save succeeds on the next attempt.
    if (provisionalFenceActive(storage, keys.snapshot, now())) return false;
    // CodeRabbit #360 round 3 (fence fail-closed): an unreadable fence
    // counts as present — the write is refused (and the store closed,
    // matching the fenced semantics) rather than risking a resurrection.
    // Round 5: an unreadable fence degrades (once) — persistence turning
    // off must never be silent; a REAL tombstone refuses silently (an
    // intentional discard is not degradation).
    if (fenceBlocksAndNotifies()) {
      closed = true;
      return false;
    }
    const interruptedAtSave = input.messages.some((m) => m.isStreaming === true);
    // The count-cap trim's keyed drops are the same permanent-burial class
    // as the byte-trim evictions below — pair-count the trim so the signal
    // and the marker fire identically (store-atomic).
    const countTrimmed = trimToCountCap(input.messages);
    const capTrimKeyedLoss = countTrimmed !== input.messages && countTrimDroppedKeyedPair(input.messages, countTrimmed);
    let messages = countTrimmed.map(toSnapshotMessage);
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
    // Round 18: a predecessor-bound window write must STORE the predecessor
    // id (the drawer key's lineage) — the successor id would be the exact
    // wrong-lineage artifact the suspension exists to prevent.
    const persistedConversationId = allowedPredecessorWrite ? expectedConversationId! : input.conversationId;
    // One stored-snapshot read carries all carried fields (the M-6 ids, the
    // marker, the checkpoint) when their inputs are omitted (the double
    // parse of two independent readers was a review finding — saves fire
    // per message-change).
    let abandonmentCancelledRrIds: readonly string[] | undefined = input.abandonmentCancelledRrIds;
    let resolvedHistoryIncomplete = input.historyIncomplete;
    // The checkpoint carries like the M-6 fields: undefined carries the
    // stored value; an explicit null or string sets/clears. Sanitized:
    // only an RFC3339-valid string persists.
    let resolvedCappedGapFloor: string | null | undefined = input.cappedGapFloor;
    if (abandonmentCancelledRrIds === undefined || resolvedHistoryIncomplete === undefined || resolvedCappedGapFloor === undefined) {
      const carryable = readCarryableSnapshot(persistedConversationId);
      if (abandonmentCancelledRrIds === undefined) abandonmentCancelledRrIds = carriedIdsFrom(carryable);
      // Round 8: the marker+checkpoint resolution is the shared
      // carriedGapStateFrom — one definition for this carry and the
      // rotation's predecessor read.
      const carriedGap = carriedGapStateFrom(carryable);
      if (resolvedHistoryIncomplete === undefined) resolvedHistoryIncomplete = carriedGap.historyIncomplete;
      if (resolvedCappedGapFloor === undefined) resolvedCappedGapFloor = carriedGap.cappedGapFloor;
    }
    // A count-cap keyed drop overrides every resolved value including
    // an explicit false (the byte-trim OR contract below); a consumer that
    // passed explicit false syncs its ref from the signal right after.
    if (capTrimKeyedLoss) {
      lastSaveTrimmedKeyged = true;
      resolvedHistoryIncomplete = true;
    }
    const serialize = (): string => JSON.stringify({
      version: CHAT_HISTORY_VERSION,
      conversationId: persistedConversationId,
      savedAt: now(),
      messages,
      draft,
      phase: input.phase ?? null,
      interruptedAtSave,
      ...(resolvedHistoryIncomplete === true ? { historyIncomplete: true as const } : {}),
      ...(resolvedCappedGapFloor !== null && resolvedCappedGapFloor !== undefined ? { cappedGapFloor: resolvedCappedGapFloor } : {}),
      ...(abandonmentCancelledRrIds && abandonmentCancelledRrIds.length > 0
        ? { abandonmentCancelledRrIds }
        : {}),
      // #402 (D5 stamping invariant): stamped ONLY when this save actually
      // carries ≥1 COMPLETE bridge pair — the ONE shared predicate
      // (isCompleteBridgePair), so the stamp can never describe a pair the
      // rest of the pipeline would reject. Exact mode requires both the key
      // and the floor; an id without a usable time never persists, so the
      // unstamped save is correctly pre-change.
      ...(messages.some((message) => isCompleteBridgePair(message))
        ? { stitchingProvenance: "bridge" as const }
        : {}),
    } satisfies StoredSnapshot);
    try {
      let serialized = serialize();
      // Size cap, in eviction-preference order: shorten the draft first
      // (an oversized draft must not evict history that would fit beside a
      // shortened draft), then, while still over the cap and more than one
      // message remains, either truncate in place a KEYLESS entry whose
      // text alone exceeds the cap — eviction can never preserve it, and
      // at or under the cap the preference below keeps it intact — or, for
      // ordinary overflow, evict by replayability (oldest keyed first;
      // keyless only when no keyed message remains; the floor
      // anchor — the max-serverTime pair — is never evicted). A single
      // remaining oversized message is text-truncated (with an explicit
      // marker) rather than dropping persistence for the live save.
      const TRUNCATION_MARKER = "\n\n[message truncated to fit browser storage limits]";
      const DRAFT_MARKER = "…[draft truncated]";
      while (BufferLike.byteLength(serialized) > CHAT_HISTORY_MAX_BYTES && draft.length > DRAFT_MARKER.length) {
        draft = draft.slice(0, Math.max(0, Math.floor((draft.length - DRAFT_MARKER.length) / 2))) + DRAFT_MARKER;
        serialized = serialize();
      }
      while (BufferLike.byteLength(serialized) > CHAT_HISTORY_MAX_BYTES && messages.length > 1) {
        const hugeIdx = messages.findIndex((message) => !isCompleteBridgePair(message) && BufferLike.byteLength(message.text) > CHAT_HISTORY_MAX_BYTES);
        if (hugeIdx === -1) {
          // A byte-budget eviction of a COMPLETE pair is store-observed
          // permanent loss. Pair-count the eviction (a keyless eviction is
          // the pre-existing browser-only protection, not recorded loss):
          // on a drop, signal the trim AND persist the marker into THIS
          // save's output (store-atomic) — before the next serialize(),
          // so every loop exit carries it. The OR overrides every resolved
          // value including an explicit false; a consumer that passed
          // explicit false syncs its ref from the signal right after.
          // clearHistory's fresh start is safe for a different reason: its
          // explicit rotation's successor save is empty or pair-free (the
          // messages.length > 0 || draft !== "" guard below at the call
          // site), so no signal can fire there. The count trim's keyed
          // drops signal the same way upstream of this loop.
          const pairsBefore = completePairCount(messages);
          messages = evictOneByReplayability(messages);
          if (completePairCount(messages) < pairsBefore) {
            lastSaveTrimmedKeyged = true;
            resolvedHistoryIncomplete = true;
          }
        } else {
          messages = [...messages.slice(0, hugeIdx), truncateMessageText(messages[hugeIdx]!, TRUNCATION_MARKER), ...messages.slice(hugeIdx + 1)];
        }
        serialized = serialize();
      }
      if (BufferLike.byteLength(serialized) > CHAT_HISTORY_MAX_BYTES && messages.length === 1) {
        // With ALL-keyed content the loop's preference exhausts the older
        // keyed first, so the last message standing can itself be keyed —
        // truncating its text beats dropping persistence for the whole
        // save; eviction has nothing left to protect. Each step strictly
        // shortens the text (halve the content minus the marker, so the
        // marker cannot stall the loop at a fixed point).
        while (BufferLike.byteLength(serialized) > CHAT_HISTORY_MAX_BYTES && messages[0]!.text.length > TRUNCATION_MARKER.length) {
          messages = [truncateMessageText(messages[0]!, TRUNCATION_MARKER)];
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
      // a swept scope. Round 3: a fence that cannot be READ fails closed
      // the same way — an unverifiable fence must not keep this write.
      // Round 5: unreadable degrades (once); a real tombstone stays silent.
      if (fenceBlocksAndNotifies()) {
        try { storage.removeItem(keys.snapshot); } catch { /* denied */ }
        closed = true;
        return false;
      }
      // CodeRabbit #379 round 1 (4970210732): live bytes are back in this
      // drawer — an earlier CONFIRMED discard no longer describes it, so
      // the pane-close short-circuit must not skip a real delete+fence.
      discardConfirmed = false;
      // Round 15 A2: a successful write refreshes the ownership claim so a
      // peer tab's destructive close sees this tab as the live owner.
      refreshClaim(storage, keys.snapshot, tabId, now());
      return true;
    } catch {
      degrade();
      return false;
    }
  };

  const recordAbandonmentCancelled = (rrId: string): boolean => {
    if (closed || !rrId) return false;
    // Round 9: suspended while a rekey is pending (the M-6 marker fired
    // mid-window is refused and not re-written — the honest bound, same
    // class as a closed store; see suspendForRekey's receipt). Round 18: an
    // AUTOMATIC rotation's window accepts the marker — it amends the
    // current (predecessor) drawer in place, and the completion migrates
    // that state to the successor.
    if (rekeySuspendedEpoch !== null && !(rekeyAllowPredecessorWrites && expectedConversationId !== undefined)) return false;
    // CodeRabbit #379 round 1 (4970210677): a live provisional fence defers
    // this write too (open, silent) — the unload context cannot usefully
    // retry, but the marker's server-side truth stands and an aborted
    // discard leaves the store usable for the next save.
    if (provisionalFenceActive(storage, keys.snapshot, now())) return false;
    // Fence fail-closed (round 3): same semantics as save() — an unreadable
    // fence is present; the store closes rather than amending a drawer that
    // another tab may have discarded. Round 5 (r4938944064): unreadable
    // degrades (once) here too — the unload context cannot render a notice,
    // but the once-only flag keeps the next save()/load() refusal consistent
    // and the operator is never left with silently-dead persistence.
    if (fenceBlocksAndNotifies()) {
      closed = true;
      return false;
    }
    try {
      const raw = storage.getItem(keys.snapshot);
      if (raw === null) return false; // nothing to record against
      // Same oversized-raw guard as load(): a tampered multi-megabyte entry
      // under this key must not be parsed and re-serialized synchronously
      // inside the unload handler.
      if (BufferLike.byteLength(raw) > CHAT_HISTORY_MAX_BYTES) {
        degrade();
        return false;
      }
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
      const snapshot = parsed as StoredSnapshot & { abandonmentCancelledRrIds?: unknown };
      // Minimal identity guard: only the store's own shape is amended.
      if (snapshot.version !== CHAT_HISTORY_VERSION || typeof snapshot.conversationId !== "string") return false;
      // #358 (ADR-014 §2, review finding 1b): a foreign conversation's
      // snapshot (the clear-path race sharing one drawer) never receives
      // this conversation's M-6 marker.
      if (expectedConversationId !== undefined && snapshot.conversationId !== expectedConversationId) return false;
      const existing = Array.isArray(snapshot.abandonmentCancelledRrIds)
        ? snapshot.abandonmentCancelledRrIds.filter((id): id is string => typeof id === "string")
        : [];
      if (existing.includes(rrId)) return true;
      snapshot.abandonmentCancelledRrIds = [...existing, rrId];
      // #402 SIBLING NOTE (gate round): this amend-rewrite serializes the
      // WHOLE parsed snapshot (never a rebuild), so the #402 fields —
      // stitchingProvenance and the messages' bridge pairs — round-trip
      // intact (the savedAt refresh and the marker array are the ONLY
      // amendments — nothing else is touched). Pinned by UT-402-007e.
      // The record counts as a save: refresh savedAt so the marker cannot
      // ride an expiring timestamp, and bound the serialized size.
      snapshot.savedAt = now();
      const serialized = JSON.stringify(parsed);
      if (BufferLike.byteLength(serialized) > CHAT_HISTORY_MAX_BYTES) {
        degrade();
        return false;
      }
      storage.setItem(keys.snapshot, serialized);
      // Post-write fence re-check, same as save(). Round 3: an unreadable
      // fence fails closed — undo this write rather than keep it. Round 5:
      // unreadable degrades (once); a real tombstone stays silent.
      if (fenceBlocksAndNotifies()) {
        try { storage.removeItem(keys.snapshot); } catch { /* denied */ }
        closed = true;
        return false;
      }
      // CodeRabbit #379 round 1 (4970210732): live bytes amended — an
      // earlier confirmed discard no longer describes the drawer.
      discardConfirmed = false;
      // Round 15 A2: the unload-path write counts as a claim refresh too.
      refreshClaim(storage, keys.snapshot, tabId, now());
      return true;
    } catch {
      return false;
    }
  };

  /** Round 15 A2: tri-state discard with the ownership lease. The round-11
   * idempotent short-circuit PRECEDES the gate so closed-store idempotent
   * calls (UT-062 posture) stay claim-independent. A skipped discard
   * removes this tab's OWN claim (the pane is closing either way) so the
   * peer's own close within the lease window is never self-blocked. */
  const clearConversationSnapshot = (): DiscardResult => {
    // Round 16 R16-5: the idempotent short-circuit requires a CONFIRMED
    // prior discard — a fence-read failure closes the store WITHOUT
    // deleting, and that drawer must still be discarded here (removeItem
    // of an absent key is a no-op success; the lease check still runs).
    // Round 11: with a confirmed discard the repeat stays "removed" so
    // repeated "New conversation" attempts after a failed rotation never
    // loop on the retry error.
    if (closed && retainedSnapshotKeys.length === 0 && discardConfirmed) return "removed";
    const result = discardAll(false);
    if (result === "failed") degrade();
    return result;
  };

  return {
    load,
    save,
    wasLastSaveTrimmedKeyged: () => lastSaveTrimmedKeyged,
    recordAbandonmentCancelled,
    clearConversationSnapshot,
    close() { closed = true; },
    reopen() { closed = false; },
    isClosed: () => closed,
    // CodeRabbit #360 round 9 (r4948673737): write suspension for a pending
    // drawer rekey. EPOCH-AWARE: a superseded rekey's resume cannot clear a
    // newer one's suspension (two overlapping rotations leave no stuck
    // flag). Suspension is SILENT (no degrade): it is a pause, not a denial
    // — the completion re-save persists the final state. Receipt: a
    // pagehide abandonment marker (recordAbandonmentCancelled) fired
    // mid-window is refused and NOT re-written later — the same honest
    // bound as a closed store (the M-6 marker's server-side truth stands;
    // only the local record is skipped). Also receipted: a derivation that
    // neither resolves nor rejects leaves the suspension up with no
    // degrade — the same hung-call class the workflow-selection finding
    // accepts; the TTL sweep and the next explicit clear both recover.
    readAbandonmentCancelledRrIds(): string[] {
      try {
        const raw = storage.getItem(keys.snapshot);
        if (raw === null || BufferLike.byteLength(raw) > CHAT_HISTORY_MAX_BYTES) return [];
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
        const wire = (parsed as StoredSnapshot).abandonmentCancelledRrIds;
        return Array.isArray(wire) ? wire.filter((id): id is string => typeof id === "string") : [];
      } catch {
        return [];
      }
    },
    readPersistedGapState(): { historyIncomplete: boolean; cappedGapFloor: string | null } {
      // Round 8: the shared carry reader's guards (same-conversation,
      // parseable, in-budget) with the store's own binding — an unbound
      // store carries nothing, fail-closed.
      const carryable = expectedConversationId === undefined ? undefined : readCarryableSnapshot(expectedConversationId);
      return carriedGapStateFrom(carryable);
    },
    suspendForRekey(epoch: number, options?: { allowPredecessorWrites?: boolean }) {
      rekeySuspendedEpoch = epoch;
      rekeyAllowPredecessorWrites = options?.allowPredecessorWrites === true;
    },
    resumeFromRekey(epoch: number) {
      if (rekeySuspendedEpoch === epoch) {
        rekeySuspendedEpoch = null;
        rekeyAllowPredecessorWrites = false;
      }
    },
    /**
     * Round 9: captures the CURRENT (predecessor) drawer's key and raw
     * immediately before a retarget, with the write suspension in effect —
     * the captured raw is provably free of successor-id artifacts. Used by
     * the automatic-rotation failure path to keep the last valid snapshot
     * recoverable. Refuses when closed.
     */
    captureCurrentSnapshot(): { key: string; raw: string | null } | null {
      if (closed) return null;
      try {
        return { key: keys.snapshot, raw: storage.getItem(keys.snapshot) };
      } catch {
        return null;
      }
    },
    /**
     * Round 9: best-effort recovery write of a captured predecessor
     * snapshot — CLOSED-AGNOSTIC by design (save() may have closed the
     * store on a fence in the very failure this recovers from; writing the
     * predecessor's key directly must not deadlock behind that close).
     * CodeRabbit #379 round 1 (4970210699): fence-checked, still
     * closed-agnostic — the captured key's OWN drawer tombstone, its
     * session sentinel (the captured key minus its trailing conversation
     * segment) and any live provisional fence are read before AND after
     * the write; a fenced, UNREADABLE or provisionally-held state refuses
     * the restore, and a fence detected after the write removes the
     * written bytes so a swept/discarding session never holds resurrected
     * data at rest. A restore into the store's CURRENT drawer clears the
     * confirmed-discard flag (fresh-eyes round 1).
     */
    restoreSnapshot(captured: { key: string; raw: string | null }): void {
      if (captured.raw === null) return;
      const fenced = (state: FenceReadState) => state !== "unfenced";
      // A captured drawer key `<drawerPrefix><conversationHash>` carries its
      // session segment: the sentinel is the key minus its trailing
      // conversation segment (=== sessionFenceKeyOf of its drawerPrefix).
      const sentinel = captured.key.slice(0, captured.key.lastIndexOf(":"));
      try {
        if (fenced(readFenceState(storage, captured.key))) return;
        if (fenced(readSessionFenceStateAtKey(storage, sentinel, now()))) return;
        // A live provisional fence means another tab is discarding this
        // drawer right now — never resurrect into it (fresh-eyes round 1:
        // the same refusal class the committed fences get).
        if (provisionalFenceActive(storage, captured.key, now())) return;
        storage.setItem(captured.key, captured.raw);
        if (
          fenced(readFenceState(storage, captured.key)) ||
          fenced(readSessionFenceStateAtKey(storage, sentinel, now())) ||
          provisionalFenceActive(storage, captured.key, now())
        ) {
          try { storage.removeItem(captured.key); } catch { /* best-effort */ }
          return;
        }
        // Fresh-eyes round 1 (sibling of 4970210732): live bytes are back —
        // if they landed in THIS store's current drawer, an earlier
        // confirmed discard no longer describes it and the pane-close
        // short-circuit must not skip a real delete+fence.
        if (captured.key === keys.snapshot) discardConfirmed = false;
      } catch {
        // A denied read fails safe (refuse); a denied write is best-effort.
      }
    },
    retargetKeys(next: ChatHistoryKeys, conversationId?: string, options?: { keepPredecessor?: boolean }) {
      if (closed) return;
      // CodeRabbit #360 round 9/10 (r4949149947): the save-suspension (see
      // suspendForRekey) closes the race this deletion was guarding. For
      // AUTOMATIC rotations the deletion is now DEFERRED: the caller
      // retargets with keepPredecessor, saves the successor, and removes
      // the predecessor only after that save succeeds — a storage that
      // permits removals but rejects writes can never lose the last
      // transcript. EXPLICIT clears keep the discard intent inline
      // (clearHistory already removed the drawer). Round 15 A2: the inline
      // removal is lease-gated — a fresh peer claim keeps the predecessor
      // (the gated clear above skipped the same key; the TTL sweep covers).
      // Round 16 R16-12: callers pass keepPredecessor when the synchronous
      // clear already SKIPPED the predecessor — one action performs at most
      // one lease evaluation of it.
      if (next.snapshot !== keys.snapshot) {
        // CodeRabbit #379 round 1 (4970210721): the drawer key and the bound
        // conversation id change TOGETHER — a key change without the
        // successor id would silently keep the stale predecessor binding
        // (rejecting every valid successor save) or, without any binding,
        // admit a delayed predecessor save into the new drawer. Production
        // rotation callers always pass the id.
        if (conversationId === undefined) {
          throw new Error("retargetKeys: the successor conversationId is required when the drawer key changes");
        }
        if (!options?.keepPredecessor) {
          // R18-7 (CodeRabbit 4956070423, spike-validated protocol extended
          // to this site): the lease check and the removal are separate
          // storage operations — a peer's claim registration can land
          // between them (or mid-enumeration of the first check). Re-verify
          // IMMEDIATELY before the irreversible removeItem: a fresh peer
          // claim that arrived after the first check aborts the removal
          // (the predecessor stays at rest), and the residual
          // sub-millisecond window is closed on the PEER'S side by its
          // fence check at load/save.
          let removed = false;
          if (
            leaseDecision(storage, keys.snapshot, tabId, now()) === "proceed" &&
            leaseDecision(storage, keys.snapshot, tabId, now()) === "proceed"
          ) {
            try { storage.removeItem(keys.snapshot); removed = true; } catch { /* best-effort; retained below */ }
          }
          // CodeRabbit #379 round 1 (4970210710): a removal that did not
          // happen (lease skip, storage denial) must not lose the key —
          // RETAIN it so the next explicit discard (lease-gated) retries it
          // alongside the current key, exactly like the deferred-cleanup
          // path (R16-13; the TTL sweep covers). A CONFIRMED removal drops
          // any stale retention from an earlier attempt (follow-up
          // 4970448657) — discardAll owns the same drop on its own path.
          if (removed) {
            retainedSnapshotKeys = retainedSnapshotKeys.filter((k) => k !== keys.snapshot);
          } else if (!retainedSnapshotKeys.includes(keys.snapshot)) {
            retainedSnapshotKeys = [...retainedSnapshotKeys, keys.snapshot];
          }
        }
      }
      keys = next;
      // Round 16 R16-5: the new write key has not been confirmed-removed —
      // the idempotent short-circuit must not carry over.
      discardConfirmed = false;
      if (conversationId !== undefined) expectedConversationId = conversationId;
    },
    /** Round 10: best-effort removal of a CAPTURED predecessor key after
     * its successor save succeeded (completes the deferred deletion).
     * Round 15 A2: lease-gated — a fresh peer claim keeps the predecessor
     * (the deferred deletion is simply not completed; the TTL sweep
     * covers). Round 16 R16-13: the removal OUTCOME is returned, and a
     * failure or lease-skip RETAINS the key so the next explicit discard
     * (pane close / New conversation) retries it alongside the current
     * key — a failed cleanup must not lose the predecessor. */
    removeCapturedSnapshot(key: string): boolean {
      // R18-7 (CodeRabbit 4956070423, spike-validated protocol extended to
      // this site): re-verify the lease immediately before the irreversible
      // removeItem — a fresh peer claim that landed after the first check
      // aborts the deferred deletion (the key stays retained per R16-13; the
      // TTL sweep covers). The residual sub-millisecond window is closed on
      // the PEER'S side by its fence check at load/save.
      if (
        leaseDecision(storage, key, tabId, now()) !== "proceed" ||
        leaseDecision(storage, key, tabId, now()) !== "proceed"
      ) {
        if (!retainedSnapshotKeys.includes(key)) retainedSnapshotKeys = [...retainedSnapshotKeys, key];
        return false;
      }
      try {
        storage.removeItem(key);
        retainedSnapshotKeys = retainedSnapshotKeys.filter((k) => k !== key);
        return true;
      } catch {
        if (!retainedSnapshotKeys.includes(key)) retainedSnapshotKeys = [...retainedSnapshotKeys, key];
        return false;
      }
    },
    clearAndFenceCurrent() {
      // Round 10 (r4949584084): works on a CLOSED store — the retained
      // drawer (a failed automatic rotation's preserved predecessor) must
      // be fenced and removed on pane close, or it would restore on
      // reload. Fence FIRST per target.
      // Round 16 R16-5: the idempotent short-circuit requires a CONFIRMED
      // prior discard (write closure is not deletion).
      // Round 16 R16-13: ALL retained keys plus the current key, each
      // lease-gated — a peer-claimed target is neither fenced nor deleted.
      if (closed && retainedSnapshotKeys.length === 0 && discardConfirmed) return "removed";
      return discardAll(true);
    },
    /** Round 10: marks the drawer a failed automatic rotation preserved —
     * explicit discard targets it even on a closed store. Round 16 R16-13:
     * ADDS to the retained set (never replaces — a failed predecessor
     * cleanup must not lose the rotation-retained key). */
    markRetainedSnapshot(key: string) {
      if (!retainedSnapshotKeys.includes(key)) retainedSnapshotKeys = [...retainedSnapshotKeys, key];
    },
    /** Round 11 (r4949800749): retains the CURRENT drawer's key WITHOUT
     * reading its raw — a denied read during a failed rotation must not
     * degrade the retained key to "" (which a later discard would "remove"
     * vacuously, leaving the real drawer at rest). */
    retainCurrentSnapshot() {
      if (!retainedSnapshotKeys.includes(keys.snapshot)) retainedSnapshotKeys = [...retainedSnapshotKeys, keys.snapshot];
    },
    /** Round 12 (r4949885668): the CURRENT drawer's key WITHOUT reading
     * its raw — the automatic-rotation capture. A denied read must not
     * drop the predecessor from the failure paths' bookkeeping. */
    peekCurrentSnapshotKey(): string | null {
      return closed ? null : keys.snapshot;
    },
    /** Round 15 A2 + Round 16 R16-13: the FIRST retained key when set
     * (backward-compatible single-target view for the dock's duplicate
     * check), else the current key — regardless of closed state. */
    peekDiscardTargetKey(): string {
      return retainedSnapshotKeys[0] ?? keys.snapshot;
    },
    /** R18-5: the full multi-target view — retained keys plus the current
     * key, exactly the set clearAndFenceCurrent/refreshOwnClaim operate on.
     * Read-only; never mutates the retained set. */
    listDiscardTargetKeys(): string[] {
      return discardTargets();
    },
    /** Round 15 A2 + Round 16 R16-16 + Round 17 R17-1: heartbeat refresh of
     * this tab's claims for the current drawer AND every retained drawer
     * (idle-open panes count as live owners; a predecessor left at rest by
     * a failed rotation stays protected too). The heartbeat also prunes —
     * bounded cadence, saves never pay the enumeration. */
    refreshOwnClaim(): void {
      for (const key of discardTargets()) refreshClaim(storage, key, tabId, now());
      pruneClaims(storage, now());
      // CodeRabbit #379 round 1 (4970210677): collect crashed discards'
      // expired provisional-fence keys (bounded cadence, saves never pay
      // the enumeration; readers already ignore expired keys).
      pruneProvisionalFences(storage, now());
    },
  };
}

// Node/browser byte-length without importing node:buffer.
const BufferLike = {
  byteLength(value: string): number {
    return new TextEncoder().encode(value).length;
  },
};
