import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { buildStreamRequest, streamA2A } from "../lib/a2a-client";
import { mockStreamA2A } from "../lib/a2a-mock";
import type { A2AEvent, DataPart, StatusUpdateEvent } from "../lib/a2a-types";
import { createSessionTranscriptAdapter, TAIL_MIN, TAIL_DEFAULT as RESYNC_TAIL_DEFAULT, type SessionTranscriptEvent, type SessionTranscriptRead } from "../console/session-transcript-read";
import { refusalText } from "../console/followup-transcript";
import { compareRFC3339, compareTimeFractions, isValidRFC3339Timestamp, normalizeRFC3339 } from "../lib/rfc3339";
import { nonEmptyString } from "../lib/non-empty-string";
import { CHAT_HISTORY_MAX_MESSAGES, CAPPED_GAP_FLOOR_UNBOUNDED } from "../lib/chat-history-store";
import { AuthContext } from "../providers/auth";
import { ConfigContext } from "../providers/config";
import {
  loadPersistedPhase,
  savePersistedPhase,
  type ChatStorage,
} from "../lib/session-state";
import { CONVERSATION_ID_SLOT, type PageChatSession } from "../lib/page-chat-session";
import { deriveChatHistoryKeys, type ChatHistoryScope, type ChatHistoryStore, type RestoredChatHistory } from "../lib/chat-history-store";
import { maxChatPhase } from "../lib/phase-rank";
import { isRecord } from "../lib/type-guards";
import { liveRarApprovalRef, type ApprovalRefMarker } from "../lib/approval-ref";
import { asNullableString } from "../lib/wire-string";
import { isInvestigationSummary, type InvestigationSummary } from "../lib/schemas/investigation-summary";
import {
  FOLLOWUP_MAX_QUESTION_BYTES,
  parseFollowupQueryResult,
  parseFollowupReuseRejection,
  type McpClient,
  type McpResult,
} from "../lib/mcp-client";

const USE_MOCK = import.meta.env.VITE_MOCK_A2A === "true";

/**
 * #294 (ADR-011): this slot name keys the owner's in-memory
 * `PageChatSession` Map, never `sessionStorage`. The legacy
 * tab-global keys (`kubernaut-console-*`/`kubernaut-pending-context`) were
 * retired with the no-argument `useChat` path and must not reappear.
 */
const PENDING_CONTEXT_SLOT = "pending-context";
/** Test/owner seam surface for the pending-context slot name (see above). */
export { PENDING_CONTEXT_SLOT };

/**
 * #397 (kubernaut#2884, ADR-014 Rev 1 rule 11 follow-up semantics): the
 * typed outcome of one terminal follow-up send, surfaced to the owner so
 * it can disable the composer on typed session-class rejections
 * (followup_unavailable / not_terminal / missing_rr_id) — availability is
 * never assumed (mcp.followup.enabled opts out).
 */
export type FollowupSendOutcome =
  | { kind: "answered" }
  | { kind: "refused" }
  | { kind: "error"; message: string };

/**
 * Build a Kind/Name resource display string, guarding against double-prefixing.
 * If `target` already contains "/" it is assumed to be Kind/Name and returned as-is.
 */
export function formatResourceDisplay(kind: string | undefined, target: string): string {
  if (target.includes("/") || !kind) return target;
  return `${kind}/${target}`;
}

/**
 * Extract namespace from an RCA payload using only explicit server-provided fields.
 * The parenthesized format ("target (namespace)") is supported for backward compat.
 */
export function parseRcaNamespace(
  target: unknown,
  explicitNamespace: unknown,
  rcaNamespace: unknown,
): string | undefined {
  // All three inputs are untrusted wire values — normalize before the
  // match (a truthy non-string target would throw at .match).
  const targetStr = asNullableString(target) ?? "";
  const parenMatch = targetStr.match(/\(([^)]+)\)/);
  const parenNs = parenMatch ? parenMatch[1] : undefined;
  // parenNs || undefined preserves the empty-string fallthrough: a
  // wire target like "()" abstains to undefined, never the empty string.
  return asNullableString(explicitNamespace) ?? asNullableString(rcaNamespace) ?? (parenNs || undefined);
}

export interface ThinkingEntry {
  id: string;
  type: "reasoning" | "reasoning_content" | "status" | "investigation" | "preflight" | "tool_call";
  text: string;
  redacted?: boolean;
}

export interface RCAData {
  severity: string;
  confidence: number;
  causalChain: string[];
  // Optional per the abstain contract — a malformed wire value abstains.
  target?: string;
  toolCallsCount: number;
  llmTurns: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  tokenMetricsAvailable?: boolean;
  metricsPending?: boolean;
  summary: string;
  rrId?: string;
  signalName?: string;
  namespace?: string;
  clusterId?: string;
}

export interface WorkflowOption {
  workflowId: string;
  // A malformed or absent wire value abstains to undefined — the
  // progressive schema never guaranteed these on every message.
  name?: string;
  description?: string;
  risk?: string;
  recommended?: boolean;
  ruledOutReason?: string;
  parameters?: Record<string, string>;
}

// The wire option shape both options mappings read — unknown-typed so
// the idealized investigation-summary interface and the decision
// branch's JSON.parse result both feed the SAME normalizer (the two
// sites cannot drift).
function toWorkflowOption(o: unknown): WorkflowOption | undefined {
  // A non-record item abstains (the wire-string convention) — a null
  // element must not throw inside the dispatch.
  if (!isRecord(o) || Array.isArray(o)) return undefined;
  const workflowId = asNullableString(o.workflow_id) ?? asNullableString(o.workflowId);
  // An option without an id can never execute — abstain the whole
  // item rather than mint an unusable render surface.
  if (!workflowId) return undefined;
  return {
    workflowId,
    name: asNullableString(o.name) ?? undefined,
    description: asNullableString(o.description) ?? undefined,
    risk: asNullableString(o.risk) ?? undefined,
    // Strict boolean: the backend marshals real booleans; a truthy
    // non-boolean never latches the Recommended badge (the
    // a2a-status-client strict-boolean precedent).
    recommended: o.recommended === true,
    ruledOutReason: asNullableString(o.ruled_out_reason) ?? undefined,
    // Record-shape gate (arrays excluded, the a2a-status-client
    // precedent); only STRING values survive — an object value with a
    // null toString throws at the `${k}=${v}` render interpolation.
    parameters: isRecord(o.parameters) && !Array.isArray(o.parameters)
      ? (Object.fromEntries(
          Object.entries(o.parameters).filter(([, v]) => typeof v === "string"),
        ) as Record<string, string>)
      : undefined,
  };
}

// Shared RCAData construction for the artifact and decision ingestion
// paths (the toWorkflowOption precedent): every field normalizes once
// so the two branches cannot drift.
function toRcaData(
  raw: unknown,
  normalized: Pick<RCAData, "summary" | "rrId" | "signalName" | "namespace" | "clusterId" | "tokenMetricsAvailable" | "metricsPending">,
): RCAData {
  const r = isRecord(raw) ? raw : {};
  const counter = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) ? v : 0;
  return {
    severity: asNullableString(r.severity) ?? "",
    confidence: counter(r.confidence),
    // Only string elements reach RCACard's per-entry parsing — a
    // non-string element would crash the render.
    causalChain: (Array.isArray(r.causal_chain) ? r.causal_chain : [])
      .filter((e): e is string => typeof e === "string"),
    toolCallsCount: counter(r.tool_calls_count),
    llmTurns: counter(r.llm_turns),
    promptTokens: counter(r.prompt_tokens),
    completionTokens: counter(r.completion_tokens),
    totalTokens: counter(r.total_tokens),
    target: asNullableString(r.target) ?? undefined,
    ...normalized,
  };
}

export interface ApprovalRequest {
  name: string;
  namespace?: string;
  remediationRequestName?: string;
  confidence: number;
  confidenceLevel: string;
  reason: string;
  whyApprovalRequired?: string;
  recommendedWorkflow?: { workflowId: string; version: string; rationale: string };
  investigationSummary?: string;
  evidenceCollected?: string[];
  recommendedActions?: Array<{ action: string; rationale: string }>;
  alternativesConsidered?: Array<{ approach: string; prosCons: string }>;
  policyEvaluation?: { policyName: string; matchedRules: string[]; decision: string };
  requiredBy: string;
  /** Binds the decision to the reviewed RAR instance and content
   * (DD-AF-018): kubernaut_approve requires the
   * review_token returned by kubernaut_get_approval_request. The
   * side card's token comes from that read — the SSE artifact's copy is
   * discarded at the marker write. */
  reviewToken?: string;
  /** The RAR instance UID — the approval-round identity on the wire.
   * Keys the marker's round. */
  rarUid?: string;
  /** The read's own decision record, verbatim from the
   * kubernaut_get_approval_request DTO: "Pending" while no decision is
   * recorded, the decision value ("Approved" | "Rejected" | "Expired" |
   * "Cancelled") once one is. The server is the authority for whether the
   * request is decidable (AC-12/CC6.1/ASVS V5.1) — the card's offer state
   * follows THIS field, never a derived heuristic. */
  decision?: string;
  /** The deciding principal the read recorded (wire `decided_by`); empty
   * while pending. Rendered as the resolved card's attribution (AU-3:
   * attribution is the server's record). */
  decidedBy?: string;
}

export interface ApprovalResolution {
  name: string;
  decision: "Approved" | "Rejected" | "Expired" | "Cancelled";
  decidedBy?: string;
  decidedAt?: string;
  decisionMessage?: string;
  workflowOverride?: { workflowName: string; parameters?: Record<string, string>; rationale?: string };
  /** The RAR instance UID — keys which round's marker this resolution may
   * stamp. */
  rarUid?: string;
}

// approval_request / approval_request_resolved are
// operator-decision-critical -- a JSON-syntax-valid but wrong-shape
// payload must surface visibly, never silently vanish (these events
// render ONLY the reference marker; the side card is fed solely by the
// verified kubernaut_get_approval_request read, never by this payload).
// Shape validation stays; optional fields unchecked. rarUid is normalized
// per handler via the wire family's asNullableString — a malformed value
// never reaches the MARKER; the stored resolution object keeps the parsed
// payload verbatim (its rarUid read through the same normalization).
export function isApprovalRequest(data: unknown): data is ApprovalRequest {
  if (!isRecord(data)) return false;
  return (
    typeof data.name === "string" &&
    typeof data.confidence === "number" &&
    typeof data.confidenceLevel === "string" &&
    typeof data.reason === "string" &&
    typeof data.requiredBy === "string"
  );
}

export function isApprovalResolution(data: unknown): data is ApprovalResolution {
  if (!isRecord(data)) return false;
  return (
    typeof data.name === "string" &&
    (data.decision === "Approved" || data.decision === "Rejected" || data.decision === "Expired" || data.decision === "Cancelled")
  );
}

/** Same approval round when both sides carry the same RAR instance UID, or
 * when either side lacks it (the status-minted and restored surfaces —
 * those fall to the name-only fallback). */
function isSameApprovalRound(markerUid: string | undefined, eventUid: string | undefined): boolean {
  return !markerUid || !eventUid || markerUid === eventUid;
}

export interface AlignmentFinding {
  step_index: number;
  step_kind: string;
  tool: string;
  explanation: string;
}

export interface AlignmentVerdict {
  result: string;
  circuit_breaker_activated: boolean;
  summary: string;
  flagged: number;
  total: number;
  findings: AlignmentFinding[];
  grounding_review?: {
    grounded: boolean;
    explanation: string;
  } | null;
}

export function isAlignmentVerdict(data: unknown): data is AlignmentVerdict {
  if (!isRecord(data)) return false;
  return (
    typeof data.result === "string" &&
    typeof data.summary === "string" &&
    Array.isArray(data.findings)
  );
}

export type VerificationStepName =
  | "stabilization_elapsed"
  | "spec_hash_computed"
  | "alert_check"
  | "health_check"
  | "metrics_check"
  | "phase_transition";
export type VerificationStepStatus = "in_progress" | "completed" | "failed";

// The AF emitter's step vocabulary (pkg/apifrontend/tools/
// verification_step.go + BR-KA-OBSERVABILITY-002; the A2A
// status-update metadata is absent from the AF OAS today, so
// the emitter is the source of truth). Own-property membership
// gate: a near-miss key never resolves an inherited value.
const VERIFICATION_STEP_NAMES: Record<VerificationStepName, true> = {
  stabilization_elapsed: true,
  spec_hash_computed: true,
  alert_check: true,
  health_check: true,
  metrics_check: true,
  phase_transition: true,
};
const VERIFICATION_STEP_STATUSES: Record<VerificationStepStatus, true> = {
  in_progress: true,
  completed: true,
  failed: true,
};

export interface VerificationStep {
  step: VerificationStepName;
  status: VerificationStepStatus;
  detail?: string;
  elapsedSeconds?: number;
  retryCount?: number;
  updatedAt: number;
}

export interface TargetDivergence {
  discoveryTarget: { apiVersion: string; kind: string; name: string; namespace?: string };
  signalTarget: { apiVersion: string; kind: string; name: string; namespace?: string };
}

export interface ChatMessage {
  id: string;
  role: "user" | "agent";
  text: string;
  timestamp: number;
  thinking?: ThinkingEntry[];
  workflowOptions?: WorkflowOption[];
  rca?: RCAData;
  stabilizationWindow?: number;
  verifyingStartedAt?: number;
  verificationSteps?: VerificationStep[];
  isStreaming?: boolean;
  phase?: "investigation" | "decision" | "remediation" | "verifying" | "failed" | "timed_out" | "complete";
  thinkingLabel?: string;
  /**
   * The durable lightweight approval reference marker — the ONLY approval
   * surface the transcript carries (never the approval card, live or
   * resynced). `ref` is a CANDIDATE KEY ONLY, verified against the
   * authoritative approvals read before any link or action surface (the
   * permission-gated side card). See lib/approval-ref.ts.
   */
  approvalRef?: ApprovalRefMarker;
  approvalResolution?: ApprovalResolution;
  /** The RAR instance UID stamped with the marker — the approval-round
   * identity. Absent on status-minted and restored markers; those fall to
   * the name-only fallback. Never persisted: the history store's save-side
   * allowlist (toSnapshotMessage) drops it — identity rides every wire
   * event, not client state. */
  rarUid?: string;
  rrId?: string;
  alertName?: string;
  namespace?: string;
  resource?: string;
  clusterId?: string;
  recoverySignal?: "problem_resolved" | "alignment_check_failed";
  /**
   * #402 (D4): the upstream message identity (kubernaut#2903's opaque
   * deterministic composite) as received on the SSE stream. Present only on
   * bridge-era content; the resync stitches exact-key by this field and the
   * snapshot carries it at rest (the store's save-side allowlist includes it).
   */
  serverMessageId?: string;
  /**
   * #402 (D3): the event's RFC3339 UTC server time exactly as received.
   * The only `after` floor the resync may send — a client-clock-derived
   * floor never crosses the wire.
   */
  serverTime?: string;
  /**
   * #402 (D7): the resync boundary marker — one per resync commit, labeling
   * the content below it as recorded (stored form, not stream parity).
   */
  resyncMarker?: boolean;
  alignmentVerdict?: AlignmentVerdict;
  targetDivergence?: TargetDivergence;
}

/**
 * #402 (gate rounds): the TRANSIENT adoption marker. Set on the active
 * agent message when the keyed-merge ADOPTS a restored entry into it, read
 * by the re-materialization branches to distinguish an ADOPTED active from
 * a merely STAMPED one. EXPLICIT and PURE (a property of the locally-built
 * message object, no external state): symbol-keyed properties survive
 * object spreads (so the marker persists through every later restamp) and
 * are dropped by JSON.stringify (so the store's snapshot never sees it).
 * Re-materialized COPIES are stripped of the marker at creation — only the
 * active adopted message carries it. The placeholder of each new turn is a
 * fresh object — unmarked by construction.
 */
const ADOPTED_MARKER = Symbol("kubernautResyncAdoptedActive");

/**
 * #402 (OCR round): the UNMARKED re-materialized copy — ONE definition for
 * the adoption branch's placeholder copy and the fall-through's active copy
 * (the spread/id/isStreaming/unmark pattern was duplicated inline). The
 * copy is deliberately UNMARKED: the marker means "this object IS the
 * active adopted message" — a standalone keyed entry is not, and a later
 * re-delivery of its key re-adoption path stamps the marker on the NEW
 * active.
 */
function unmarkedCopy(entry: ChatMessage, id: string): ChatMessage {
  const copy: ChatMessage = { ...entry, id, isStreaming: false };
  // Double-cast (build strict gate): ChatMessage does not overlap
  // Record<symbol, unknown>; the unknown hop states the intent (a
  // transient symbol-keyed property delete).
  delete (copy as unknown as Record<symbol, unknown>)[ADOPTED_MARKER];
  return copy;
}

/**
 * #402 (gate round): the sole-AGENT-carrier predicate shared by BOTH
 * re-materialization branches (the adoption branch's placeholder check and
 * the fall-through's active check — previously two inline copies). An entry
 * other than the active carrying the key as an AGENT message means the
 * active is not the sole carrier; a keyed USER entry never masks the
 * status (the pathological user-key state never renders agent content).
 */
function isSoleAgentCarrier(messages: ChatMessage[], key: string, activeId: string): boolean {
  return !messages.some((m) => m.serverMessageId === key && m.id !== activeId && m.role === "agent");
}

/**
 * #402 (gate rounds): the keyed restamp of the active agent message,
 * shared by the plain fall-through and the re-materialization branches
 * (a bare spread in either bypassed the rule). A DIFFERENT key without
 * its own serverTime must NOT inherit the active's PREVIOUS key's stamp
 * (a cross-contaminated pair the save-side predicate would reject half
 * of) — the time is stripped and re-stamped when this key's own
 * timestamp arrives; a SAME-key restamp keeps the accumulated time
 * (updates may refresh it).
 */
function restampActive(prev: ChatMessage[], agentMsgId: string, updates: Partial<ChatMessage>): ChatMessage[] {
  return prev.map((m) => {
    if (m.id !== agentMsgId) return m;
    if (
      updates.serverMessageId !== undefined && m.serverMessageId !== undefined &&
      updates.serverMessageId !== m.serverMessageId && updates.serverTime === undefined
    ) {
      return { ...m, ...updates, serverTime: undefined };
    }
    return { ...m, ...updates };
  });
}

export type ConnectionStatus = "idle" | "connected" | "reconnecting" | "lost" | "interrupted";

function loadContextId(storage: ChatStorage): string | undefined {
  return storage.getItem(CONVERSATION_ID_SLOT) || undefined;
}

function loadPendingContext(storage: ChatStorage): string[] {
  try {
    const raw = storage.getItem(PENDING_CONTEXT_SLOT);
    if (!raw) return [];
    // The pending-context entries flow into request payloads: validate the
    // string-array shape before use.
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    return [];
  }
}

function savePendingContext(entries: string[], storage: ChatStorage) {
  try {
    if (entries.length === 0) {
      storage.removeItem(PENDING_CONTEXT_SLOT);
    } else {
      storage.setItem(PENDING_CONTEXT_SLOT, JSON.stringify(entries));
    }
  } catch {
    // Seam storage unavailable — matches the session-state.ts helpers' contract.
  }
}

function friendlyError(raw: string): string {
  if (/fetch|network|ERR_CONNECTION/i.test(raw)) return "Unable to reach the server. Check your connection and try again.";
  if (/HTTP 5\d\d/i.test(raw)) return "The server encountered an error. Please try again in a moment.";
  if (/HTTP 401|HTTP 403|unauthorized/i.test(raw)) return "Your session has expired. Please sign in again.";
  if (/HTTP 429/i.test(raw)) return "Too many requests. Please wait a moment before trying again.";
  if (/timeout|aborted/i.test(raw)) return "The request timed out. Please try again.";
  if (/maximum retries/i.test(raw)) return "Connection lost after multiple retries. Please check your network.";
  return raw;
}

// kubernaut#2096 follow-up (2026-08-11): a stream dropped after the server
// had already started this investigation must not be silently retried with
// an identical request -- see StreamOptions.onStreamInterrupted's doc
// comment for why. Tell the user plainly instead: the RR/investigation may
// still be running server-side even though this chat stream died, and
// resending would risk starting a duplicate.
const STREAM_INTERRUPTED_MESSAGE =
  "Connection to the investigation was lost. It may still be running in the background -- " +
  "check its status above before resending, since resending now could start a duplicate investigation.";

// ONE literal for the follow-up dispatch-tail failure — shared by the
// wire-catch, the branch's fence-first catch, and the container's dispatch
// fallback so the sibling shapes cannot drift.
export const FOLLOWUP_DISPATCH_FAILED_MESSAGE =
  "The follow-up query failed unexpectedly; ask again in a moment.";
// the not-delivered note for a contentless follow-up
// placeholder — shared by the finally's ownership settle and the branch
// catch's surfaced arm.
const FOLLOWUP_NOT_DELIVERED_MESSAGE = "The follow-up question was not delivered.";
// the A2A sibling's note — named so the two branch
// literals cannot drift in silence.
const A2A_NOT_DELIVERED_MESSAGE = "The message was not delivered.";
// the A2A branch's generic dispatch-failure message —
// shared by the container's dispatch fallback parameter and the hook-level
// negative pins so the sibling literal cannot drift.
export const A2A_DISPATCH_FAILED_MESSAGE = "The message failed to send; try again.";

// Shared RCA metrics classification for both ingestion paths: a
// counter that is absent OR malformed (non-number/non-finite) counts
// as pending — a malformed counter must not display as a genuine
// zero (the unavailable-vs-zero display contract).
function rcaMetrics(
  rca: unknown,
  earlyRca: boolean,
  optionsPresent: boolean,
  observedToolCalls: number,
): { tokenMetricsPresent: boolean; tokenMetricsAvailable: boolean; metricsPending: boolean } {
  const r = isRecord(rca) ? rca : {};
  const counter = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const has = (v: string): boolean => r[v] !== undefined;
  // A PRESENT counter that is not a finite number is unavailable, not
  // a genuine zero — pending covers it (all five counters).
  const malformed = (v: string): boolean => has(v) && counter(r[v]) === undefined;
  const tokenMetricsPresent = has("prompt_tokens") || has("completion_tokens") || has("total_tokens");
  const tokenMetricsAvailable = counter(r.prompt_tokens) !== undefined
    && counter(r.completion_tokens) !== undefined
    && counter(r.total_tokens) !== undefined;
  const zeroSerialized = counter(r.tool_calls_count) === 0 && counter(r.llm_turns) === 0
    && (!optionsPresent || observedToolCalls > 0);
  return {
    tokenMetricsPresent,
    tokenMetricsAvailable,
    metricsPending: earlyRca
      || counter(r.tool_calls_count) === undefined
      || counter(r.llm_turns) === undefined
      || malformed("prompt_tokens")
      || malformed("completion_tokens")
      || malformed("total_tokens")
      || (tokenMetricsPresent && !optionsPresent)
      // Older early-RCA payloads serialized unavailable counters as
      // zero instead of omitting them.
      || zeroSerialized,
  };
}

// The untrusted text of a parts array: a non-string part text
// abstains to "" — every text-part join in this file shares this one
// spelling so the sites cannot drift.
function textPartsToString(parts: { kind: string; text?: unknown }[] | undefined): string {
  // A null/non-record part element abstains (the item-shape class) —
  // the kind dereference must not throw; a non-array parts value
  // abstains whole.
  return (Array.isArray(parts) ? parts : [])
    .filter((p) => isRecord(p) && p.kind === "text")
    .map((p) => asNullableString(p.text) ?? "")
    .join("");
}

function parseDuration(value: unknown): number {
  // A truthy non-duration abstains to 0 (the standing invalid
  // spelling) — value.match would throw on an object; a non-finite
  // number abstains too (parity with the counter gates).
  if (typeof value !== "string" && typeof value !== "number") return 0;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const match = value.match(/^(\d+)(s|m|h)?$/);
  if (!match) return 0;
  const num = parseInt(match[1], 10);
  const unit = match[2] || "s";
  if (unit === "m") return num * 60;
  if (unit === "h") return num * 3600;
  return num;
}

export const FRESH_CONTEXT_ERROR = "Unable to create a fresh conversation context. Try New conversation again.";

/**
 * Internal seam: the chat owner always runs on a page session (#294 removed
 * the legacy no-session `useChat` that persisted to tab-global
 * `sessionStorage` keys). `history` wires the #167 browser-owned scoped
 * store: hydration happens at the state initializers (no post-mount flash),
 * the guarded persist effect runs on message/phase change, `clearHistory`
 * deletes the snapshot, and rrIds observed on the live stream are recorded
 * for D10 provenance (restored rrIds never drive status/approval/reset
 * effects).
 */
export interface ChatHistoryIntegration {
  store: ChatHistoryStore;
  restored: RestoredChatHistory | null;
  /** Supplies the owner layer's current draft at save time. */
  getDraft(): string;
  /**
   * #358 (ADR-014 §2): the verified scope, so "New conversation" can derive
   * the successor conversation's drawer keys and retarget the store.
   * Absent for page-memory owners.
   */
  scope?: ChatHistoryScope;
  /**
   * CodeRabbit #360 round 3 (fresh-eyes gap 1A on r4936551292): invoked when
   * a drawer rotation CANNOT install the successor's keys (digest failure /
   * non-secure context) — persistence is now off, and the owner must surface
   * the same degradation it shows for a storage denial, never silently.
   */
  onDegraded?: () => void;
  /**
   * Round 15 A2 (review 6374708954): a destructive op was skipped because
   * a fresh PEER claim holds the drawer — the local action proceeded; this
   * surfaces the peer-kept notice (distinct from onDegraded: no storage
   * problem exists).
   */
  onPeerKept?: () => void;
  /**
   * Round 15 A2 fresh-eyes: a later SUCCESSFUL discard clears the peer-kept
   * notice — the banner must not outlive the drawer it described.
   */
  onPeerKeptReset?: () => void;
}

/**
 * CodeRabbit #360 round 3: the shared drawer-rekey for every path that
 * rotates the conversation id (clearHistory AND the terminal-status
 * resetContext). Guarded by the REKEY epoch (round 5, r4938944059): a newer
 * rotation rejects this completion — this is deliberately a SEPARATE epoch
 * from the stream/stale-operation generation, so an automatic terminal
 * reset never invalidates the retiring stream. Digest failure closes the
 * store (CodeRabbit finding: never keep writing the successor's
 * conversation id through the predecessor's key) — the operator's draft
 * stays in memory; the failure is surfaced through history.onDegraded
 * (fresh-eyes gap 1A), never silently.
 *
 * Round 9 (r4948673737) — mode-aware transcript preservation. The store's
 * writes are SUSPENDED for the whole rekey window (suspendForRekey), so no
 * path — the hook's persist effect, the owner's debounced draft flush, or
 * the pagehide flush — can land the successor's id through the
 * predecessor's key. AUTOMATIC rotations (terminal reset) preserve the
 * last valid snapshot: the predecessor is captured before retarget and
 * RESTORED if the successor save fails, and a derivation failure leaves it
 * untouched — reload recovers the pre-terminal transcript. EXPLICIT
 * "New conversation" keeps the discard intent (its predecessor was already
 * cleared by clearHistory) and still re-saves the retained draft.
 */
function rekeyStoreAfterRotation(
  history: ChatHistoryIntegration,
  nextConversationId: string,
  rekeyEpochRef: { current: number },
  /** Latest transcript/phase read at the ASYNC retarget completion — the
   * re-save must persist the state the hook holds when the successor keys
   * arrive, never a stale closure from the rotation call site. */
  persistState: {
    messagesRef: { current: ChatMessage[] };
    phaseRef: { current: ChatMessage["phase"] | undefined };
    historyIncompleteRef: { current: boolean };
    cappedGapFloorRef: { current: string | null };
    /** Round 8 (review 943ce0f0): the MOUNT SEEDS of the gap state — the
     * automatic rotation's dirty-tracking pair (a ref still equal to its
     * seed carries the predecessor drawer's persisted value; a deliberate
     * set/clear — or a read-side projection loss at mount — passes
     * the ref), mirroring the same-conversation saves' rule. */
    historyIncompleteSeedRef: { current: boolean };
    cappedGapFloorSeedRef: { current: string | null };
    /** Syncs the marker ref AND state after the successor save's trim signal — the rotation's plain-function context has no setter access. */
    markHistoryIncomplete: () => void;
  },
  /** Round 9: automatic (terminal-status rotation) preserves the last
   * transcript; explicit (New conversation) discards it. */
  mode: "explicit" | "automatic",
  /** Round 16 R16-12 (CodeRabbit re-review): the synchronous clear already
   * SKIPPED the predecessor drawer (fresh peer claim or unreadable
   * claims) — the rekey must not evaluate the lease again: the explicit
   * retarget keeps the predecessor and the derivation-failure handlers
   * skip their clear retry. One action = at most one lease evaluation. */
  options?: { predecessorKept?: boolean },
): void {
  const store = history.store!;
  const rotationEpoch = rekeyEpochRef.current;
  // Suspend writes for the whole window (round 9): nothing may land the
  // successor's id through the predecessor's key while the rekey is
  // pending. Resume is UNCONDITIONAL on every completion exit below (the
  // epoch check's early return included — a superseded resume is a no-op
  // against a newer epoch's suspension) so a reopened store (StrictMode
  // replay) can never inherit a stuck suspension.
  // Round 18 (#377 review): AUTOMATIC rotations keep persistence alive for
  // the whole window — predecessor-bound writes (predecessor key + bound id)
  // survive a pagehide mid-rekey and the completion migrates them; EXPLICIT
  // clears keep the hard suspension (a write there would recreate a drawer
  // the operator discarded, under the wrong lineage).
  store.suspendForRekey(rotationEpoch, mode === "automatic" ? { allowPredecessorWrites: true } : undefined);
  void deriveChatHistoryKeys(history.scope!, nextConversationId).then((keys) => {
    if (rekeyEpochRef.current !== rotationEpoch) {
      store.resumeFromRekey(rotationEpoch); // no-op if a newer rotation suspended
      return; // a newer rotation won
    }
    // (No inner try: every store method catches internally; a residual
    // throw propagates to the outer .catch, which resumes the suspension.)
    if (keys) {
        if (!store.isClosed()) {
          // Round 18 (#377 review): the M-6 markers live on the CURRENT
          // drawer; capture them before the retarget so the successor save
          // carries them forward (predecessor removal otherwise drops them).
          const carriedMarkers = mode === "automatic" ? store.readAbandonmentCancelledRrIds() : [];
          // Round 8 (review 943ce0f0): the PREDECESSOR drawer's gap state,
          // read before the retarget for the same reason carriedMarkers is:
          // after retargetKeys the store's carry reads the empty successor,
          // and the predecessor is removed once the successor save lands —
          // a PEER's persisted protection must survive the rotation.
          const carriedGap = mode === "automatic" ? store.readPersistedGapState() : null;
          // Round 9/10/12 (r4949149947, r4949885668): capture the
          // predecessor's KEY — read-independent (a denied raw read must
          // not drop A from the failure bookkeeping). AUTOMATIC rotations
          // retarget with keepPredecessor and remove A only AFTER the
          // successor save succeeds — a storage permitting removals but
          // rejecting writes can never lose the transcript, and a failed
          // save still marks the REAL key as retained.
          const predecessor = mode === "automatic" ? store.peekCurrentSnapshotKey() : null;
          // Round 16 R16-12: a skipped predecessor is NOT touched again —
          // keepPredecessor for explicit retargets too.
          store.retargetKeys(keys, nextConversationId, mode === "automatic" || options?.predecessorKept ? { keepPredecessor: true } : undefined);
          store.resumeFromRekey(rotationEpoch);
          // CodeRabbit #360 round 3 (draft residual): the retained draft and
          // transcript were last saved under the PREDECESSOR's key —
          // re-persist under the successor's key NOW. Waiting for the next
          // change-triggered save would leave the draft unsaved
          // indefinitely (a retained-but-unchanged draft fires no effect).
          // Same SC-28 minimization as the persist effect: an empty
          // conversation with no draft is not persisted. The skip is also
          // the trim signal's no-op receipt: an empty transcript holds no
          // COMPLETE pairs, so no signal can fire from a skipped
          // successor save.
          const messages = persistState.messagesRef.current;
          const draft = history.getDraft();
          if (messages.length > 0 || draft !== "") {
            // Round 8 (review 943ce0f0): the AUTOMATIC rotation's gap
            // inputs follow the same-conversation saves' dirty-omit rule
            // with the carried value where that rule omits — a fresh
            // successor drawer has nothing to carry, so a ref still equal
            // to its MOUNT SEED passes the PREDECESSOR drawer's persisted
            // value (preserving a peer's protection) and a deliberate
            // set/clear — or a read-side projection loss at mount —
            // passes the ref. The EXPLICIT clear keeps the rule
            // below verbatim: its refs were reset by the clear, and a
            // skipped-peer predecessor must never bleed its gap state into
            // the fresh successor.
            const automaticGapInputs = mode === "automatic" ? {
              historyIncomplete: persistState.historyIncompleteRef.current !== persistState.historyIncompleteSeedRef.current ? persistState.historyIncompleteRef.current : carriedGap!.historyIncomplete,
              cappedGapFloor: persistState.cappedGapFloorRef.current !== persistState.cappedGapFloorSeedRef.current ? persistState.cappedGapFloorRef.current : carriedGap!.cappedGapFloor,
            } : null;
            const saved = store.save({
              conversationId: nextConversationId,
              messages,
              draft,
              phase: persistState.phaseRef.current,
              // The marker input passes the ref when TRUE regardless of
              // restore (a trim loss on a fresh owner must persist);
              // otherwise explicit when a restore exists (the explicit
              // clear has already reset the ref, so its successor drops
              // it) and omits otherwise (the store carries). The
              // checkpoint follows the same restored shape. The automatic
              // rotation overrides both through the carried inputs above.
              historyIncomplete: automaticGapInputs !== null ? automaticGapInputs.historyIncomplete : persistState.historyIncompleteRef.current === true ? true : history.restored ? persistState.historyIncompleteRef.current : undefined,
              cappedGapFloor: automaticGapInputs !== null ? automaticGapInputs.cappedGapFloor : history.restored ? persistState.cappedGapFloorRef.current : persistState.cappedGapFloorRef.current !== null ? persistState.cappedGapFloorRef.current : undefined,
              // Round 18: carry the M-6 markers across the rotation.
              ...(carriedMarkers.length > 0 ? { abandonmentCancelledRrIds: carriedMarkers } : {}),
            });
            // The store's trim signal: the marker already landed in the
            // save (store-atomic); sync ref+state via the callback so the
            // live mount renders the note. Success-gated like every
            // consumer — a refused save persisted nothing.
            if (saved && store.wasLastSaveTrimmedKeyged?.()) persistState.markHistoryIncomplete();
            if (!saved && mode === "automatic" && predecessor) {
              // Round 10: A was never removed (keepPredecessor) — the last
              // valid transcript is still at rest. Track it as the RETAINED
              // drawer so an explicit discard (pane close / New
              // conversation) can fence and remove it even on the closed
              // store (r4949584084). Then surface the degradation.
              store.markRetainedSnapshot(predecessor);
              store.close();
              history.onDegraded?.();
            } else if (saved && predecessor) {
              // Round 10: the deferred deletion — only now is A safe to
              // remove (the successor's save is durable).
              store.removeCapturedSnapshot(predecessor);
            }
          }
          // (Empty-conversation case: no successor save — per the
          // directive, A is NOT removed; the TTL sweep covers the stale
          // key, and reload recovering the pre-terminal transcript is the
          // honest recoverability. The predecessor's gap state is not
          // carried either — there is no successor save to carry it into;
          // a peer's protection stays at rest in A.)
        } else {
          store.resumeFromRekey(rotationEpoch);
        }
      } else {
        store.resumeFromRekey(rotationEpoch);
        // Digest unavailable (non-secure context / failure): stop writing
        // through the predecessor's key entirely — and never silently
        // (fresh-eyes gap 1A): the owner surfaces the same degradation
        // notice as the storage-denied path via onDegraded.
        // Round 9: AUTOMATIC rotations leave the predecessor UNTOUCHED —
        // the suspension guaranteed no artifact landed, and the last valid
        // snapshot must stay recoverable. EXPLICIT clears keep the gap-1B
        // clear (the discard intent; clearHistory already removed the
        // drawer, so this only sweeps any residue).
        // Note (1C): once closed, recordAbandonmentCancelled also refuses,
        // so the M-6 marker for a live RR is not persisted on this path —
        // the honest bound when persistence is off; the server stays the
        // source of truth for cancellation state.
        if (mode === "explicit" && !store.isClosed() && !options?.predecessorKept) {
          // Round 15 A2: a peer-kept skip routes the peer notice; an
          // unreadable-claims skip falls through to the degradation below.
          // Round 16 R16-12: skipped already by the synchronous clear — no
          // second lease evaluation here.
          const discard = store.clearConversationSnapshot();
          if (discard === "skipped-peer") history.onPeerKept?.();
        }
        if (mode === "automatic" && !store.isClosed()) {
          // Round 10 (r4949584084): the CURRENT key IS the retained drawer
          // (no retarget happened on the derivation-failure path) — mark it
          // so an explicit discard can fence and remove it on the closed
          // store.
          // Round 11 (r4949800749): retain the KEY without reading the raw —
          // a denied read must not degrade the retained key to "".
          store.retainCurrentSnapshot();
        }
        store.close();
        history.onDegraded?.();
      }
  }).catch(() => {
    store.resumeFromRekey(rotationEpoch);
    if (rekeyEpochRef.current !== rotationEpoch) return;
    // Same mode-scoped failure contract as the null-derivation branch.
    if (mode === "explicit" && !store.isClosed() && !options?.predecessorKept) {
      const discard = store.clearConversationSnapshot();
      if (discard === "skipped-peer") history.onPeerKept?.();
    }
    if (mode === "automatic" && !store.isClosed()) {
      // Round 11 (r4949800749): retain the KEY without reading the raw —
          // a denied read must not degrade the retained key to "".
          store.retainCurrentSnapshot();
    }
    store.close();
    history.onDegraded?.();
  });
}

/**
 * #402 (D7): the resync outcome — drives the honest notes rendered beside
 * the restored conversation. `recorded` is the pre-change labeled append
 * (overlap possible); `truncated` is the incomplete-history note.
 */
export type ResyncOutcome =
  | { kind: "none" }
  | { kind: "applied" }
  | { kind: "recorded" }
  | { kind: "truncated" }
  | { kind: "unavailable"; message: string }
  | { kind: "failed"; message: string };

/** #402 (OCR round): the settled-MERGING-read membership — ONE definition
 * shared by the hook's followupRestoredNotice and the presenter's common
 * restored notice (a duplicated three-way || invited drift). These are
 * the outcomes of a read that RAN and MERGED content; none/unavailable/
 * failed either precede the read or carry their own notes. The "does not
 * count as live-observed" rationale is shared by both consumers: truncated
 * ALSO covers truncated-ready reads where SOME content loaded and the rest
 * was cut — nothing from the read is live-observed in any settled shape,
 * so the clause holds for the whole outcome kind. */
export const isSettledMergingOutcome = (outcome: ResyncOutcome): boolean =>
  outcome.kind === "applied" || outcome.kind === "recorded" || outcome.kind === "truncated";

// AC-7's ONE bounded retry tail: half TAIL_DEFAULT (the 503 heuristic —
// the response-budget read may fit at a smaller window; one retry, never
// a loop). TRUNC-gated (gate round): an odd future TAIL_DEFAULT would
// make a bare /2 a NON-INTEGER the adapter's Number.isInteger clamp
// silently bounced back to the FULL default — losing the retry entirely.
// MIN-clamped (gate round): the same failure class for a degenerate
// TAIL_DEFAULT below 2 — trunc(1/2) = 0 is below TAIL_MIN and the clamp
// would bounce it back to the FULL default; the floor keeps the retry a
// retry even in that world. Derived from the adapter's constants so the
// invariants cannot drift.
const RESYNC_TAIL_RETRY = Math.max(TAIL_MIN, Math.trunc(RESYNC_TAIL_DEFAULT / 2));
/** Exported for the IT cells that pin the retry read's tail (gate round:
 * the tests' hardcoded literals duplicated the pinned value). */
export { RESYNC_TAIL_RETRY };
/** The walk's page bound — total pages per resync (first read + walked
 * pages). A non-progressing or pathological server cannot loop the resync;
 * a walk that legitimately needs more exits as a failure (Option A: the
 * un-walked remainder is buried and the marker notes it). Exported for the
 * IT cell that pins the bounded fetch count. */
export const RESYNC_WALK_MAX_PAGES = 25;
const RESYNC_OVERLAP_TEXT = "Recorded progress could not be merged while a message was being sent. Reload to resync.";
const RESYNC_MARKER_TEXT = "Recorded progress since this conversation was last viewed (resynced from the server; not a live replay).";
const RESYNC_UNAVAILABLE_TEXT = "The recorded progress for this conversation could not be loaded.";
const RESYNC_STAMPED_NO_FLOOR = "This conversation's saved history is marked for exact resync but carries no server timestamp — progress was not merged.";

/** #402 (D7): the terminal resync outcome — truncated wins in every mode
 * (the incomplete note is mode-independent), then the mode decides. */
function truncatedOutcome(result: { completeness?: "complete" | "truncated" }, exact: boolean): ResyncOutcome {
  if (result.completeness === "truncated") return { kind: "truncated" };
  if (exact) return { kind: "applied" };
  return { kind: "recorded" };
}

/** #402 (D5): the stitch ordering — full-precision time ascending, messageId
 * tie-break (the spec does not guarantee in-page ordering; the seam marker
 * needs this rule to be well-defined). SUBMILLISECOND precision
 * (CodeRabbit): Date.parse collapses fractions to whole milliseconds, so
 * 10:00:00.0001Z and 10:00:00.0009Z compare EQUAL at the ms — the
 * fraction-aware compare below orders them correctly; the messageId
 * tie-break runs ONLY for instants equal at full precision. The fraction
 * compare is the shared lib/rfc3339 definition (the store's floor anchor
 * consumes the same discipline). */
function compareTranscriptEvents(a: SessionTranscriptEvent, b: SessionTranscriptEvent): number {
  if (a.timeMs !== b.timeMs) return a.timeMs - b.timeMs;
  const fractionOrder = compareTimeFractions(a.time, b.time);
  if (fractionOrder !== 0) return fractionOrder;
  if (a.messageId !== b.messageId) return a.messageId < b.messageId ? -1 : 1;
  return 0;
}

/** #402 (D4): project one validated transcript event onto a ChatMessage.
 * The display timestamp uses the parsed SERVER time (the projection's
 * ordering then matches the recorded chronology, not the merge wall-clock).
 * ROLE MAPPING (disposition): the spec's author is free-form ("user, model,
 * service identity" as recorded); "user" maps to the user role and EVERY
 * other author to the agent role — the transcript is agent-side recording,
 * so a service/model author renders as agent-side content. The projection's
 * role is presentational; the adapter validated the author is non-empty. */
function projectTranscriptEvent(event: SessionTranscriptEvent, nextId: () => string): ChatMessage {
  return {
    id: nextId(),
    // Case-and-whitespace-tolerant "user" match (gate rounds: the
    // exact-string match sent "User" to the agent role; a padded " user "
    // likewise — the author is free-form as recorded).
    role: event.author.trim().toLowerCase() === "user" ? "user" : "agent",
    text: event.text,
    timestamp: event.timeMs,
    serverMessageId: event.messageId,
    serverTime: event.time,
  };
}

export function useChatWithSession(session: PageChatSession, history?: ChatHistoryIntegration) {
  const authCtx = useContext(AuthContext);
  const configCtx = useContext(ConfigContext);
  if (!session || !session.storage ||
    typeof session.storage.getItem !== "function" || typeof session.storage.setItem !== "function" ||
    typeof session.storage.removeItem !== "function" || typeof session.rotateContext !== "function" ||
    typeof session.clearConversation !== "function") {
    throw new Error("Invalid page chat session");
  }
  if (history !== undefined && (!history || !history.store || typeof history.getDraft !== "function")) {
    throw new Error("Invalid chat history integration");
  }
  const storage = session.storage;
  const restored = history?.restored ?? null;

  // #402 (D2/D7): the resync outcome state — declared with the other hook
  // state (clearHistory below resets it; the resync effect settles it).
  const [resyncOutcome, setResyncOutcome] = useState<ResyncOutcome>({ kind: "none" });
  const resyncSettledRef = useRef<unknown>(null);
  // The unresolved-gap marker — sticky past the latest read's completeness
  // so the incomplete-history note survives remounts. Seeded from the
  // restored snapshot; set by a FAILED walk that buried content, a
  // byte-trim or count-cap-trim loss of COMPLETE pairs (the store
  // signal's consumers), or a checkpoint convert (a later floor passed
  // the capped gap); never auto-cleared — cleared only with the
  // conversation (rotation/clear).
  // Initialized FROM THE RESTORED SNAPSHOT (not false): the persist
  // effect below is declared BEFORE the resync effect that reads
  // `restored`, so a false-initialized ref would clear the stored marker
  // in the first mount's save before the seed could rewrite it.
  const historyIncompleteRef = useRef(restored?.historyIncomplete === true);
  const [historyIncomplete, setHistoryIncompleteState] = useState(restored?.historyIncomplete === true);
  const setHistoryIncomplete = useCallback((value: boolean) => {
    historyIncompleteRef.current = value;
    setHistoryIncompleteState(value);
  }, []);
  // The store's trim signal consumer for the unload-flush context: sets BOTH
  // the synchronous ref and the state, so a hidden-then-revealed tab renders
  // the note without a remount. Stable identity (the rotation's persistState
  // captures it).
  const markHistoryIncomplete = useCallback(() => setHistoryIncomplete(true), [setHistoryIncomplete]);
  // The MOUNT SEEDS of the gap state — the dirty-tracking pair for the
  // same-conversation saves: a value still equal to its seed has NOT been
  // changed by this mount, so a save OMISSION (the store's carry) is the
  // honest input — an explicit false/null would clear a PEER tab's
  // persisted protection for the same drawer (saves are not excluded by
  // the drawer lease). A deliberate set or clear changes the ref from its
  // seed and passes explicitly. The MARKER's ref and seed have one exception:
  // intentionally differ at mount when a read-side trim loss occurred (see
  // the D6 note below) — the difference is a real burial the store's bytes
  // do not carry, not a deliberate set. The AUTOMATIC rotation's successor
  // save follows the same rule with the PREDECESSOR drawer's persisted
  // value where a same-conversation save omits (a fresh successor drawer
  // has nothing to carry); the EXPLICIT clear RE-BASES both seeds to the
  // reset state alongside the refs, so the successor's ordinary saves and
  // flushes carry the successor drawer's state — while the rekey's
  // successor initialization save still passes the reset values
  // explicitly: the successor never inherits predecessor protection.
  // The marker seed reads the restored view's OWN load-time
  // stored marker (RestoredChatHistory.storedHistoryIncomplete — the
  // carry's source bytes at load time), not a fresh storage read: a
  // read-side count-trim keyed loss (projected true over stored false) is
  // dirty at mount and the first save persists it, mirroring the
  // fresh-owner rule; when stored and restored agree the seed equals the
  // old value and the omit-carry semantics are unchanged. Race-free by
  // construction — a peer write between load and mount cannot make the
  // seed disagree with the restored view's source (the carry at save time
  // still reads the fresh bytes and preserves the peer's protection).
  const historyIncompleteSeedRef = useRef<boolean>(restored?.storedHistoryIncomplete === true);
  // The checkpoint seed deliberately keeps the PROJECTED view —
  // the read trim never touches the checkpoint, and the projection and the
  // carry reader apply the SAME validity rule (RFC3339-or-sentinel), so a
  // valid stored value cannot diverge between them and an invalid one
  // drops at both.
  const cappedGapFloorSeedRef = useRef<string | null>(restored?.cappedGapFloor ?? null);
  // The recoverable-gap checkpoint: the earliest time among the tail events
  // the eviction guard's cap withheld. The ref is the synchronous authority
  // (the flush reads it); the tick is the persistence trigger — bumped on
  // VALUE CHANGE only, it joins the message-change effect's deps so a
  // ref-only write (the zero-budget mount's merge returned prev unchanged)
  // still persists in the same mount. Seeded from the restored snapshot.
  const cappedGapFloorRef = useRef<string | null>(restored?.cappedGapFloor ?? null);
  const [cappedGapFloorTick, setCappedGapFloorTick] = useState(0);
  const writeCappedGapFloor = useCallback((value: string | null) => {
    if (cappedGapFloorRef.current === value) return; // value-change only: a re-capped remount rewriting the same boundary does not re-save
    cappedGapFloorRef.current = value;
    setCappedGapFloorTick((t) => t + 1);
  }, []);

  const [messages, setMessages] = useState<ChatMessage[]>(() => restored?.messages ?? []);
  const [isStreaming, setIsStreaming] = useState(false);
  // #402: a ref mirror of isStreaming — the resync commit fence must see the
  // CURRENT streaming state, and the effect's closure would hold a stale one
  // (gate finding: abortRef.current persists AFTER a stream completes, so
  // abortRef alone cannot distinguish an active stream from a finished one).
  // The mirror is synced AT SET TIME (gate round: a useEffect-only sync
  // races the fence — a send that starts while the read is resolving would
  // not be visible until after the next render's effect runs). NO
  // belt-and-suspenders effect (gate round: the only setIsStreaming caller
  // is the wrapper — an effect sync was dead code that could transiently
  // UNDO the set-time sync with a stale value between renders).
  const isStreamingRef = useRef(false);
  const setIsStreamingTracked = useCallback((value: boolean) => {
    isStreamingRef.current = value;
    setIsStreaming(value);
  }, []);
  const initialContext = loadContextId(storage);
  const contextIdRef = useRef<string | undefined>(initialContext);
  const [error, setError] = useState<string | null>(initialContext ? null : FRESH_CONTEXT_ERROR);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("idle");

  const abortRef = useRef<AbortController | null>(null);
  const activeAgentMsgIdRef = useRef<string | null>(null);
  const activeRrIdRef = useRef<string | undefined>(undefined);
  const thinkingRef = useRef<ThinkingEntry[]>([]);
  const observedToolCallsRef = useRef(0);
  const artifactRef = useRef("");
  // #167: new message ids must never collide with restored ones — the
  // per-page counter starts past the highest restored numeric suffix.
  // Suffixes at or near Number.MAX_SAFE_INTEGER saturate the counter (++
  // stops changing the value), so in that case new ids switch to a
  // collision-free random namespace instead (CodeRabbit round 3 follow-up).
  const messageIdRef = useRef((() => {
    let highest = 0;
    for (const message of restored?.messages ?? []) {
      const match = /^msg-(\d+)$/.exec(message.id);
      if (!match) continue;
      const suffix = Number(match[1]);
      if (Number.isSafeInteger(suffix)) highest = Math.max(highest, suffix);
    }
    return highest;
  })());
  const idNamespaceSaturatedRef = useRef((() => {
    for (const message of restored?.messages ?? []) {
      const match = /^msg-(\d+)$/.exec(message.id);
      if (match && Number(match[1]) >= Number.MAX_SAFE_INTEGER - 1) return true;
    }
    return false;
  })());
  const lastSendRef = useRef(0);
  const terminalReceivedRef = useRef(false);
  const pendingContextRef = useRef<string[]>(loadPendingContext(storage));
  const conversationGenerationRef = useRef(0);
  // CodeRabbit #360 round 6 (r4939633150): the STREAM epoch — see
  // sendMessage for the increment and the fence rationale.
  const streamEpochRef = useRef(0);
  // CodeRabbit #360 round 5 (r4938944059): the REKEY epoch — bumped by every
  // drawer rotation (explicit clearHistory AND the terminal-status
  // resetContext) but used ONLY by rekeyStoreAfterRotation to reject stale
  // derivation completions. Deliberately SEPARATE from
  // conversationGenerationRef (the stream/stale-operation fence): an
  // automatic terminal reset must rotate the drawer without invalidating the
  // retiring stream, whose response tail and completion still settle
  // streaming state. Explicit clears bump BOTH (they retire streams too).
  const rekeyEpochRef = useRef(0);
  const getConversationGeneration = useCallback(() => conversationGenerationRef.current, []);
  const isConversationCurrent = useCallback(
    (generation: number) => conversationGenerationRef.current === generation,
    [],
  );
  const [investigationStartTime, setInvestigationStartTime] = useState<number | undefined>(undefined);
  const [currentPhase, setCurrentPhase] = useState<ChatMessage["phase"]>(() => restored?.phase ?? loadPersistedPhase(storage));
  // CodeRabbit #360 round 3 (draft residual): latest transcript/phase for
  // the ASYNC rotation re-save (rekeyStoreAfterRotation) — read at the
  // retarget completion, not captured in the rotation callback's closure.
  // Written from an effect (react-hooks/refs forbids render-time writes);
  // the rekey's derivation always resolves after the rotation's render.
  const messagesRef = useRef(messages);
  const phaseRef = useRef(currentPhase);
  useEffect(() => {
    messagesRef.current = messages;
    phaseRef.current = currentPhase;
  });

  // D10: rrIds observed on the live stream after restore. Restored rrIds
  // start absent; only live events (or a new send's events) make an rrId
  // eligible to drive useRRStatus, the approval fetch and the
  // session-reset effect. The version counter makes set changes reactive so
  // consumers re-evaluate when a restored rrId becomes live-observed.
  const liveRrIdsRef = useRef<Set<string>>(new Set());
  const [liveRrIdVersion, setLiveRrIdVersion] = useState(0);
  const recordLiveRrId = useCallback((id: string | undefined) => {
    if (id && !liveRrIdsRef.current.has(id)) {
      liveRrIdsRef.current.add(id);
      setLiveRrIdVersion((version) => version + 1);
    }
  }, []);
  const isLiveRrId = useCallback((id: string | undefined): id is string => Boolean(id) && liveRrIdsRef.current.has(id!), []);

  useEffect(() => {
    if (!isStreaming) {
      // #167 (SC-28 minimization): an empty conversation with no draft is
      // not persisted — nothing to restore.
      // historyIncomplete rides the dep array below as belt-and-braces: the
      // marker sets only on a walk failure that appended (messages change
      // too), but the dep keeps the save's marker input reliable rather
      // than resting on that inference. The gap inputs are DIRTY-TRACKED
      // against their mount seeds (see the seed refs' own comment): an
      // unchanged value omits (the store's carry preserves a peer tab's
      // persisted protection for the same drawer), a deliberate set or
      // clear passes explicitly — including a fresh owner's newly-set
      // marker (its seed is false, so true is dirty and persists; the
      // store-atomic trim persist also lands it regardless of the input).
      // The tick dep persists a checkpoint write that changed no message
      // (the zero-budget mount's merge returned prev unchanged).
      if (history && contextIdRef.current && (messages.length > 0 || history.getDraft() !== "")) {
        const saved = history.store.save({
          conversationId: contextIdRef.current,
          messages,
          draft: history.getDraft(),
          phase: currentPhase,
          // Dirty-tracked gap inputs: a value still equal to its MOUNT SEED
          // is OMITTED (the store's carry preserves any PEER tab's
          // persisted protection for the same drawer — saves are not
          // excluded by the drawer lease); a deliberate set or clear — or
          // a read-side projection loss at mount — changed the ref
          // from its seed and passes explicitly. The
          // store-atomic trim persist is unaffected (it overrides inside
          // save()). The tick dep persists a checkpoint write that changed
          // no message (the zero-budget mount's merge returned prev).
          historyIncomplete: historyIncompleteRef.current !== historyIncompleteSeedRef.current ? historyIncompleteRef.current : undefined,
          cappedGapFloor: cappedGapFloorRef.current !== cappedGapFloorSeedRef.current ? cappedGapFloorRef.current : undefined,
        });
        // The store's trim signal: a COMPLETE-pair eviction already
        // persisted the marker into that save (store-atomic); sync the
        // ref+state so this mount renders the note and later saves carry
        // it. Gated on a SUCCESSFUL save — a false return means nothing
        // reached at rest (degrade/fence-rollback), so no loss happened.
        if (saved && history.store.wasLastSaveTrimmedKeyged?.()) setHistoryIncomplete(true);
      }
    }
  }, [messages, isStreaming, history, currentPhase, historyIncomplete, cappedGapFloorTick]);

  useEffect(() => {
    savePersistedPhase(currentPhase, storage);
  }, [currentPhase, storage]);

  // Unmount hygiene: abort any live stream so a late event cannot commit
  // into an unmounted conversation.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const resetContext = useCallback(() => {
    contextIdRef.current = session.rotateContext();
    if (!contextIdRef.current) setError(FRESH_CONTEXT_ERROR);
    // #402 sibling sweep (gate finding): rotateContext is the OTHER path
    // that starts a fresh conversation identity — the resync notes belong to
    // the retired conversation and must not survive the rotation. (The
    // settled ref deliberately does NOT reset here: the resync is once per
    // owner mount by design; a re-restored conversation gets a fresh mount.)
    setResyncOutcome({ kind: "none" });
    // The GAP MARKER deliberately does NOT reset here — it is a
    // property of the retained transcript (the automatic rotation keeps
    // the content, so the gap survives), separate from the read outcome
    // per the persisted-gap contract; only the explicit clear drops it.
    // CodeRabbit #360 round 3 (terminal-status alignment): rotateContext is
    // the OTHER path that changes the conversation id. The retained
    // transcript survives, but the drawer must follow the identity — the
    // same rekey as clearHistory (shared helper below) so the saved
    // conversation id and its drawer key always agree. Round 5
    // (r4938944059): this is an AUTOMATIC rotation — it advances ONLY the
    // rekey epoch, never the conversation generation, so the retiring
    // stream's response tail and completion still settle streaming state;
    // only stale rekey completions are rejected.
    rekeyEpochRef.current += 1;
    if (history?.scope && history.store && contextIdRef.current) {
      rekeyStoreAfterRotation(history, contextIdRef.current, rekeyEpochRef, { messagesRef, phaseRef, historyIncompleteRef, cappedGapFloorRef, historyIncompleteSeedRef, cappedGapFloorSeedRef, markHistoryIncomplete }, "automatic");
    }
  }, [session, history]);

  const addPendingContext = useCallback((text: string) => {
    pendingContextRef.current = [...pendingContextRef.current, text];
    savePendingContext(pendingContextRef.current, storage);
  }, [storage]);

  const canSendMessage = useCallback(() => Boolean(contextIdRef.current), []);

  const nextId = () => (idNamespaceSaturatedRef.current ? `msg-${crypto.randomUUID()}` : `msg-${++messageIdRef.current}`);

  const sendMessage = useCallback(async (text: string, options?: {
    silent?: boolean;
    /**
     * #397: when present, this send runs the terminal follow-up branch —
     * one kubernaut_followup_query tools/call over the pane's follow-up
     * McpClient, NEVER the A2A path (AC-4: no KA forwarding). The branch
     * splits after the placeholder agent message exists, before the
     * pendingContext merge (deferred context must never inflate the
     * question), and settles its own streaming state.
     */
    followup?: {
      client: McpClient;
      rrId: string;
      onOutcome?: (outcome: FollowupSendOutcome) => void;
    };
  }): Promise<boolean> => {
    /**
     * True once the send is DISPATCHED (the placeholder agent message is
     * published and the wire call/stream begun); false on the pre-dispatch
     * bails (stale lifecycle, no context, the 500ms rate limit) AND on the
     * follow-up oversize refusal — which per the round-9 corpus ruling
     * (#394 §8: unsent text is not captured) fires BEFORE publication: no
     * user bubble, the typed refusal in the error note, the draft restored
     * by the dispatch contract. #397 (post-implementation review, async-lifecycle
     * finding 4): the follow-up submit path restores the draft on false so
     * the typed question is never silently lost.
     */
    if (!(authCtx?.lifecycle?.isCurrent() ?? true)) return false;
    if (!canSendMessage()) {
      setError(FRESH_CONTEXT_ERROR);
      return false;
    }
    // Grounded round-9 (corpus ruling — #394 §8 owner disposition, ratified
    // in PR #396's closure record: "unsent composer text is not captured by
    // design"): the SI-10 byte budget gates BEFORE any publication and
    // BEFORE the rate-limit budget. An oversize follow-up question never
    // reaches the wire, so it is UNSENT text — no user bubble, no transcript
    // exchange; the AC-6 typed refusal renders as the error note with the
    // composer kept (IT-CONSOLE-CANCEL-002 kept-affordance precedent), the
    // restored draft is the sole record, and no rate-limit budget is
    // consumed (the refusal instructs "shorten it and ask again").
    if (options?.followup && new TextEncoder().encode(text).byteLength > FOLLOWUP_MAX_QUESTION_BYTES) {
      setError(`The question exceeds the follow-up ${FOLLOWUP_MAX_QUESTION_BYTES}-byte limit; shorten it and ask again.`);
      return false;
    }
    const conversationGeneration = conversationGenerationRef.current;
    const isCurrentConversation = () => isConversationCurrent(conversationGeneration);
    const now = Date.now();
    if (now - lastSendRef.current < 500) return false;
    lastSendRef.current = now;

    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }

    setError(null);

    // the flag marks that THIS send
    // already surfaced a specific error (stream onError/onStreamInterrupted,
    // or a malformed-payload setError mid-stream). The A2A catch below must
    // never overwrite a surfaced error with a generic fallback — the
    // container's dispatch fallback stays last-resort only.
    let streamErrorSurfaced = false;
    // a degraded connection indication (lost/reconnecting) the
    // stream already surfaced survives the unexpected-rejection settle.
    let connectionDegraded = false;
    // The interrupted state is AMBIGUOUS (the investigation may still be
    // running server-side, per STREAM_INTERRUPTED_MESSAGE) — the not-delivered
    // note is never written for it; definite failures only.
    let streamInterrupted = false;
    // Delivery evidence: any event this send's stream processed proves the
    // request was delivered and produced output — an empty text field is
    // then never read as non-delivery (rr_update, approval markers, thinking
    // and artifacts all count; mock-mode events count by parity).
    let streamDelivered = false;

    if (!options?.silent) {
      const userMsg: ChatMessage = {
        id: nextId(),
        role: "user",
        text,
        timestamp: now,
      };
      setMessages((prev) => [...prev, userMsg]);
    }

    const agentMsgId = nextId();
    activeAgentMsgIdRef.current = agentMsgId;
    thinkingRef.current = [];
    observedToolCallsRef.current = 0;
    artifactRef.current = "";
    terminalReceivedRef.current = false;

    const agentMsg: ChatMessage = {
      id: agentMsgId,
      role: "agent",
      text: "",
      timestamp: Date.now(),
      thinking: [],
      isStreaming: true,
    };
    setMessages((prev) => [...prev, agentMsg]);
    setIsStreamingTracked(true);

    const updateAgent = (updates: Partial<ChatMessage>) => {
      if (!(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
      // Pre-allocated OUTSIDE the updater (pure-updater discipline: nextId()
      // mutates a ref), and only for KEYED updates. DELIBERATELY not lazier
      // (gate round): keyed updates are rare (stamped events only), the
      // allocation is a counter bump, and the only lazier forms — in-updater
      // allocation or a messagesRef pre-read — each violate a STRONGER rule
      // (updater purity / stale-ref reads) than the waste they remove.
      // Used ONLY when a keyed update re-materializes a previously adopted
      // entry (gate HIGH — see the fall-through).
      const rematerializedId = updates.serverMessageId !== undefined ? nextId() : undefined;
      setMessages((prev) => {
        // #402 (D4): key-aware routing. When the bridge stamps a
        // serverMessageId and a DIFFERENT projection entry already carries
        // that key (a resync-merged tail event the stream is re-delivering),
        // the live stream's copy wins. The keyed entry is ADOPTED as the
        // active message (id := agentMsgId) — NOT dropped-into and orphaned:
        // every later UNKEYED update (the artifact-text path never carries
        // the key) must keep routing to the active message, or the turn's
        // live text is silently lost (lifecycle-review finding 1/2). The
        // placeholder merges into the adopted entry with stream-wins text
        // precedence; one entry per serverMessageId, no orphan, no duplicate.
        const key = updates.serverMessageId;
        if (key !== undefined) {
          // Role-guarded adoption (gate round): only an AGENT entry may be
          // adopted as the active agent message — a keyed USER entry (a
          // recorded user event the stream somehow re-references) falls
          // through to the active-message update rather than merging agent
          // stream content into a user bubble.
          const existingIdx = prev.findIndex((m) => m.serverMessageId === key && m.id !== agentMsgId && m.role === "agent");
          if (existingIdx !== -1) {
            const existing = prev[existingIdx]!;
            const placeholder = prev.find((m) => m.id === agentMsgId);
            // gate HIGH (the adoption branch's own deletion hole): when the
            // placeholder ITSELF carries a sole-carrier ADOPTED key (the
            // explicit ADOPTED_MARKER — see the symbol's contract), consuming
            // it here would delete that key's content exactly as the
            // fall-through restamp once did. Re-materialize it first.
            const placeholderKey = placeholder?.serverMessageId;
            // AGENT-ONLY sole-carrier check via the shared predicate (gate
            // round: two inline copies of the same predicate invited drift).
            const placeholderIsSoleAgentCarrier =
              placeholder !== undefined && placeholderKey !== undefined && placeholderKey !== key &&
              ADOPTED_MARKER in placeholder &&
              isSoleAgentCarrier(prev, placeholderKey, agentMsgId);
            let rematerializedFromPlaceholder: ChatMessage | undefined;
            if (placeholderIsSoleAgentCarrier) {
              rematerializedFromPlaceholder = unmarkedCopy(placeholder!, rematerializedId!);
            }
            const adopted: ChatMessage = {
              ...existing,
              // gate HIGH: when the placeholder carries a PREVIOUSLY ADOPTED
              // key (re-materialized above), its text is that key's content —
              // already preserved in its own entry. Letting it spread here
              // would CORRUPT this key's recorded copy with the other key's
              // text. Everything else (thinking, stream flags) still flows;
              // the unmarked case keeps the full placeholder spread.
              ...(rematerializedFromPlaceholder && placeholder
                ? (({ text: _previousKeyText, ...rest }: ChatMessage) => rest)(placeholder)
                : placeholder),
              ...updates,
              id: agentMsgId,
              serverMessageId: key,
              // Pair preservation (gate round): the bridge pair is re-pinned
              // explicitly — a spread carrying an explicit undefined (a
              // future update shape) must never strip the identity or the
              // floor contribution from the adopted entry. The placeholder's
              // stream-received stamp is the LAST fallback, but ONLY when it
              // belongs to THIS key (gate round: when the placeholder
              // previously carried a DIFFERENT key — a prior adoption or
              // restamp — its serverTime is THAT key's stamp; inheriting it
              // here would cross-contaminate the floor identities).
              serverTime: updates.serverTime ?? existing.serverTime ?? (placeholder?.serverMessageId === key ? placeholder.serverTime : undefined),
              timestamp: existing.timestamp,
            };
            // The EXPLICIT adoption marker (gate round): pure, transient,
            // spread-surviving, never persisted — see ADOPTED_MARKER.
            (adopted as ChatMessage & { [ADOPTED_MARKER]?: true })[ADOPTED_MARKER] = true;
            // Stream-wins text precedence: an empty accumulated placeholder
            // text never erases the stored copy.
            if (adopted.text === "" && existing.text !== "") adopted.text = existing.text;
            // Single-pass, position-stable rebuild: the placeholder drops
            // wherever it sits, the keyed entry is replaced in place by the
            // adopted active message — no index arithmetic to get wrong
            // (synthesis splice-hazard finding). POSITIONAL INVARIANT (gate
            // round): the adopted active OCCUPIES existing's slot and the
            // re-materialized copy (when there was one) occupies the
            // placeholder's slot — each SLOT keeps its position while the
            // content moves between them; the transcript's timeline order
            // is a slot property here, never re-sorted in the merge.
            return prev.flatMap((m) => {
              // The placeholder's slot carries the re-materialized entry
              // when there was one (gate HIGH) — otherwise it drops.
              if (m.id === agentMsgId) return rematerializedFromPlaceholder ? [rematerializedFromPlaceholder] : [];
              // Exact-entry match (gate finding: the rebuild must not match
              // BROADLY by key — only the found entry is adopted).
              if (m.id === existing.id) return [adopted];
              return [m];
            });
          }
          // A NEW distinct key with no matching entry falls through to the
          // active-message update below: the live aggregate keeps the LATEST
          // event's key and serverTime (the turn's floor identity) by
          // deliberate overwrite — earlier per-event ids are recorded
          // server-side and may re-appear as labeled recorded entries after
          // a resync (visible duplication, the EventRef asymmetry).
          //
          // ONE exception (gate HIGH): when the active message is the SOLE
          // carrier of a PREVIOUSLY ADOPTED key (the adoption above folded
          // the keyed entry into it), restamping would silently delete that
          // key's last entry from the transcript. ADOPTED is distinguishable
          // from merely STAMPED EXPLICITLY: the adoption path stamps the
          // ADOPTED_MARKER symbol onto the message object (a pure,
          // transient, never-persisted property — symbols survive object
          // spreads so the marker persists through every restamp, and
          // JSON.stringify drops them so the store never sees it). The
          // adopted content is re-materialized as its own keyed entry
          // (pre-update snapshot, id allocated OUTSIDE the updater per the
          // pure-updater discipline) so the active can take the new key
          // without loss. An active that adopted once stays marked through
          // every later restamp, so a THIRD distinct key re-materializes the
          // second exactly as the second re-materialized the first (probed
          // by UT-402-028's three-key sequence; no key's content is ever the
          // sole carrier on the active when a new key arrives).
          const activeEntry = prev.find((m) => m.id === agentMsgId);
          const activeKey = activeEntry?.serverMessageId;
          if (
            activeKey !== undefined && activeKey !== key &&
            ADOPTED_MARKER in (activeEntry as object) &&
            // The shared sole-AGENT-carrier predicate (gate round: two
            // inline copies of the same predicate invited drift).
            isSoleAgentCarrier(prev, activeKey, agentMsgId)
          ) {
            // The UNMARKED copy via the shared helper (OCR round: the
            // spread/id/unmark pattern was duplicated inline here and in
            // the adoption branch).
            const rematerialized = unmarkedCopy(activeEntry!, rematerializedId!);
            // The restamp SHARES the plain path's floor-purity rule (gate
            // HIGH: a bare spread here bypassed it — a new key without its
            // own serverTime inherited the previous key's stamp).
            const restamped = restampActive(prev, agentMsgId, updates);
            // The insertion index is guarded (gate round: an unguarded -1
            // would make slice(0, -1) silently DROP the last entry —
            // unreachable by construction, guarded anyway).
            const at = restamped.findIndex((m) => m.id === agentMsgId);
            return at === -1
              ? [...restamped, rematerialized]
              : [...restamped.slice(0, at), rematerialized, ...restamped.slice(at)];
          }
        }
        return restampActive(prev, agentMsgId, updates);
      });
    };

    // ONE contentless-placeholder settle — the follow-up
    // catch and the A2A catch share it; existing content stands.
    const noteContentless = (note: string): void => {
      setMessages((prev) => prev.map((m) =>
        m.id === agentMsgId && !m.text
          ? { ...m, text: note }
          : m));
    };

    // #397: the terminal follow-up branch (ADR-014 Rev 1 rule 11). It
    // splits AFTER the placeholder agent message exists but BEFORE the
    // pendingContext merge — deferred investigation context must never
    // inflate the follow-up question (the server enforces the 8192-byte
    // budget on the question alone). A single tools/call has no A2A stream,
    // so the stream-epoch machinery does not apply; the branch-local fenced
    // updateAgent + the shared abortRef carry the lifecycle and
    // dispose-mid-flight fences (a late answer never enters a retired
    // conversation and never settles streaming state post-dispose).
    if (options?.followup) {
      const { client, rrId, onOutcome } = options.followup;
      const controller = new AbortController();
      abortRef.current = controller;
      // Parity with the A2A branch catch:
      // true once the wire-catch REPORTED the error outcome (a specific
      // surface, e.g. the blocked alert, may exist); a throw from the settle
      // below keeps it. A throw from onOutcome itself never sets the flag —
      // the generic fallback is then correct (UT-CONSOLE-418-003 pins it).
      let followupErrorSurfaced = false;
      // Ensemble 2/4 (run4 sibling sweep): ONE reporting helper — every
      // outcome report routes through it; an ERROR report marks a specific
      // surface, so a later tail throw keeps it (A2A catch parity).
      // Ensemble 3 MEDIUM 2/4: only ERROR outcomes mark a specific error
      // surface — refused/answered surface no error, so a later tail throw
      // after them correctly takes the generic fallback.
      const reportOutcome = (outcome: FollowupSendOutcome): void => {
        onOutcome?.(outcome);
        if (outcome.kind === "error") followupErrorSurfaced = true;
      };
      // ONE live-failure settle — the wire catch and the tail catch's
      // generic arm share it: the banner carries the failure (the caller's
      // specific message for wire failures, the generic for unknown tail
      // throws), the bubble carries the neutral not-delivered note via
      // noteContentless (content-preserving; the identical text never hits
      // both surfaces).
      const settleFollowupLiveFailure = (banner: string): void => {
        setError(banner);
        updateAgent({ isStreaming: false });
        noteContentless(FOLLOWUP_NOT_DELIVERED_MESSAGE);
      };
      try {
        // Grounded round-8 (connectionStatus parity): the follow-up wire
        // exchange manages connectionStatus like every sibling send path —
        // "connected" while the round-trip is in flight, "idle" when the
        // OWNING send settles (the finally's ownership check keeps a
        // superseded send from clobbering its successor's status).
        setConnectionStatus("connected");
        // OCR round-2 fb3cc491: the per-send signal is wired INTO the wire
        // request — a superseding send or cancelStream aborts the in-flight
        // request itself, not merely the result.
        // Grounded round-8 (dedup): ONE helper owns the callTool round-trip —
        // the try/catch, the fence-first catch (round-7 F11: only a CURRENT,
        // non-aborted failure settles the placeholder; aborted/retired
        // returns "fenced" and the finally's ownership logic settles its own
        // placeholder), and the error-message normalization. The first call
        // and the adopt-and-retry share it; the throw contract can no longer
        // drift between the two arms.
        const callFollowupQuery = (): Promise<McpResult | "settled"> =>
          client.callTool("kubernaut_followup_query", { rr_id: rrId, question: text }, { signal: controller.signal })
            .catch((err: unknown): McpResult | "settled" => {
              // Fences first (round-7 F11): an aborted (superseded/
              // cancelled) or retired send settles via the finally's
              // ownership logic — its placeholder gets the "not delivered"
              // note, never the failure text. The log fires for retired/
              // rotated failures (never aborted teardowns) — log-then-
              // surface parity with the three catches.
              if (!controller.signal.aborted) console.error("follow-up query wire failed", err);
              if (controller.signal.aborted) return "settled";
              if (!(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return "settled";
              // Grounded round-8: a wired callback can throw a non-Error —
              // normalize so the outcome contract always carries a string.
              const message = err instanceof Error ? err.message : String(err);
              reportOutcome({ kind: "error", message });
              // One message, two roles — the banner carries the SPECIFIC
              // failure (A2A onError parity: friendlyError of the message),
              // the bubble the neutral note. Never the identical text on
              // both surfaces.
              settleFollowupLiveFailure(friendlyError(message));
              return "settled";
            });
        let result: McpResult;
        {
          const outcome = await callFollowupQuery();
          if (outcome === "settled") return true;
          result = outcome;
        }
        // Grounded round-10: ONE dead-send fence helper — the three copies
        // (post-first-call, pre-retry, post-retry) cannot drift.
        const isDeadSend = (): boolean =>
          controller.signal.aborted
          || !(authCtx?.lifecycle?.isCurrent() ?? true)
          || !isCurrentConversation();
        // Fences BEFORE the adopt-and-continue (post-implementation review,
        // async-lifecycle finding 3): an aborted or retired send never
        // adopts a session and never re-dispatches after a cancel — the
        // reuse check below must not run on a dead send.
        if (isDeadSend()) return true;
        // kubernaut#2884 owner decision 1: adopt-and-continue on the typed
        // reuse rejection — the carried session id is adopted and the
        // pending question delivered exactly once more. Never a
        // re-initialize loop, never a dispose of a session another tab may
        // be using; the in-flight variant carries no id and never adopts.
        const reuse = parseFollowupReuseRejection(result.error);
        if (reuse) {
          client.adoptSession(reuse.sessionId);
          // OCR round-4 high: the RETRY round-trip gets the same throw
          // contract as the first call — via the SAME helper, so the arms
          // cannot drift.
          const retry = await callFollowupQuery();
          if (retry === "settled") return true;
          result = retry;
          // Re-fence after the retry round-trip: a cancel during it must
          // still discard the late answer.
          if (isDeadSend()) return true;
        }
        if (result.stale) {
          reportOutcome({ kind: "error", message: "session-expired" });
          updateAgent({
            isStreaming: false,
            text: "The follow-up session is no longer active; ask again to open a new one.",
          });
          return true;
        }
        if (result.authenticationRequired) {
          reportOutcome({ kind: "error", message: "unauthenticated" });
          updateAgent({ isStreaming: false, text: "The follow-up query was rejected: authentication is required." });
          return true;
        }
        if (result.error) {
          reportOutcome({ kind: "error", message: result.error.message });
          updateAgent({ isStreaming: false, text: `Follow-up query failed: ${result.error.message}` });
          return true;
        }
        const parsed = parseFollowupQueryResult(result.result);
        if (!parsed) {
          reportOutcome({ kind: "error", message: "malformed-response" });
          updateAgent({ isStreaming: false, text: "Follow-up query failed: the server returned a malformed response." });
          return true;
        }
        if (parsed.refused) {
          // AC-6: a refusal with a reason renders it verbatim; an EMPTY
          // reason renders by its anomaly name, an ABSENT one the
          // out-of-context fallback — never fabricate a reason the record
          // does not carry. The composer stays enabled for the next
          // question.
          reportOutcome({ kind: "refused" });
          updateAgent({
            isStreaming: false,
            text: refusalText(parsed.refusalReason),
          });
          return true;
        }
        reportOutcome({ kind: "answered" });
        // Grounded round-5: parseFollowupQueryResult extracts the server's
        // asOfTerminal marker — surface it under the answer instead of
        // discarding it (the audit trail's "Context as of" is the
        // record-side home; this is the chat-side honesty).
        updateAgent({
          isStreaming: false,
          text: parsed.asOfTerminal ? `${parsed.answer ?? ""}\n\nAs of terminal: ${parsed.asOfTerminal}` : (parsed.answer ?? ""),
        });
        return true;
      } catch (err) {
        // Diagnosability for real failures, matching the A2A catches: the
        // log fires for retired/rotated sends and live ones — NEVER for
        // aborted teardowns (a cancel or supersede is an expected exit).
        if (!controller.signal.aborted) console.error("follow-up dispatch tail failed", err);
        if (controller.signal.aborted || !(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return true;
        // a fully-surfaced specific error
        // stands — the generic message is last-resort only (A2A parity).
        if (followupErrorSurfaced) {
          updateAgent({ isStreaming: false });
          // a throw before
          // the wire-catch's note leaves the placeholder contentless — the
          // finally's not-delivered note is written here, existing content
          // stands.
          noteContentless(FOLLOWUP_NOT_DELIVERED_MESSAGE);
          return true;
        }
        settleFollowupLiveFailure(FOLLOWUP_DISPATCH_FAILED_MESSAGE);
        return true;
      } finally {
        // Ownership check (post-implementation review, async-lifecycle
        // finding 1): settle isStreaming ONLY when this send still owns the
        // shared abortRef AND was not aborted — a superseding send (newer
        // controller in abortRef) or cancelStream (settles itself) must not
        // have a late follow-up finally clear the flag mid-stream.
        // #402 merge note: the TRACKED setter is used on every arm (the
        // set-time ref sync is the only setter — the belt-and-suspenders
        // effect was removed as dead code that could undo the sync).
        const owner = abortRef.current === controller && !controller.signal.aborted;
        if (owner && isCurrentConversation() && (authCtx?.lifecycle?.isCurrent() ?? true)) {
          setIsStreamingTracked(false);
          setConnectionStatus("idle");
        } else {
          // OCR round-2 fb3cc491: a superseded/aborted/retired send must
          // never leave its placeholder stuck as a streaming bubble —
          // settle it honestly with a not-delivered note when no content
          // was applied (a completed arm already wrote its text).
          setMessages((prev) => prev.map((m) =>
            m.id === agentMsgId && m.isStreaming
              ? { ...m, isStreaming: false, text: m.text || FOLLOWUP_NOT_DELIVERED_MESSAGE }
              : m));
          // Grounded round-9/11 (CR3): a send that ends non-owner because
          // the LIFECYCLE RETIRED mid-flight (no supersede, no cancelStream)
          // strands the hook-level state — nothing else will reset it. The
          // reset requires CONTROLLER OWNERSHIP too: a late send from a
          // superseded conversation must never clear the flags a successor
          // send in the current conversation still owns.
          if (abortRef.current === controller && (!isCurrentConversation() || !(authCtx?.lifecycle?.isCurrent() ?? true))) {
            setIsStreamingTracked(false);
            setConnectionStatus("idle");
          }
        }
      }
    }

    let effectiveText = text;
    if (pendingContextRef.current.length > 0 && !options?.silent) {
      const ctx = pendingContextRef.current.join('\n');
      effectiveText = `${ctx}\n\n${text}`;
      pendingContextRef.current = [];
      savePendingContext([], storage);
    }

    const request = buildStreamRequest(effectiveText, contextIdRef.current);
    const controller = new AbortController();
    abortRef.current = controller;
    // CodeRabbit #360 round 6 (r4939633150): the stream epoch — bumped on
    // EVERY send. Investigation-scoped responses that were pending across
    // a rotation are fenced to their rrId (round 6), but a newer
    // investigation's stream starts BEFORE its rr is live-observed; the
    // epoch closes that window by fencing the response to the exact
    // stream it was dispatched against (cancelStream is unrecoverable —
    // it aborts whatever stream is current).
    streamEpochRef.current += 1;

    const DISCOVERY_PHASE_PATTERN = /discover.*workflow|remediation option|available workflow|searching.*workflow/i;

    const handleEvent = (event: A2AEvent) => {
      // Ensemble 2/4 (abort-fence sweep completion): a superseded/cancelled
      // send's late event must not write state (the error banner included)
      // into the successor's live conversation.
      if (controller.signal.aborted || !(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
      // Delivery evidence for the not-delivered note gate.
      streamDelivered = true;

      if (event.kind === "artifact-update") {
        // A malformed parts array (non-array or null elements) must not
        // throw at the find/filter dereferences below — the guarded
        // spelling feeds every artifact arm.
        const artifactParts = Array.isArray(event.artifact.parts)
          ? event.artifact.parts.filter((p) => p != null)
          : [];
        const dataPart = artifactParts.find(
          (p): p is DataPart => p.kind === "data"
        );

        const isDecision = event.artifact.metadata?.schema === "investigation_summary" ||
          event.artifact.metadata?.type === "decision" ||
          event.artifact.metadata?.type === "investigation_summary";

        if (dataPart && isDecision) {
          const textFallback = textPartsToString(event.artifact.parts);

          // kubernaut-console#90 (F-12): the previous `as unknown as
          // InvestigationSummary` type assertion performed zero runtime
          // validation -- a wrong-shape (but JSON-valid) payload would
          // silently propagate `undefined` fields into RCAData/ChatMessage.
          // isInvestigationSummary() already existed as a unit-tested
          // validator but was never called from production code; it now
          // gates this block for real.
          const rawData = dataPart.data;
          if (!isInvestigationSummary(rawData)) {
            console.error("[a2a] investigation_summary artifact failed shape validation; discarding structured fields", rawData);
            // a specific error surfaced — the dispatch catch must not overwrite it.
            streamErrorSurfaced = true;
            setError("Received a malformed investigation summary from the server. Some details may be missing.");
            setCurrentPhase((prev) => maxChatPhase(prev, "decision") ?? "decision");
            updateAgent({
              phase: "decision",
              text: textFallback,
              thinking: [...thinkingRef.current],
              thinkingLabel: undefined,
            });
            artifactRef.current = "";
            terminalReceivedRef.current = true;
            return;
          }

          const payload: InvestigationSummary = rawData;
          const payloadRrId = asNullableString(payload.rr_id) ?? undefined;
          const payloadSignalName = asNullableString(payload.signal_name) ?? undefined;
          const payloadClusterId = asNullableString(payload.cluster_id) ?? undefined;

          const updates: Partial<ChatMessage> = { phase: "decision", thinking: [...thinkingRef.current], thinkingLabel: undefined };
          setCurrentPhase((prev) => maxChatPhase(prev, "decision") ?? "decision");

          const metaRrId = asNullableString(event.artifact.metadata?.rr_id) ?? undefined;
          if (metaRrId) {
            updates.rrId = metaRrId;
            recordLiveRrId(metaRrId);
          }

          if (payload.rca) {
            const parsedNamespace = parseRcaNamespace(
              payload.rca.target,
              payload.namespace,
              payload.rca.namespace,
            );

            const { tokenMetricsAvailable, metricsPending } = rcaMetrics(
              payload.rca,
              event.artifact.metadata?.schema === "early_rca",
              payload.options !== undefined,
              observedToolCallsRef.current,
            );

            updates.rca = toRcaData(payload.rca, {
              summary: asNullableString(payload.summary) ?? textFallback,
              rrId: payloadRrId,
              signalName: payloadSignalName,
              namespace: parsedNamespace,
              clusterId: payloadClusterId,
              tokenMetricsAvailable,
              metricsPending,
            });
          }

          if (payloadRrId) {
            updates.rrId = payloadRrId;
            recordLiveRrId(payloadRrId);
          }
          if (payloadSignalName) {
            updates.alertName = payloadSignalName;
          }
          const payloadNamespace = asNullableString(payload.namespace) ?? asNullableString(payload.rca?.namespace);
          if (payloadNamespace) {
            updates.namespace = payloadNamespace;
          }
          const payloadTarget = asNullableString(payload.rca?.target);
          if (payloadTarget) {
            updates.resource = payloadTarget;
          }
          if (payloadClusterId) {
            updates.clusterId = payloadClusterId;
          }

          if (Array.isArray(payload.options)) {
            const mappedOptions = payload.options
              .map(toWorkflowOption)
              .filter((o): o is WorkflowOption => o !== undefined);
            // An ALL-rejected non-empty list is wire garbage, not a
            // no-matches result — prior valid options survive; only a
            // genuinely empty list clears (a wire no-matches result).
            if (mappedOptions.length > 0 || payload.options.length === 0) {
              updates.workflowOptions = mappedOptions;
            }
          }

          if (payload.searched_target && payload.signal_target) {
            const dt = payload.searched_target;
            const st = payload.signal_target;
            const targetsMatch = dt.kind === st.kind && dt.name === st.name && dt.api_version === st.api_version;
            if (!targetsMatch) {
              updates.targetDivergence = {
                discoveryTarget: { apiVersion: dt.api_version, kind: dt.kind, name: dt.name, namespace: dt.namespace },
                signalTarget: { apiVersion: st.api_version, kind: st.kind, name: st.name, namespace: st.namespace },
              };
            }
          }

          updates.text = "";
          artifactRef.current = "";
          terminalReceivedRef.current = true;
          updateAgent(updates);
        } else if (dataPart && event.artifact.metadata?.type === "execution_progress") {
          const epData = dataPart.data;
          // A null/non-record data part abstains the whole update — the
          // dereference below must not throw on a placeholder artifact.
          // Residual: an unverifiable artifact also skips the terminal
          // flag; a later connection blip may then show "connection
          // lost" for an execution that completed (pre-fix the same
          // event threw and ALSO skipped the flag).
          if (!isRecord(epData)) return;

          const artifactPhase = asNullableString(epData.current_phase) ?? "";
          const isTerminal = artifactPhase === "Completed" || artifactPhase === "Failed";
          if (isTerminal) {
            terminalReceivedRef.current = true;
          }

          const mappedPhase: ChatMessage["phase"] = artifactPhase === "Failed" ? "failed"
               : isTerminal ? "complete"
               : artifactPhase === "Verifying" ? "verifying"
               : "remediation";

          const updates: Partial<ChatMessage> = { phase: mappedPhase };
          setCurrentPhase((prev) => maxChatPhase(prev, mappedPhase) ?? mappedPhase);

          const rrName = asNullableString(epData.rr_name);
          if (rrName) {
            updates.rrId = rrName;
            recordLiveRrId(rrName);
          }
          const epClusterId = asNullableString(epData.cluster_id);
          if (epClusterId) {
            updates.clusterId = epClusterId;
          }

          const swRaw = event.artifact.metadata?.stabilization_window;
          if (swRaw) {
            const sw = parseDuration(swRaw);
            if (sw > 0) updates.stabilizationWindow = sw;
          }

          // The normalized value gates the parse — an abstained
          // non-string never reaches Date.
          const startedAt = asNullableString(epData.started_at);
          if (startedAt && artifactPhase === "Verifying") {
            const ts = new Date(startedAt).getTime();
            if (!Number.isNaN(ts)) updates.verifyingStartedAt = ts;
          }

          updateAgent(updates);
        } else {
          const text = textPartsToString(event.artifact.parts);
          if (event.append === false) {
            artifactRef.current = text;
          } else {
            artifactRef.current += text;
          }
          updateAgent({ text: artifactRef.current });
        }
      }

      if (event.kind === "status-update") {
        if (event.metadata) console.debug("[useChat] status-update metadata:", JSON.stringify(event.metadata));
        handleStatusEvent(event, updateAgent, { agentMsgId });
      }
    };

    const handleStatusEvent = (
      event: StatusUpdateEvent,
      update: (u: Partial<ChatMessage>) => void,
      target: { agentMsgId: string },
    ) => {
      const metaType = event.metadata?.type;

      // #402 (D4): capture the bridge identity when the upstream
      // kubernaut#2903 message_id bridge ships — present keys stamp the
      // active agent message; absent keys (every pre-bridge deployment)
      // change nothing. The event's own RFC3339 timestamp is the server
      // time; it is the only `after` floor the resync may ever send (D3).
      // SCOPE (gate near-miss, dispositioned): the stamp lives here — the
      // STATUS-UPDATE metadata path, the surface the kubernaut#2903
      // EventBridge emission contract defines. Artifact-update events carry
      // artifact payloads, not status metadata; if the bridge ever places
      // message_id on artifacts too, extend this capture there in the same
      // change (verify placement against the upstream bridge when it ships).
      // REJECTED SHAPES (gate rounds, sibling-consistent with the store):
      // a whitespace-only id is an unkeyable blank (trim-gated, exactly
      // like isCompleteBridgePair), and a serverTime that is not a full
      // RFC3339 shape does not stamp (a non-shape time would create a
      // half-pair the save-side all-or-nothing predicate drops anyway —
      // better to never stamp it; the id alone still routes the keyed merge).
      // The id is stored RAW (gate round: the trim GATE tests keyability,
      // it does not normalize identity — the stream stamp and the resynced
      // event's key must match byte-for-byte or adoption and dedupe miss;
      // the adapter keeps the server's bytes on both paths).
      // EVENT-KIND-SCOPED, not metadata-type-scoped (gate round): this
      // handler IS the status-update path — the surface the kubernaut#2903
      // EventBridge emission contract defines — and the bridge stamps
      // message_id on BOTH metadata classes it emits here ("status" AND
      // "output" message content: UT-402-009/010 pin both). A metadata.type
      // gate was tried and REVERTED (it broke the output-class stamp).
      // The trim gate is the SHARED nonEmptyString predicate (gate round:
      // an inline copy duplicated its definition).
      const stampedMessageId = nonEmptyString(event.metadata?.message_id);
      if (stampedMessageId !== undefined) {
        const stamp: Partial<ChatMessage> = { serverMessageId: stampedMessageId };
        // The FULL pair predicate (CodeRabbit: the calendar-validating
        // definition — a normalizable impossibility like 2026-02-30 never
        // stamps; the same predicate the store validates with, so the two
        // layers agree at stamp time).
        if (typeof event.status?.timestamp === "string" && isValidRFC3339Timestamp(event.status.timestamp)) stamp.serverTime = event.status.timestamp;
        update(stamp);
      }

      if (event.metadata?.rr_id && typeof event.metadata.rr_id === "string") {
        const incomingRrId = event.metadata.rr_id;
        if (activeRrIdRef.current && activeRrIdRef.current !== incomingRrId) {
          setCurrentPhase(undefined);
          setInvestigationStartTime(undefined);
        }
        activeRrIdRef.current = incomingRrId;
        recordLiveRrId(incomingRrId);
        setInvestigationStartTime((prev) => prev ?? Date.now());
        const rrUpdate: Partial<ChatMessage> = { rrId: event.metadata.rr_id };
        // Contract: every STRING field this block stamps is
        // asNullableString-normalized — typed ChatMessage fields never
        // carry an unvalidated value; stabilization_window abstains
        // inside parseDuration.
        const metaAlertName = asNullableString(event.metadata.alert_name);
        if (metaAlertName) rrUpdate.alertName = metaAlertName;
        const metaNamespace = asNullableString(event.metadata.namespace);
        if (metaNamespace) rrUpdate.namespace = metaNamespace;
        const metaClusterId = asNullableString(event.metadata.cluster_id);
        if (metaClusterId) rrUpdate.clusterId = metaClusterId;
        const metaTarget = asNullableString(event.metadata.target);
        if (metaTarget) {
          rrUpdate.resource = formatResourceDisplay(
            asNullableString(event.metadata.kind) ?? undefined,
            metaTarget,
          );
        }
        if (event.metadata.phase) {
          // CRD-vocabulary map; unknown names (and the dropped
          // Investigating display name, which the backend never emits)
          // fall through to the ?? "investigation" below.
          const phaseMap: Record<string, ChatMessage["phase"]> = {
            Pending: "investigation",
            Processing: "investigation",
            Analyzing: "investigation",
            AwaitingApproval: "decision",
            Executing: "remediation",
            Verifying: "verifying",
            Blocked: "failed",
            Cancelling: "remediation",
            Completed: "complete",
            Failed: "failed",
            TimedOut: "timed_out",
            Skipped: "complete",
            Cancelled: "complete",
          };
          const metaPhase = asNullableString(event.metadata.phase);
          // Own-property lookup: a near-miss key ("__proto__", "toString")
          // would resolve to an inherited truthy value and stamp a
          // non-phase into the typed field.
          rrUpdate.phase = (metaPhase && Object.hasOwn(phaseMap, metaPhase) ? phaseMap[metaPhase] : undefined) ?? "investigation";
          setCurrentPhase((prev) => maxChatPhase(prev, rrUpdate.phase) ?? rrUpdate.phase);

          if (metaPhase === "Verifying" || metaPhase === "Executing") {
            const swRaw = event.metadata.stabilization_window;
            if (swRaw) {
              const sw = parseDuration(swRaw);
              if (sw > 0) rrUpdate.stabilizationWindow = sw;
            }
            // The normalized value gates the parse — an abstained
            // non-string never reaches Date.
            const startedAt = asNullableString(event.metadata.started_at);
            if (startedAt) {
              const ts = new Date(startedAt).getTime();
              if (!Number.isNaN(ts)) rrUpdate.verifyingStartedAt = ts;
            }
          }
        }
        update(rrUpdate);
      }

      if (metaType === "keepalive") return;

      // A stale session or retired conversation abstains from every status
      // branch below — malformed approval payloads included: a dead stream
      // never raises the error banner in the successor conversation (AC-12).
      if (!(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;

      if (metaType === "approval_request") {
        try {
          const msgText = textPartsToString(event.status.message?.parts);
          const parsed = JSON.parse(msgText);
          // kubernaut-console#90 (F-12): approval_request is
          // operator-decision-critical -- a JSON-syntax-valid but
          // wrong-shape payload must surface visibly, not silently vanish.
          if (!isApprovalRequest(parsed)) {
            console.error("[a2a] approval_request payload failed shape validation", parsed);
            // a specific error surfaced — the dispatch catch must not overwrite it.
            streamErrorSurfaced = true;
            setError("Received a malformed approval request from the server. Please check the RemediationRequest directly before approving.");
            return;
          }
          // The transcript carries ONLY the durable lightweight reference
          // marker — never the approval card. The full payload (including
          // any review_token) is DISCARDED here: card content and the
          // decision binding come solely from the authoritative
          // `kubernaut_get_approval_request` read that gates the
          // permission-checked side card (a decision binds to the read the
          // reviewer saw).
          //
          // The marker write is IDEMPOTENT — when the status-path fetch
          // already converged a marker for this RAR (it can append its own
          // `approval-<rar>` message before this SSE artifact lands), the
          // artifact must not stamp a SECOND one.
          const rarUid = asNullableString(parsed.rarUid) ?? undefined;
          setMessages((prev) => {
            // Turn-scoped, uid-keyed dedup: a re-armed round converges onto
            // the in-turn marker's own message (never a second marker).
            // Ordering contract: DD R3/R4.
            const lastUserIdx = prev.findLastIndex((m) => m.role === "user");
            const scanFloor = Math.max(lastUserIdx, 0);
            let inTurnMarkerIdx = -1;
            for (let i = prev.length - 1; i >= scanFloor; i--) {
              if (prev[i].approvalRef?.ref === parsed.name) { inTurnMarkerIdx = i; break; }
            }
            if (inTurnMarkerIdx !== -1) {
              const markerUid = prev[inTurnMarkerIdx].rarUid;
              const resolutionUid = asNullableString(prev[inTurnMarkerIdx].approvalResolution?.rarUid) ?? undefined;
              if (markerUid !== undefined && isSameApprovalRound(markerUid, rarUid)) return prev;
              if (markerUid === undefined && rarUid === undefined) return prev;
              // An uid-LESS marker ADOPTS the request's uid; a same-round
              // resolution (its own rarUid matching) survives the adoption.
              const keepResolution = markerUid === undefined && resolutionUid === rarUid;
              const writeIdx = inTurnMarkerIdx;
              return prev.map((m, i) => (i === writeIdx
                ? { ...m, approvalRef: liveRarApprovalRef(parsed.name), approvalResolution: keepResolution ? prev[writeIdx].approvalResolution : undefined, rarUid }
                : m));
            }
            const writeIdx = prev.findIndex((m) => m.id === target.agentMsgId);
            if (writeIdx === -1) return prev;
            return prev.map((m, i) => (i === writeIdx
              // The re-arm write drops whatever pair the message carried
              // (the fresh round is PENDING); rarUid is set-or-clear.
              ? { ...m, approvalRef: liveRarApprovalRef(parsed.name), approvalResolution: undefined, rarUid }
              : m));
          });
        } catch {
          // Non-JSON approval_request payload
        }
        return;
      }

      if (metaType === "approval_request_resolved") {
        try {
          const msgText = textPartsToString(event.status.message?.parts);
          const parsed = JSON.parse(msgText);
          if (!isApprovalResolution(parsed)) {
            console.error("[a2a] approval_request_resolved payload failed shape validation", parsed);
            // a specific error surfaced — the dispatch catch must not overwrite it.
            streamErrorSurfaced = true;
            setError("Received a malformed approval resolution from the server.");
            return;
          }
          // The resolution converges onto the message carrying the approval
          // MARKER for this RAR — whichever path created it (the SSE
          // artifact's turn message or the status-fetch's appended
          // `approval-<rar>` message) — so the transcript marker AND the
          // side card (whose resolution derives from the marker message)
          // both show it and the card stops offering decisions on a decided
          // request. Falls back to the active agent message when no marker
          // exists yet (the pre-split behavior).
          const rarUid = asNullableString(parsed.rarUid) ?? undefined;
          setMessages((prev) => {
            // The CANDIDATE is the single newest name-matching marker; its
            // uid selects the branch — a mismatch ABSTAINS (DD R4).
            const idx = prev.findLastIndex((m) => m.approvalRef?.ref === parsed.name);
            if (idx !== -1) {
              if (!isSameApprovalRound(prev[idx].rarUid, rarUid)) return prev;
              // The stamp never BACK-FILLS the marker's uid — identity
              // comes from the mint, never the stamp.
              const updated = [...prev];
              updated[idx] = { ...updated[idx], approvalResolution: parsed };
              return updated;
            }
            // Stamp the MARKER together with the resolution. Without it, a
            // resolution arriving before any marker strands the resolution
            // on the turn message while the marker later lands elsewhere —
            // the ref+resolution same-message match (sideCardResolution,
            // AgentBubble) never converges. rarUid is set-or-clear.
            return prev.map((m) => (m.id === target.agentMsgId ? { ...m, approvalRef: liveRarApprovalRef(parsed.name), approvalResolution: parsed, rarUid } : m));
          });
        } catch {
          // Non-JSON approval_request_resolved payload
        }
        return;
      }

      if (metaType === "problem_resolved") {
        update({ recoverySignal: "problem_resolved" });
        return;
      }

      if (metaType === "verification_step") {
        const stepName = asNullableString(event.metadata?.step);
        const stepStatusRaw = asNullableString(event.metadata?.step_status);
        // Contract: a non-member step/status abstains the whole update.
        if (!stepName || !Object.hasOwn(VERIFICATION_STEP_NAMES, stepName)) return;
        if (!stepStatusRaw || !Object.hasOwn(VERIFICATION_STEP_STATUSES, stepStatusRaw)) return;
        // Post-validation narrowing: membership is proven above.
        const step = stepName as VerificationStepName;
        const stepStatus = stepStatusRaw as VerificationStepStatus;

        const newStep: VerificationStep = {
          step,
          status: stepStatus,
          detail: asNullableString(event.metadata?.detail) ?? undefined,
          elapsedSeconds: typeof event.metadata?.elapsed_s === "number" && Number.isFinite(event.metadata.elapsed_s) ? event.metadata.elapsed_s : undefined,
          retryCount: typeof event.metadata?.retry_count === "number" && Number.isFinite(event.metadata.retry_count) ? event.metadata.retry_count : undefined,
          updatedAt: Date.now(),
        };

        setMessages((prev) => {
          // Route by the ACTIVE agent id (CodeRabbit): after an adoption the
          // active message sits in the ADOPTED slot, not last — a last-agent
          // scan would update a later restored entry instead. The ref is set
          // at placeholder creation (the send's own agentMsgId; adoption
          // keeps that id) and DELIBERATELY PERSISTS past stream completion
          // — the active message remains the routing target until the next
          // send replaces it or cancelStream/clearHistory retires it; a
          // post-completion verification step still belongs to that turn.
          // The last-agent scan is the FALLBACK only for flows with no
          // placeholder yet (pre-send restores).
          let targetIdx = -1;
          const activeId = activeAgentMsgIdRef.current;
          if (activeId !== null) targetIdx = prev.findIndex((m) => m.id === activeId);
          if (targetIdx === -1) {
            targetIdx = prev.length - 1;
            while (targetIdx >= 0 && prev[targetIdx].role !== "agent") targetIdx--;
          }
          if (targetIdx === -1) return prev;
          const msg = prev[targetIdx];
          const existing = msg.verificationSteps ?? [];
          const stepIdx = existing.findIndex((s) => s.step === step);
          const updated = [...existing];
          if (stepIdx >= 0) {
            updated[stepIdx] = newStep;
          } else {
            updated.push(newStep);
          }
          const copy = [...prev];
          copy[targetIdx] = { ...msg, verificationSteps: updated };
          return copy;
        });
        return;
      }

      if (metaType === "alignment_check_failed") {
        try {
          const msgText = textPartsToString(event.status.message?.parts);
          const verdict = JSON.parse(msgText);
          // kubernaut-console#90 (F-12): treat a JSON-valid-but-wrong-shape
          // verdict identically to a JSON-syntax error -- degrade to
          // "recoverySignal without verdict" rather than propagating a
          // garbled AlignmentVerdict.
          if (!isAlignmentVerdict(verdict)) {
            console.error("[a2a] alignment_check_failed payload failed shape validation", verdict);
            update({ recoverySignal: "alignment_check_failed" });
            return;
          }
          update({ recoverySignal: "alignment_check_failed", alignmentVerdict: verdict });
        } catch {
          update({ recoverySignal: "alignment_check_failed" });
        }
        return;
      }

      if (metaType === "decision") {
        try {
          const msgText = textPartsToString(event.status.message?.parts);
          if (msgText.length >= 512 && msgText.endsWith("...")) {
            console.warn("[a2a] Decision payload truncated by backend (>512 chars). See kubernaut#1395.");
            return;
          }
          const parsed = JSON.parse(msgText);
          const updates: Partial<ChatMessage> = { phase: "decision", text: "", thinkingLabel: undefined };
          setCurrentPhase((prev) => maxChatPhase(prev, "decision") ?? "decision");
          updates.thinking = [...thinkingRef.current];

          // cluster_id is only ever present on the envelope metadata for this
          // event type, never in the parsed JSON text body — see TP-CONSOLE-35.
          const decisionClusterId = asNullableString(event.metadata?.cluster_id);
          if (decisionClusterId) {
            updates.clusterId = decisionClusterId;
          }

          if (parsed.rca) {
            const parsedNamespace = parseRcaNamespace(
              parsed.rca.target,
              parsed.namespace,
              parsed.rca.namespace,
            );
            const { tokenMetricsAvailable, metricsPending } = rcaMetrics(
              parsed.rca,
              event.metadata?.schema === "early_rca",
              parsed.options !== undefined,
              observedToolCallsRef.current,
            );

            const parsedRrId = asNullableString(parsed.rr_id) ?? undefined;
            const parsedSignalName = asNullableString(parsed.signal_name) ?? undefined;
            updates.rca = toRcaData(parsed.rca, {
              summary: asNullableString(parsed.summary) ?? "",
              rrId: parsedRrId,
              signalName: parsedSignalName,
              namespace: parsedNamespace,
              // The envelope metadata is this event type's only
              // cluster_id carrier — the same field the artifact
              // branch reads from its body.
              clusterId: decisionClusterId ?? undefined,
              tokenMetricsAvailable,
              metricsPending,
            });
            if (parsedRrId) {
              updates.rrId = parsedRrId;
              recordLiveRrId(parsedRrId);
            }
            if (parsedSignalName) {
              updates.alertName = parsedSignalName;
            }
            if (parsedNamespace) {
              updates.namespace = parsedNamespace;
            }
            const parsedTarget = asNullableString(parsed.rca.target);
            if (parsedTarget) {
              updates.resource = parsedTarget;
            }
          }

          if (Array.isArray(parsed.options)) {
            const mappedOptions = parsed.options
              .map(toWorkflowOption)
              .filter((o: WorkflowOption | undefined): o is WorkflowOption => o !== undefined);
            // An ALL-rejected non-empty list is wire garbage, not a
            // no-matches result — prior valid options survive; only a
            // genuinely empty list clears (a wire no-matches result).
            if (mappedOptions.length > 0 || parsed.options.length === 0) {
              updates.workflowOptions = mappedOptions;
            }
          }

          artifactRef.current = "";
          terminalReceivedRef.current = true;
          update(updates);
        } catch {
          // Not structured JSON
        }
        return;
      }

      if (metaType === "output") {
        try {
          const msgText = textPartsToString(event.status.message?.parts);
          if (msgText.length >= 512 && msgText.endsWith("...")) {
            console.warn("[a2a] Output payload truncated by backend (>512 chars). See kubernaut#1395.");
            return;
          }
          const parsed = JSON.parse(msgText);
          if (Array.isArray(parsed.steps)) {
            const updates: Partial<ChatMessage> = {
              phase: parsed.completed ? "complete" : "remediation",
            };
            const swRaw = event.metadata?.stabilization_window ?? parsed.stabilization_window;
            if (swRaw) {
              const swSeconds = parseDuration(swRaw);
              if (swSeconds > 0) updates.stabilizationWindow = swSeconds;
            }
            update(updates);
          }
        } catch {
          // Not structured execution JSON
        }
        return;
      }

        if (
        metaType === "reasoning" ||
        metaType === "reasoning_content" ||
        metaType === "status" ||
        metaType === "investigation" ||
        metaType === "preflight" ||
        metaType === "tool_call"
        ) {
          if (metaType === "tool_call") {
            observedToolCallsRef.current += 1;
          }

        // kubernaut-console#32 / upstream kubernaut#1716: a provider-redacted
        // reasoning turn always carries empty text — it must still surface as
        // its own distinct entry (never silently dropped, never merged into
        // a preceding entry) so the operator sees that reasoning occurred.
        if (metaType === "reasoning_content" && event.metadata?.redacted === true) {
          thinkingRef.current = [
            ...thinkingRef.current,
            { id: `t-${Date.now()}`, type: "reasoning_content", text: "", redacted: true },
          ];
          update({ thinking: [...thinkingRef.current] });
          return;
        }

        const text = textPartsToString(event.status.message?.parts);

        const phaseMatch = text.match(/(?:Progress|Remediation phase):\s*(Analyzing|Executing|Verifying|Completed|Failed)/i);
        if (phaseMatch) {
          const currentPhase = phaseMatch[1].toLowerCase();
          const isTerminal = currentPhase === "completed" || currentPhase === "failed";
          if (isTerminal) {
            terminalReceivedRef.current = true;
          }

          let messagePhase: ChatMessage["phase"];
          if (currentPhase === "failed") messagePhase = "failed";
          else if (isTerminal) messagePhase = "complete";
          else if (currentPhase === "verifying") messagePhase = "verifying";
          else messagePhase = "remediation";

          update({ phase: messagePhase });
          return;
        }

        if (text.trim()) {
          const thinkingUpdates: Partial<ChatMessage> = { thinking: undefined };

          if (DISCOVERY_PHASE_PATTERN.test(text)) {
            thinkingUpdates.thinkingLabel = "Discovering workflows";
          }

          const last = thinkingRef.current[thinkingRef.current.length - 1];
          if (last && last.type === metaType) {
            const prevEndsWithSpace = /\s$/.test(last.text);
            const newStartsWithSpace = /^\s/.test(text);
            const prevEndsWithBreak = /[.!?:]\s*$/.test(last.text);
            const newStartsSentence = /^(?:[A-Z*#\-\d])/.test(text);
            let separator = "";
            if (prevEndsWithBreak && newStartsSentence) {
              separator = "\n\n";
            } else if (!prevEndsWithSpace && !newStartsWithSpace) {
              separator = "";
            }
            last.text += separator + text;
            thinkingRef.current = [...thinkingRef.current.slice(0, -1), { ...last }];
          } else {
            thinkingRef.current = [
              ...thinkingRef.current,
              { id: `t-${Date.now()}`, type: metaType, text: text.trimStart() },
            ];
          }
          thinkingUpdates.thinking = [...thinkingRef.current];
          update(thinkingUpdates);
        }
        return;
      }

      if (event.final || event.status.state === "completed" || event.status.state === "input-required") {
        terminalReceivedRef.current = true;
        update({ isStreaming: false });
      }
    };

    setConnectionStatus("connected");

    // ONE settle for the live-send stream-failure paths —
    // onError, the real catch's arms, and the mock catch's live arm share it
    // so they cannot drift (the malformed-payload sites surface WITHOUT
    // settling — settle unconditionally; a degraded indication the stream
    // already surfaced survives the settle — guarded in onError too).
    // Fenced (retired/rotated) sends settle via settleRetiredSend instead.
    // The live-stream flag settle tail — shared by settleStreamFailure and
    // settleRetiredSend so the pair cannot drift.
    const settleStreamFlags = (): void => {
      setIsStreamingTracked(false);
      if (!connectionDegraded) setConnectionStatus("idle");
    };

    const settleStreamFailure = (): void => {
      updateAgent({ isStreaming: false });
      // a contentless placeholder renders
      // an honest not-delivered note (mirrors the follow-up branch's
      // finally); existing content stands. NEVER for the interrupted state —
      // STREAM_INTERRUPTED_MESSAGE is that ambiguous state's single surface.
      if (!streamInterrupted && !streamDelivered) noteContentless(A2A_NOT_DELIVERED_MESSAGE);
      settleStreamFlags();
    };

    // The retired-send settle: a send whose lifecycle retired (or whose
    // conversation rotated — parity defense; rotation aborts first in
    // practice) strands the streaming state when it still owns the
    // controller — nothing else will reset it. Runs on BOTH exit paths of
    // the real stream (the client RESOLVES retired sends without throwing —
    // the resolve path is the production-reachable one) and in both mock
    // exits. The placeholder settles via direct setMessages
    // (updateAgent's own fences would no-op this exact settle); the idle
    // reset is degraded-guarded; no banner, ever — the failure exit logs
    // (its caller's console.error carries diagnosability), and the resolve
    // path is silent BY DESIGN (a normally-resolved stream failed at
    // nothing; the retirement itself is the observable event). The NOTE is
    // written only on the failure exit (withNote): a stream that resolved
    // normally after retirement failed at nothing — a not-delivered claim
    // there would be false and violate the session fence
    // (UT-CONSOLE-199-017's untouched-placeholder contract).
    // Aborted sends stay OUT: cancelStream owns their settle (it aborts
    // without nulling abortRef and settles the placeholder itself). A
    // superseded send strands — the A2A branch has no finally.
    const settleRetiredSend = (withNote: boolean): void => {
      // Named legs — each is load-bearing and individually reviewable:
      const abortedTeardown = controller.signal.aborted;
      const stillOwnsController = abortRef.current === controller;
      const retiredOrRotated = !isCurrentConversation() || !(authCtx?.lifecycle?.isCurrent() ?? true);
      if (!abortedTeardown && stillOwnsController && retiredOrRotated) {
        // The note is failure-exit only, never for interrupted or delivered
        // sends; the noteContentless helper owns the contentless predicate
        // (writes only on a textless placeholder — ONE implementation).
        if (withNote && !streamInterrupted && !streamDelivered) noteContentless(A2A_NOT_DELIVERED_MESSAGE);
        setMessages((prev) => prev.map((m) =>
          m.id === agentMsgId && m.isStreaming
            ? { ...m, isStreaming: false }
            : m));
        settleStreamFlags();
      }
    };

    if (USE_MOCK) {
      // Sibling parity: the mock stream gets the same fence-first catch —
      // a rejecting mock never escapes to the container's generic fallback.
      try {
        await mockStreamA2A(text, handleEvent, controller.signal);
      } catch (err) {
        // Diagnosability for real failures: the log fires for retired/
        // rotated sends and live ones — NEVER for aborted teardowns (a
        // user cancel or supersede is an expected exit, not a failure).
        if (!controller.signal.aborted) console.error("mock stream dispatch failed", err);
        if (controller.signal.aborted || !(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) {
          settleRetiredSend(true);
          return true;
        }
        if (!streamErrorSurfaced) setError(friendlyError(err instanceof Error ? err.message : String(err)));
        settleStreamFailure();
        return true;
      }
      // The success settle carries the same fence as the catch arm and the
      // real onComplete (all three legs) — a superseded or retired send's
      // late mock return must not clear its successor's streaming state.
      if (controller.signal.aborted || !(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) {
        settleRetiredSend(false);
        return true;
      }
      updateAgent({ isStreaming: false });
      setIsStreamingTracked(false);
      setConnectionStatus("idle");
      return true;
    }

    let token: string | undefined;
    try {
      token = authCtx?.provider ? await authCtx.provider.getToken() : undefined;
    } catch { /* proceed without token */ }
    if (!isCurrentConversation()) return true;

    // the hook owns its stream-failure surfacing — the same
    // fence-first contract as the follow-up branch's wire-catch. A rejection
    // can never overwrite a specific error this send already surfaced, and
    // post-publication failures never reject to the container's generic
    // dispatch fallback (which would restore the draft over the published
    // user bubble).

    try {
      await streamA2A(request, {
        baseUrl: configCtx?.backendUrl,
        fetchFn: configCtx?.fetchFn,
        token,
        onEvent: handleEvent,
        onAuthenticationRequired: authCtx?.lifecycle
          ? () => {
              // Ensemble tail (uniform guard): the sixth callback carries
              // the full triple — an aborted send's late auth event does not
              // fence the live UI (the successor's own 401 will), and a
              // retired lifecycle is never invalidated by a stale stream.
              if (controller.signal.aborted || !(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
              authCtx.lifecycle?.invalidate("authentication-required");
            }
          : undefined,
        onError: (err) => {
          if (controller.signal.aborted || !(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
          // specific error surfaced — the catch below must not overwrite it.
          streamErrorSurfaced = true;
          setError(friendlyError(err.message));
          settleStreamFailure();
        },
        onComplete: () => {
          // the abort fence mirrors the catch —
          // a superseded/cancelled send's late completion must not settle its
          // successor's live streaming state.
          if (controller.signal.aborted || !(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
          updateAgent({ isStreaming: false });
          setIsStreamingTracked(false);
          setConnectionStatus("idle");
        },
        onConnectionLost: () => {
          // Sibling sweep: all five stream
          // callbacks share the abort fence — a superseded/cancelled send's
          // late degraded indication must not clobber its successor's status.
          if (controller.signal.aborted || !(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
          if (terminalReceivedRef.current) return;
          connectionDegraded = true;
          setConnectionStatus("lost");
        },
        onReconnecting: () => {
          if (controller.signal.aborted || !(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
          if (terminalReceivedRef.current) return;
          connectionDegraded = true;
          setConnectionStatus("reconnecting");
        },
        onStreamInterrupted: () => {
          if (controller.signal.aborted || !(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
          // specific error surfaced — the catch below must not overwrite it.
          streamErrorSurfaced = true;
          // "interrupted" is a degraded
          // indication too — if THIS callback throws, the catch's settle must
          // preserve it like lost/reconnecting.
          connectionDegraded = true;
          // The interrupted state is ambiguous — the catch's settle must
          // not write the not-delivered note for it either (single flag
          // shared with settleStreamFailure below).
          streamInterrupted = true;
          setConnectionStatus("interrupted");
          // The interrupted banner is the single surface
          // for this ambiguous state (the investigation may still be running
          // server-side) — NO not-delivered note on the placeholder, which
          // would contradict it.
          setError(STREAM_INTERRUPTED_MESSAGE);
          updateAgent({ isStreaming: false });
          setIsStreamingTracked(false);
        },
        isCurrent: () => (authCtx?.lifecycle?.isCurrent() ?? true) && isCurrentConversation(),
        requireBackendIncarnation: configCtx?.requireBackendIncarnation,
        onBackendIncarnation: (incarnation) => {
          // Ensemble 2/4 (abort-fence sweep completion) + tail (uniform guard
          // shape): a superseded send's late incarnation observation is
          // fenced with the same legs as every other callback.
          if (controller.signal.aborted || !(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) return;
          authCtx?.lifecycle?.observeBackendIncarnation?.(incarnation);
        },
        signal: controller.signal,
      });
    } catch (err) {
      // Diagnosability for real failures: the log fires for retired/
      // rotated sends and live ones — NEVER for aborted teardowns (a
      // user cancel or supersede is an expected exit, not a failure).
      if (!controller.signal.aborted) console.error("a2a stream dispatch failed", err);
      if (controller.signal.aborted || !(authCtx?.lifecycle?.isCurrent() ?? true) || !isCurrentConversation()) {
        settleRetiredSend(true);
        return true;
      }
      // A specific error already surfaced: it stands, and the settle
      // guarantees the streaming state cannot be left latched.
      if (streamErrorSurfaced) {
        settleStreamFailure();
        return true;
      }
      setError(friendlyError(err instanceof Error ? err.message : String(err)));
      settleStreamFailure();
      return true;
    }
    // The retired-send settle on the RESOLVE path — the production-reachable
    // exit (the client resolves retired sends without throwing; the current
    // send's callbacks already settled, so the ownership predicate no-ops).
    // Flags only, NEVER the note: a normally-resolved stream failed at
    // nothing — the session fence's untouched-placeholder contract holds
    // (UT-CONSOLE-199-017).
    settleRetiredSend(false);
    // The A2A stream was dispatched: report dispatched=true (#397 draft-
    // restore contract; the stream callbacks and the catch's settle own the
    // streaming settle).
    return true;
  }, [authCtx, configCtx, storage, canSendMessage, isConversationCurrent, recordLiveRrId]);

  const cancelStream = useCallback(() => {
    abortRef.current?.abort();
    if (activeAgentMsgIdRef.current) {
      const id = activeAgentMsgIdRef.current;
      setMessages((prev) =>
        prev.map((m) => (m.id === id ? { ...m, isStreaming: false } : m))
      );
      activeAgentMsgIdRef.current = null;
    }
    setIsStreamingTracked(false);
    setConnectionStatus("idle");
  }, []);

  // "New conversation" must guarantee a genuinely new backend session, not
  // just a visually-empty local one. Leaving contextIdRef merely undefined
  // would send the next message with an empty contextId, which
  // AF's SessionInterceptor (BR-SESS-020) silently reattaches to whatever
  // session is still "active" for this user identity (rolling ~10min idle
  // window / 2h max TTL) -- so a user could click "New conversation" and
  // unknowingly resume an old investigation's backend context. The session
  // seam's clearConversation() (which rotates the context ID via
  // rotateContext()) is therefore mandatory: an explicit reset cannot be
  // silently reattached to the prior user session.
  const clearHistory = useCallback(() => {
    // #402: a fresh conversation carries no resync state — the honest notes
    // belong to the retired conversation, never the successor (gate finding:
    // nothing ever reset resyncOutcome). The settled ref deliberately does
    // NOT reset here — same as resetContext: the resync is once per owner
    // mount by design, the fresh conversation has no restored snapshot to
    // resync, and a re-fire would read the retired conversation's data
    // against the new context (the session-id fence would waste the call).
    setResyncOutcome({ kind: "none" });
    // The explicit clear DISCARDS the transcript — the gap marker
    // retires with it (unlike the automatic rotation, which carries it).
    setHistoryIncomplete(false);
    // The checkpoint retires with the discarded transcript too — the
    // successor conversation starts fresh.
    writeCappedGapFloor(null);
    // The seeds re-base with the refs: the successor's baseline is the
    // reset state, so its ordinary saves and flushes OMIT (the store
    // carries a peer's protection for the successor drawer) instead of
    // passing explicit false/null measured against the PREDECESSOR's
    // seeds — which would delete that protection.
    historyIncompleteSeedRef.current = false;
    cappedGapFloorSeedRef.current = null;
    // An EXPLICIT clear retires streams (the conversationGeneration fence
    // the terminal reset deliberately does not touch — round 5). The
    // REKEY epoch is NOT bumped here: round 10 (r4949584068) — a FAILED
    // clear (denied removal / no fresh context) must not supersede an
    // in-flight rekey, which would otherwise resume writes on the
    // predecessor with the new context id. The rekey epoch advances only
    // when the clear COMMITS a new context (below), so a successful
    // second clear still supersedes the first.
    conversationGenerationRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    activeAgentMsgIdRef.current = null;
    setIsStreamingTracked(false);
    setConnectionStatus("idle");
    setMessages([]);
    setCurrentPhase(undefined);
    setInvestigationStartTime(undefined);
    activeRrIdRef.current = undefined;
    pendingContextRef.current = [];
    savePendingContext([], storage);
    // #167: "New conversation" abandons the persisted snapshot too. A
    // failed deletion must not report a successful reset — the snapshot
    // would resurrect on reload.
    // Round 15 A2 (review 6374708954): the discard outcome carries the
    // message: `skipped-peer` — a fresh peer claim kept the drawer; the
    // LOCAL reset proceeds (fresh transcript and context) with the
    // peer-kept notice. `skipped-unreadable` — claims could not be read;
    // the reset proceeds with the storage-degradation notice (no peer is
    // known to exist). Only `failed` aborts. A successful `removed` clears
    // any stale peer-kept notice (fresh-eyes: the banner must not outlive
    // the drawer it described).
    const discard = history?.store.clearConversationSnapshot();
    if (discard === "failed") {
      // Review round-2 finding 3: a denied snapshot removal must surface,
      // not vanish — the local transcript is already wiped but the drawer
      // stays at rest (it would restore on reload), so the operator is
      // told to retry. (The fresh-context allocation failure below keeps
      // its own distinct message.)
      setError("Unable to clear conversation history from this browser. Retry clearing history.");
      return false;
    }
    if (discard === "skipped-peer") {
      history?.onPeerKept?.();
    } else if (discard === "skipped-unreadable") {
      history?.onDegraded?.();
    } else if (discard === "removed") {
      history?.onPeerKeptReset?.();
    }
    contextIdRef.current = session.clearConversation();
    if (!contextIdRef.current) {
      setError(FRESH_CONTEXT_ERROR);
      return false;
    }
    // Round 10 (r4949584068): the clear has COMMITTED a new context — NOW
    // the rekey epoch advances, superseding any in-flight derivation.
    rekeyEpochRef.current += 1;
    // #358 (ADR-014 §2) + CodeRabbit #360 finding 6: the rotated
    // conversation must not keep writing the predecessor's drawer —
    // re-key the store to the NEW conversation id (retargetKeys, which
    // also clears any race-window artifact from the predecessor drawer).
    // Shared with the terminal-status resetContext path; both bump and pass
    // the REKEY epoch (round 5) — rejected when a newer rotation intervened;
    // digest failure closes the store (no predecessor writes). Skipped for
    // page-memory owners (no scope).
    if (history?.scope && history.store) {
      // Round 16 R16-12: a skipped discard (peer-kept or unreadable) means
      // the predecessor drawer stays — the rekey must not evaluate its
      // lease again (no retarget removal, no failure-path clear retry).
      const predecessorKept = discard === "skipped-peer" || discard === "skipped-unreadable";
      rekeyStoreAfterRotation(history, contextIdRef.current, rekeyEpochRef, { messagesRef, phaseRef, historyIncompleteRef, cappedGapFloorRef, historyIncompleteSeedRef, cappedGapFloorSeedRef, markHistoryIncomplete }, "explicit", { predecessorKept });
    }
    return true;
  }, [session, history, storage]);

  // #402 (D2): the catch-up resync — ONE bounded as-of read per owner mount,
  // fired only when a validated snapshot was hydrated, between the
  // conversation reseed and first user interaction. Restored panes are not
  // streaming at fire time (armed panes never resync). A send that STARTS
  // while the read is in flight does NOT bump the generation, so the commit
  // is fenced by FOUR checks below — lifecycle currency, the conversation
  // generation (explicit clears), the fire-time session id (rotations), and
  // abortRef (an active same-conversation stream: the honest note, never an
  // interleaved merge). The commit is a SINGLE atomic setMessages (D6), and
  // a failed resync leaves the projection and the persisted snapshot
  // byte-identical.
  useEffect(() => {
    // DISPOSITION (gate round): a falsy context id alongside a present
    // `restored` is UNREACHABLE BY CONSTRUCTION — `restored` is the store's
    // projection loaded INTO a conversation the hook already owns, so the
    // context id exists before a snapshot can restore. Adding the id to the
    // dep array was tried and REVERTED: it re-fires the effect on the
    // rotation path (the old snapshot + new id spurious read — IT-021
    // failed), and D2 pins ONE read per owner mount with the commit fences
    // carrying currency. The guard remains defensive, not load-bearing.
    if (!restored || !contextIdRef.current) return;
    // By design (D2): ONE resync per owner mount — `restored` is a stable
    // object per mount (the store's validated projection), so this effect
    // fires once; a re-restored conversation (after a rotation or reselect)
    // goes through a FRESH owner mount with a fresh hook state, so the
    // settled ref never blocks a legitimate new resync — it only blocks
    // post-settle re-runs within the same mount. StrictMode precision: the
    // dev-mode double-invoke aborts the FIRST run before it settles (the
    // cleanup abort), so the second run proceeds and settles — one
    // effective read; the aborted first run's wire call may still have
    // reached the transport (bounded, fenced at commit, no observable
    // effect beyond the extra call in dev mode only).
    // KEYED ON THE RESTORED IDENTITY, not a boolean (gate round: a boolean
    // would block a legitimate re-read if the same mount ever saw a NEW
    // restored object — the identity form preserves once-per-SNAPSHOT
    // semantics and cannot over-block; within one mount `restored` is a
    // stable object, so this remains the once-per-mount read in practice).
    if (resyncSettledRef.current === restored) return;
    const controller = new AbortController();
    let settled = false;
    // Commit fences: the generation, the fire-time session id and the
    // lifecycle captured at fire time must still hold when the (possibly
    // delayed) result commits — a sign-out, explicit rotation, or an
    // automatic terminal rotation (which deliberately does NOT bump the
    // generation; the session-id fence below is what closes it) mid-read
    // fences the whole result away (the D8/D9 discipline).
    const conversationGeneration = conversationGenerationRef.current;
    const sessionId = contextIdRef.current;
    // The send epoch captured at fire time (CodeRabbit Major): any send
    // that starts during the read — completed or still live — fences the
    // merge (see the completed-send fence at the commit).
    const fireTimeStreamEpoch = streamEpochRef.current;
    const lifecycleCurrent = () => authCtx?.lifecycle?.isCurrent() ?? true;
    // The three-part fence, ONE definition (gate round: four inline copies
    // invited drift — every commit point in this effect checks the same
    // triple).
    const commitFenceHolds = () =>
      lifecycleCurrent() && conversationGenerationRef.current === conversationGeneration && contextIdRef.current === sessionId;
    (async (): Promise<void> => {
      try {
        // #402 (D5): mode by snapshot provenance — stamped ⇒ exact (a
        // serverTime floor always exists by the stamping invariant; the
        // defensive no-floor case fails visibly per the §4 N1 cell), unstamped
        // ⇒ pre-change (labeled recorded append, no floor, no dedupe — the
        // spec's SessionEvent carries no rr_id/phase to key a merge).
        const exact = restored.stitchingProvenance === "bridge";
        let after: string | undefined;
        let floor: string | undefined;
        if (exact) {
          let floorMs = Number.NEGATIVE_INFINITY;
          for (const m of restored.messages) {
            // Parsed-time comparison, FRACTION-AWARE (CodeRabbit sweep):
            // Date.parse collapses sub-millisecond fractions, so two
            // serverTimes in the same millisecond tie at ms — the fraction
            // comparison below picks the truly-later one (a floor set at
            // .0009 when .0001 exists would silently skip the events in
            // between under the server's inclusive filter). Lexicographic
            // comparison is equally wrong (differing precision mis-orders).
            if (!m.serverTime) continue;
            // The NORMALIZED parse (OCR round, #447 review — sibling sweep of
            // the mapEvent finding): serverTime was validated by the pair
            // predicate, whose finite-parse half runs on the normalized
            // value; parsing raw here would reintroduce the
            // engine-dependence the predicate disclaims.
            const ms = Date.parse(normalizeRFC3339(m.serverTime));
            if (!Number.isFinite(ms)) continue;
            if (ms > floorMs || (ms === floorMs && floor !== undefined && compareTimeFractions(m.serverTime, floor) > 0)) { floorMs = ms; floor = m.serverTime; }
          }
          // Second-layer defense: the load-side stamping cross-check already
          // rejects a stamped snapshot without a complete bridge pair
          // (IT-CONSOLE-402-015 pins that layer), so a missing floor here is
          // unreachable through real storage — this branch keeps the failure
          // visible anyway for any future path that bypasses the store; the
          // "failed" note renders if it ever fires (dispositioned untestable
          // end-to-end by construction — the coverage map carries the row).
          if (!floor) {
            // Fenced identically to every settle path (gate round): a
            // rotated/signed-out page renders nothing, fence or no floor.
            if (!commitFenceHolds()) return;
            settled = true;
            resyncSettledRef.current = restored;
            setResyncOutcome({ kind: "failed", message: RESYNC_STAMPED_NO_FLOOR });
            return;
          }
          after = floor;
          // The checkpoint convert: a floor computed STRICTLY PAST the
          // checkpoint (the earliest withheld event's time) means a later
          // stamp buried the capped gap — the withheld events are no
          // longer re-fetchable at this floor. Inclusive-filter aware
          // (floor == checkpoint still re-fetches the boundary event);
          // full-precision via the shared comparator. On convert, the
          // marker is the honest standing note and the checkpoint
          // retires.
          const checkpoint = cappedGapFloorRef.current;
          if (checkpoint !== null && floor !== undefined && (checkpoint === CAPPED_GAP_FLOOR_UNBOUNDED || compareRFC3339(floor, checkpoint) > 0)) {
            setHistoryIncomplete(true);
            writeCappedGapFloor(null);
          }
        }
        const baseUrl = configCtx?.backendUrl ?? "";
        const transport = configCtx?.fetchFn;
        // The generated client only issues string URLs (same-origin reverse
        // proxy path); the host's narrow FetchFn delegates through the
        // standard-fetch shape the adapter's options type expects.
        const adapter = createSessionTranscriptAdapter({
          baseUrl,
          ...(transport ? { fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => transport(String(input), init) } : {}),
          // Bearer-mode hosts: the pinned spec requires bearerAuth and every
          // sibling console read wires the auth provider's token (the A2A
          // stream does too). oauth2-proxy mode resolves an empty token and
          // omits the header — the adapter handles both.
          ...(authCtx?.provider ? { getToken: () => authCtx.provider.getToken() } : {}),
        });
        // ONE read-with-retry shape for the first read and every walk page.
        // AC-7: the ambiguous 503 degrades to exactly ONE bounded
        // smaller-tail retry, reusing the fire-time session id and the
        // read's own `after` floor (the STORED server time — a constant of
        // the snapshot); fence-check before re-issuing. A null return is
        // the silent abort/fence exit — nothing merges, nothing settles.
        // A retried page counts ONCE against the walk cap: the caller
        // counts CALLS, not fetches. Plan D2/D3.
        const readWithRetry = async (tail: number, cursor?: string): Promise<SessionTranscriptRead | null> => {
          const issue = (t: number) => adapter.read(sessionId, cursor === undefined ? { after, tail: t, signal: controller.signal } : { after, tail: t, cursor, signal: controller.signal });
          let page = await issue(tail);
          if (controller.signal.aborted) return null;
          if (page.status === "unavailable" && page.mayRetryWithSmallerTail === true) {
            if (!commitFenceHolds()) return null;
            page = await issue(RESYNC_TAIL_RETRY);
            if (controller.signal.aborted) return null;
          }
          return page;
        };
        const result = await readWithRetry(RESYNC_TAIL_DEFAULT);
        if (result === null) return;
        // EVICTION GUARD budget (hoisted pre-walk — the walk's
        // budget shortcut needs it): the append is bounded to the cap budget
        // the pre-existing entries leave; overflow drops the OLDEST appended
        // events and the strip in the updater keeps the dropped part
        // re-fetchable. Plan D2.
        const evictionGuardBudget = Math.max(0, CHAT_HISTORY_MAX_MESSAGES - restored.messages.length);
        const appendBudget = Math.max(0, evictionGuardBudget - 1); // the seam marker's slot
        const seenOutside = exact
          ? new Set(restored.messages.map((m) => m.serverMessageId).filter((v): v is string => v !== undefined))
          : undefined;
        // THE BACKWARD WALK. A truncated page's
        // cut events are reachable only through the cursor; the walk
        // collects pages (cursor = each page's FIRST wire event — the
        // bound is positional, pages contiguous) until complete/empty and
        // merges ONCE below. Every non-complete exit is a WALK FAILURE:
        // the merged stamps bury the un-walked remainder
        // below the next floor and the marker notes it. Exits, ordering
        // and bounds: plan D2/D3.
        let finalResult = result;
        let walkFailed = false;
        // Cross-page dedupe: a re-serving page can repeat an
        // already-collected event — the adapter only dedupes WITHIN one
        // page; identical ids name the identical event, first copy wins.
        const collectedIds = new Set<string>((result.events ?? []).map((ev) => ev.messageId));
        const collected: SessionTranscriptEvent[] = [...(result.events ?? [])];
        if (result.status === "ready" && result.completeness === "truncated") {
          let pages = 1;
          // No-progress guard over EVERY sent cursor: a repeat of ANY sent
          // cursor is a failing exit (an A→B→A cycle must not spin to the
          // cap).
          const sentCursors = new Set<string>();
          while (finalResult.completeness === "truncated" && pages < RESYNC_WALK_MAX_PAGES) {
            // Budget shortcut (checked BEFORE fetching): nothing beyond the
            // budget can merge — the capped arm (strip, no marker) owns this
            // exit, and a pointless fetch wastes the walk. No walkFailed
            // here: the same predicate forces tailCapped at the merge, so
            // the flag could never influence the gate.
            const unknownSoFar = seenOutside ? collected.filter((ev) => !seenOutside.has(ev.messageId)).length : collected.length;
            if (unknownSoFar > appendBudget) break;
            const cursor = (finalResult.events ?? [])[0]?.messageId;
            if (cursor === undefined || sentCursors.has(cursor)) { walkFailed = true; break; }
            sentCursors.add(cursor);
            if (controller.signal.aborted) return;
            if (!commitFenceHolds()) return;
            const page = await readWithRetry(RESYNC_TAIL_DEFAULT, cursor);
            if (page === null) return;
            pages += 1; // a retried page counts ONCE against the cap
            if ((page.status === "ready" || page.status === "empty") && page.sessionId !== sessionId) {
              // The echo fence fails the WHOLE read closed: nothing merges
              // off a page that names another session; fenced identically
              // to every settle path (the same triple).
              if (!commitFenceHolds()) return;
              settled = true;
              resyncSettledRef.current = restored;
              setResyncOutcome({ kind: "unavailable", message: RESYNC_UNAVAILABLE_TEXT });
              return;
            }
            if (page.status === "ready") {
              for (const ev of page.events ?? []) {
                if (collectedIds.has(ev.messageId)) continue;
                collectedIds.add(ev.messageId);
                collected.push(ev);
              }
              finalResult = page;
              if (page.completeness !== "truncated") break; // walk complete
              continue;
            }
            if (page.status === "empty") { finalResult = page; break; } // empty = complete per the adapter
            walkFailed = true;
            break;
          }
          if (finalResult.completeness === "truncated" && pages >= RESYNC_WALK_MAX_PAGES) walkFailed = true;
        }
        settled = true;
        resyncSettledRef.current = restored;
        // The session-id fence closes the automatic-rotation gap (resetContext
        // deliberately does not bump the generation): a rotated context means
        // the fire-time conversation is retired — nothing commits.
        if (!commitFenceHolds()) return;
        // Echo verification (gate round-3): the contract echoes session_id on
        // EVERY 200 page (ready and empty alike) — a missing echo is as
        // malformed as a mismatched one, so both fail the read closed.
        if ((result.status === "ready" || result.status === "empty") && result.sessionId !== sessionId) {
          setResyncOutcome({ kind: "unavailable", message: RESYNC_UNAVAILABLE_TEXT });
          return;
        }
        if (result.status === "forbidden" || result.status === "missing" || result.status === "unavailable") {
          // Deliberately UNLOGGED (gate round: the observability asymmetry
          // with the catch path is intentional — these are honest
          // server-communicated outcomes, not failures; the catch logs
          // because an exception there is a DEFECT).
          setResyncOutcome({ kind: "unavailable", message: result.message ?? RESYNC_UNAVAILABLE_TEXT });
          return;
        }
        if (result.status === "partial" || result.status === "stale") {
          // Documented never-emitted for this read, but the adapter maps
          // them if a deployment emits them anyway (probed by IT-402-022):
          // the events are withheld rather than merged — a partial merge
          // could append a half-window, and the incomplete-history note is
          // the honest rendering either way (the discard is deliberate).
          // No sticky marker here — nothing merged, the floor is
          // unchanged, and the next mount re-reads the interval.
          setResyncOutcome({ kind: "truncated" });
          return;
        }
        if (result.status === "empty") {
          // Zero-delta only on empty + zero events + complete — the ADAPTER
          // guarantees the pairing (its malformed-page discrimination
          // rejects empty + truncated and empty + events BEFORE this
          // branch can see them), so "applied" is the ONLY reachable
          // rendering here. The bypass of truncatedOutcome is DELIBERATE:
          // an empty read is the zero-delta APPLIED outcome in BOTH modes
          // (truncatedOutcome would mislabel a pre-change zero-delta as
          // "recorded"). DISPOSITION (fresh-eyes): the send-epoch fence
          // sits AFTER this branch, so a send that completed during an
          // EMPTY read still reports "applied" — accepted and named:
          // nothing merges (no duplicate hazard), and the next mount's
          // read covers the send's recorded content; claiming "caught up"
          // for the pre-send window is the honest zero-delta verdict for
          // the snapshot as it stood at fire time.
          // A complete EMPTY read proves nothing
          // exists at or after the floor — the gap resolved, so a retained
          // checkpoint (exact, conservative, or the pre-change sentinel)
          // retires here: the sibling of the merge-exit recovery clear
          // below, without which an empty FIRST read skipped the
          // retirement a walk-terminated empty reaches — and a later stamp
          // converted the stale checkpoint into a false sticky marker.
          writeCappedGapFloor(null);
          setResyncOutcome({ kind: "applied" });
          return;
        }
        // The send-overlap fence — the LAST gate before the merge: every
        // non-merging outcome (forbidden/missing/unavailable/partial/
        // stale/empty) has already returned above, so ONLY a read that is
        // about to merge can claim the overlap note (gate rounds: the fence
        // originally sat before the status branches, letting an empty read
        // claim it). A send does NOT bump the generation, so the fences
        // above cannot see it. An ACTIVE stream — abortRef set AND
        // isStreaming current — means the resync would interleave with the
        // live projection; the honest outcome is the note, never a merge.
        // abortRef alone is NOT the signal: it persists after a stream
        // completes (only cancel/clear paths null it), so the streaming ref
        // disambiguates active from finished. RESIDUAL (accepted, named): a
        // send starting between this check and the commit updater's render
        // execution interleaves benignly — keyed appends of unknown events
        // cannot collide with the placeholder, both entries land, nothing is
        // lost; the updater stays pure rather than withholding silently (an
        // in-updater withhold would report success while merging nothing).
        if (abortRef.current !== null && isStreamingRef.current) {
          setResyncOutcome({ kind: "unavailable", message: RESYNC_OVERLAP_TEXT });
          return;
        }
        // No unreachable-status branch here (gate round: every other
        // SessionTranscriptReadStatus member returned above, and the
        // adapter's "ready" always carries a non-empty events array — a
        // `status !== "ready" || !result.events` guard was dead code).
        // COMPLETED-SEND fence (CodeRabbit Major): a send that started AND
        // finished during the read defeats the streaming fence (isStreaming
        // is false again) and every identity check (a same-conversation
        // send bumps neither generation nor session id) — the merge would
        // append a duplicate of that send's recorded user event (the local
        // user message carries no serverMessageId for the known-key filter
        // to see). The send EPOCH captured at read start closes it: any
        // send since — completed or live — fences the merge into the
        // honest overlap note; the next mount's read sees the settled
        // state. RESIDUAL (unchanged, named): a send starting between
        // this check and the commit updater's render interleaves
        // benignly — keyed appends cannot collide with the placeholder.
        if (streamEpochRef.current !== fireTimeStreamEpoch) {
          setResyncOutcome({ kind: "unavailable", message: RESYNC_OVERLAP_TEXT });
          return;
        }
        // D5 ordering: parsed time ascending, messageId tie-break (the spec
        // does not guarantee in-page ordering; the seam marker needs a
        // well-defined boundary). The walk's collected pages sort GLOBALLY —
        // the merge is one atomic window, not per-page appends.
        const ordered = [...collected].sort(compareTranscriptEvents);
        // tailCapped is recomputed over the COLLECTED walk set (never
        // a stale per-page count); this outside proxy drives the outcome and
        // the marker gate below — the in-updater unknown never crosses the
        // PURE-updater boundary.
        const unknownOutside = seenOutside ? ordered.filter((ev) => !seenOutside.has(ev.messageId)) : ordered;
        const tailCapped = unknownOutside.length > appendBudget;
        // PURE-updater discipline (gate finding: nextId() mutates a ref —
        // illegal inside a setMessages updater under StrictMode
        // double-invocation): every projected id, including the seam marker's,
        // is allocated ONCE outside the updater; the updater only indexes.
        // The marker's display timestamp is likewise computed OUTSIDE (Date.now()
        // inside an updater is impure under double-invocation).
        // Index mapping (gate round): the ids are mere unique tokens — the
        // projections consume a TAIL SLICE of projectedIds sized to
        // unknownCapped (exact-mode skips can shrink it below ordered) and
        // the LAST slot is the marker's dedicated id; the ordered-allocated
        // ids the projections never consumed are simply unused, never
        // aliased.
        const projectedIds = ordered.map(() => nextId());
        projectedIds.push(nextId());
        const markerId = projectedIds[projectedIds.length - 1]!;
        const markerTimestamp = Date.now();
        setMessages((prev) => {
          // A truncated page's message_ids are genuine identities (stable
          // across reads with different tail sizes per the upstream spec
          // amendment): truncated pages stitch by exact key
          // exactly like complete pages. The walk recovers the cut events
          // in-mount; only a FAILED walk leaves them buried (the marker's
          // own, set at the outcome site below). When the guard caps the
          // tail, the strip below keeps the floor at the restored max and
          // even the withheld events stay re-fetchable.
          // Exact mode: skip events whose key the snapshot already holds
          // (stream > snapshot > tail — the snapshot's copy was
          // stream-received and wins). Pre-change mode holds NO keys (the
          // load-side cross-check rejects an unstamped snapshot carrying
          // ids), so there is nothing to skip — the whole tail appends
          // (labeled recorded append). The skip domain is ALL previous
          // messages DELIBERATELY: an id already carried by ANY
          // entry — restored OR live-stamped by the stream — means that
          // event's content is already rendered, whichever path recorded it;
          // skipping on both paths is what makes the merge idempotent.
          const seen = exact
            ? new Set(prev.map((m) => m.serverMessageId).filter((v): v is string => v !== undefined))
            : undefined;
          const unknown = seen ? ordered.filter((ev) => !seen.has(ev.messageId)) : ordered;
          if (unknown.length === 0) return prev; // zero-delta: nothing changes (idempotent)
          // When the guard WITHHELD the oldest tail events locally, the
          // kept events' pair must not advance the next mount's floor
          // past them: strip it (both halves — pair-atomicity) so the
          // floor stays at the restored max and a re-read re-fetches the
          // withheld events. The floor may
          // advance past server-CUT events (the owner-dispositioned
          // residual) — never past locally-withheld ones.
          const withheldLocally = unknown.length > appendBudget;
          // The eviction guard's in-updater half: cap the append against the
          // budget computed from the restored snapshot (the fences make
          // prev === restored.messages; this slice against the SAME bound is
          // belt-and-braces for the exact prev). Keeping the NEWEST budget
          // events drops the OLDEST tail content — re-readable later, unlike
          // the browser-only entries the guard protects.
          const unknownCapped = unknown.length > appendBudget ? unknown.slice(unknown.length - appendBudget) : unknown;
          if (unknownCapped.length === 0) return prev; // the guard alone withholds (the truncated outcome is still set)
          const cappedIds = projectedIds.slice(projectedIds.length - 1 - unknownCapped.length, projectedIds.length - 1);
          let out = prev;
          for (let i = 0; i < unknownCapped.length; i++) {
            const ev = unknownCapped[i]!;
            const projected = projectTranscriptEvent(ev, () => cappedIds[i]!);
            if (withheldLocally) {
              delete projected.serverMessageId;
              delete projected.serverTime;
            }
            out = out.concat(projected);
          }
          // The seam marker labels the boundary (D7): recorded content, stored
          // form — never a stream-parity claim. The boundary is a STRUCTURAL
          // index, not a lookup (gate HIGH: the previous id-lookup form read
          // as fragile, and its -1 fallback would have MISPLACED the marker
          // after the appended entries): the projections append after
          // `prev`, so the first appended entry sits at prev.length BY
          // CONSTRUCTION — the marker goes there, before every appended
          // entry regardless of which tail events exact mode skipped (pinned
          // positionally by IT-402-012).
          const marker: ChatMessage = { id: markerId, role: "agent", text: RESYNC_MARKER_TEXT, timestamp: markerTimestamp, resyncMarker: true };
          const firstIdx = prev.length;
          return out.slice(0, firstIdx).concat(marker, out.slice(firstIdx));
        });
        // The eviction guard's outcome half: a capped tail is the honest
        // truncated rendering — some recorded progress isn't shown (the
        // OLDEST tail part was withheld to protect browser-only history),
        // and a later read reaches the dropped part again.
        setResyncOutcome(tailCapped ? { kind: "truncated" } : truncatedOutcome(finalResult, exact));
        // The recoverable-gap checkpoint: at the capped exit, record the
        // gap's known lower bound. A walk that ENDED TRUNCATED leaves
        // un-walked pages below whose times are UNKNOWN — the after filter
        // only guarantees they are >= the old floor — so the conservative
        // bound is the OLD FLOOR itself: any later stamp strictly past it
        // may bury unwalked content (a fetched-events-only boundary would
        // silent-loss content between the two). In PRE-CHANGE mode no
        // floor exists at all: the un-walked interval is unbounded below,
        // so the sentinel records it and the FIRST computed bridge floor
        // converts. A COMPLETED walk has no
        // unwalked remainder: the exact boundary is the earliest FETCHED
        // withheld event's time (ordered is time-ascending; the withheld
        // set is the OLDEST part, so element 0 is the min). A later floor
        // STRICTLY past the bound buries the gap (the convert at the floor
        // computation above); a complete uncapped walk recovers it (the
        // clear below), as does a complete empty first read at the empty
        // branch (the same resolved-gap rule).
        // A failed walk's retained stamps bury the
        // un-walked remainder below the next floor; the marker is the
        // honest standing note. Gated on the merge appending (the outside
        // proxy), the tail NOT being capped (the R7 strip kept the
        // floor — the per-mount note renders instead), and the unknown
        // content being truly BURIED: at FULL precision (a merged event
        // later only in the sub-millisecond fraction still advances the
        // next floor past unwalked content), an unknown AT or BELOW the
        // floor buries nothing — the inclusive floor re-fetches it next
        // mount. Below-floor events would violate the server's
        // inclusive-filter contract; they stay unmarked by the same
        // predicate (inherited from the finding's proposed semantics).
        // A pre-change append (no floor at all) is buried content by
        // definition. The R5 send-interleave divergence: plan D3.
        const buriesContent = unknownOutside.length > 0 && (!exact || (floor !== undefined && unknownOutside.some((ev) => compareRFC3339(ev.time, floor) > 0)));
        if (tailCapped) {
          if (finalResult.completeness === "truncated") {
            writeCappedGapFloor(after !== undefined ? after : CAPPED_GAP_FLOOR_UNBOUNDED);
          } else {
            const withheld = unknownOutside.slice(0, unknownOutside.length - appendBudget);
            const boundary = withheld[0]?.time;
            if (boundary !== undefined) writeCappedGapFloor(boundary);
          }
        } else if (!walkFailed && cappedGapFloorRef.current !== null) {
          // Recovery: a complete uncapped walk re-fetches the withheld
          // window at the preserved floor — the gap resolved; a stale
          // checkpoint would fire a permanent FALSE marker on the next
          // floor advance, so it retires.
          writeCappedGapFloor(null);
        } else if (walkFailed && finalResult.completeness === "truncated" && !buriesContent) {
          // The no-burial sibling of the marker gate: a failed truncated
          // walk that buried NOTHING set no marker — whether it merged
          // nothing (zero delta) or merged only AT-FLOOR unknowns (the
          // inclusive floor re-fetches them). The un-walked remainder
          // below the truncated exit is still exposed to a LATER stamp's
          // burial, and the marker gate can never fire for it (burial is
          // judged against THIS mount's floor) — arm the conservative
          // checkpoint so the next mount's convert covers it.
          writeCappedGapFloor(after !== undefined ? after : CAPPED_GAP_FLOOR_UNBOUNDED);
        }
        if (walkFailed && !tailCapped && buriesContent) setHistoryIncomplete(true);
      } catch (error) {
        // The adapter never rejects by contract, but a future defect must
        // surface as the honest unavailable note, never an unhandled
        // rejection — fenced identically to the success path (gate finding:
        // the fences must hold here too; a rotated/signed-out page renders
        // nothing). An ABORTED read is a cancelled read: nothing renders
        // and NOTHING LOGS (gate round: the log before the abort check
        // turned every StrictMode dev-mode cleanup abort into noise — a
        // cancellation is not a failure).
        if (controller.signal.aborted) return;
        // The error is logged (gate round: the bare catch discarded all
        // diagnostic information).
        console.error("[useChat] resync read failed:", error);
        if (!commitFenceHolds()) return;
        settled = true;
        resyncSettledRef.current = restored;
        setResyncOutcome({ kind: "unavailable", message: RESYNC_UNAVAILABLE_TEXT });
      }
    })();
    return () => {
      if (!settled) controller.abort();
    };
    // Fires once per owner mount on the restored snapshot; the settled ref
    // and the commit fences carry the currency discipline (D2/D6).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restored]);

  return {
    messages,
    setMessages,
    isStreaming,
    error,
    setError,
    connectionStatus,
    sendMessage,
    cancelStream,
    clearHistory,
    investigationStartTime,
    currentPhase,
    setCurrentPhase,
    resetContext,
    addPendingContext,
    canSendMessage,
    getConversationGeneration,
    isConversationCurrent,
    /** #167: the current backend conversation/context id (snapshot carrier). */
    getConversationId: () => contextIdRef.current,
    /** CodeRabbit #360 round 6 (r4939633150): the stream epoch — bumped per
     * send; investigation-scoped responses fence to it (see sendMessage). */
    getStreamEpoch: () => streamEpochRef.current,
    /** D10: increments whenever a new rrId becomes live-observed. */
    liveRrIdVersion,
    /** D10: true only for rrIds observed on the live stream (or a new send). */
    isLiveRrId,
    /** D10: rrIds present in restored (not live-observed) content. */
    restoredRrIds: restored?.restoredRrIds ?? new Set<string>(),
    /** D7: restored snapshots render disconnected/read-only. */
    restoredInterrupted: restored?.interruptedAtSave ?? false,
    /** #167: true when a validated snapshot was hydrated for this owner. */
    restoredFromHistory: restored !== null,
    /** #402 (D2/D5/D7): the resync outcome — drives the honest notes. */
    resyncOutcome,
    /** The sticky unresolved-gap marker — the incomplete note renders from it across remounts. */
    historyIncomplete,
    /** The marker's SYNCHRONOUS authority (in-setter
     * updated, restore-seeded, the automatic save's existing input) — read
     * by the container's unload flush. */
    historyIncompleteRef,
    /** The recoverable-gap checkpoint's synchronous authority — read by the
     * container's unload flush alongside the marker ref. */
    cappedGapFloorRef,
    /** The MOUNT SEEDS of the gap state — the flush's dirty-tracking pair:
     * an unchanged value omits (the carry preserves a peer tab's persisted
     * protection); a deliberate set/clear — or a read-side projection
     * loss at mount — passes explicitly. */
    historyIncompleteSeedRef,
    cappedGapFloorSeedRef,
    /** Syncs the marker ref AND state after a trim-signalled save (the
     * flush and rotation contexts have no setter access). */
    markHistoryIncomplete,
  };
}
