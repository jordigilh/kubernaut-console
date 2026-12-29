// Live name-based RAR review adapter (#163).
//
// Speaks the landed kubernaut contract (PR #2589): the RAR name is the
// canonical identity in the server-selected namespace, no reviewer-facing
// UID exists, and kubernaut_approve is a conditional write whose outcome the
// console never assumes. Since kubernaut#2760 that write also requires the
// `review_token` returned by the read, which binds the decision to exactly the
// reviewed instance and spec: the token is opaque, forwarded verbatim, and
// never derived in the browser. Verified wire markers are the ONLY strings
// matched; conflicts are derived from an authoritative reread, never from
// error text. Decision attribution always comes from the server record: the
// wire decided_by is a deployment-variable derivation, never this console's
// principal key, so acceptance is decision-only and actor-agnostic.

import type { McpResult } from "./mcp-client";
import { isBodyQuotingMcpError } from "./mcp-client";
import type {
  ApprovalDecision,
  ApprovalDecisionInput,
  ApprovalDecisionResult,
  ApprovalListItem,
  ApprovalParentEvidence,
  ApprovalReadState,
  ApprovalRarEvidenceEvent,
  ApprovalRarEvidencePage,
  ApprovalRelatedEvidence,
  ApprovalReview,
  ApprovalReviewAdapter,
  ApprovalSource,
  ApprovalTarget,
  ApprovalWorkflowReference,
} from "./approval-review";

/** Narrow transport seam the host wires to a scoped MCP client. */
export type ApprovalLiveCall = (name: string, args: Record<string, unknown>) => Promise<McpResult>;

export interface ApprovalLiveAdapterOptions {
  call: ApprovalLiveCall;
  /** Fired on auth-rejection observations so the host can fence the session. */
  onAuthLost?: () => void;
  now?: () => number;
}

const PERMISSION_DENIED_PREFIX = "permission denied";
const MCP_AUTHENTICATION_REJECTION_CODE = -32002;
const DEADLINE_MARKER = "approval decision deadline has passed";
// kubernaut#2760 reviewed-content binding denials (verified wire markers,
// pkg/apifrontend/tools/crd_tools.go verifyReviewedBinding).
const REVIEW_CONTENT_STALE_MARKER = "reviewed content is stale";
const REVIEW_TOKEN_REQUIRED_MARKER = "review_token is required";

/**
 * kubernaut#2760 reviewed-content binding denial, shared by every console
 * decision path: `invalid input: review_token is required…` (missing or
 * malformed token) or `reviewed content is stale: …` (well-formed but no
 * longer bound). Both are definitive: no decision was recorded, so neither is
 * an unresolved write and neither may be replayed — the only way forward is a
 * fresh read.
 */
export function isReviewBindingDenial(message: string): boolean {
  const lowered = message.toLowerCase();
  return lowered.includes(REVIEW_CONTENT_STALE_MARKER) || lowered.includes(REVIEW_TOKEN_REQUIRED_MARKER);
}
const FENCE_SESSION_MARKERS = [
  "MCP client invalidated",
  "MCP session superseded",
  "MCP authorization unavailable",
  "invalid during session initialization",
] as const;
const FENCE_TRANSPORT_MARKER = "exceeds the configured size limit";

type WireError = { code: number; message: string };

/** Message accessor that narrows read states actually carrying a message. */
function readStateMessage(state: ApprovalReadState<unknown>): string {
  return "message" in state && typeof state.message === "string" ? state.message : "an unreadable response";
}

function isErrorResult(result: McpResult): result is { error: WireError } & McpResult {
  return Boolean(result.error && typeof result.error.code === "number" && typeof result.error.message === "string");
}

function isAuthRejection(error: WireError): boolean {
  return error.code === MCP_AUTHENTICATION_REJECTION_CODE || error.code === 401;
}

/**
 * #416 c5a561 sweep: a message is eligible for substring-marker matching
 * only when it does not quote untrusted wire body text. One predicate for
 * every marker arm in this file (isFenceSession, isFenceTransport,
 * decideErrorClassification) so the exemption cannot drift between them.
 * The client-internal -1 fences (the FENCE_SESSION_MARKERS family and the
 * size-limit messages) are authored, not quoted, and stay eligible.
 */
function isMarkerEligible(error: WireError): boolean {
  return !isBodyQuotingMcpError(error);
}

function isFenceSession(error: WireError): boolean {
  return error.code === 404
    || (isMarkerEligible(error) && FENCE_SESSION_MARKERS.some((marker) => error.message.includes(marker)));
}

function isFenceTransport(error: WireError): boolean {
  return isMarkerEligible(error) && error.message.includes(FENCE_TRANSPORT_MARKER);
}

/** Auth-rejection observation: classify and notify the host exactly once per loss episode (host latches). */
function observeAuthLoss(error: WireError, onAuthLost?: () => void): void {
  if (isAuthRejection(error)) onAuthLost?.();
}

type ReadErrorClassification =
  | { status: "forbidden"; message: string }
  | { status: "unavailable"; message: string }
  | { status: "fenced"; reason: "transport" | "session"; message: string };

function classifyReadError(error: WireError, onAuthLost?: () => void): ReadErrorClassification {
  if (error.message.toLowerCase().startsWith(PERMISSION_DENIED_PREFIX)) {
    return { status: "forbidden", message: error.message };
  }
  if (isAuthRejection(error)) {
    observeAuthLoss(error, onAuthLost);
    return { status: "fenced", reason: "session", message: "The approvals session must be re-verified before this read can continue." };
  }
  if (isFenceTransport(error)) {
    return { status: "fenced", reason: "transport", message: "The approvals transport was fenced before this read completed." };
  }
  if (isFenceSession(error)) {
    return { status: "fenced", reason: "session", message: "The approvals session was fenced before this read completed." };
  }
  return { status: "unavailable", message: error.message };
}

/** Extracts the structured tool payload from a JSON-RPC tools/call result. */
function extractToolPayload(result: McpResult): Record<string, unknown> | null {
  if (result.error || !result.result) return null;
  const raw = result.result as { content?: Array<{ type?: string; text?: string }> } | Record<string, unknown>;
  if (raw && typeof raw === "object" && Array.isArray((raw as { content?: unknown }).content)) {
    const textEntry = (raw as { content: Array<{ type?: string; text?: string }> }).content.find((c) => c.type === "text");
    if (textEntry?.text) {
      try {
        const parsed = JSON.parse(textEntry.text) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    return null;
  }
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  return null;
}

// Alias, not a second implementation: the wire family's string
// validator has ONE definition (asNullableString) so the contract (truthy
// non-string and empty string abstain) cannot drift; the historical
// spelling is kept for the 14 in-module call sites (round-5 ensemble).
const asString = asNullableString;

// Exported for the approval-request-dto mapping: the same wire family's
// string-bearing fields that feed direct JSX children must normalize a
// truthy non-string to the abstain/default spelling (#473, ASVS V5.1).
export function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? (value.length > 0 ? value : null) : null;
}

/** Normalizes a falsy/whitespace display name to null (never identity proof). */
export function normalizeDisplayName(name: string | null | undefined): string | null {
  return typeof name === "string" && name.trim() ? name : null;
}

function wireDecisionToStatus(value: unknown): { status: ApprovalListItem["status"] } | { unknown: string } {
  switch (value) {
    case "Pending":
    case "":
    case undefined:
    case null:
      return { status: "pending" };
    case "Approved":
      return { status: "approved" };
    case "Rejected":
      return { status: "rejected" };
    default:
      return { unknown: String(value) };
  }
}

const NOT_SUPPLIED_TARGET: ApprovalTarget = { kind: null, name: null, namespace: null };
const NOT_SUPPLIED_SOURCE: ApprovalSource = { clusterId: null, environment: null };

function mapList(dto: Record<string, unknown>): ApprovalReadState<readonly ApprovalListItem[]> {
  const rows = Array.isArray(dto.approval_requests) ? dto.approval_requests : [];
  const items: ApprovalListItem[] = [];
  let excluded = 0;
  let excludedValue = "";
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    const name = asString(record.name);
    if (!name) continue;
    const decision = wireDecisionToStatus(record.decision);
    if ("unknown" in decision) {
      excluded += 1;
      excludedValue = decision.unknown;
      continue;
    }
    const requiredBy = asString(record.required_by);
    items.push({
      id: name,
      // The RAR's own server-injected namespace: canonical identity
      // context, deliberately not projected into target scope (G4).
      namespace: asNullableString(record.namespace),
      parentRequestId: asString(record.remediation_request),
      target: NOT_SUPPLIED_TARGET,
      source: NOT_SUPPLIED_SOURCE,
      submitter: null,
      createdAt: null,
      deadline: requiredBy,
      status: decision.status,
      workflowConfidence: typeof record.workflow_confidence === "number" ? record.workflow_confidence : null,
      rcaConfidence: typeof record.rca_confidence === "number" ? record.rca_confidence : null,
      confidenceLevel: asNullableString(record.confidence_level),
    });
  }
  if (excluded > 0) {
    return {
      status: "partial",
      data: items,
      missingFields: [],
      message: `${excluded} ${excluded === 1 ? "request was" : "requests were"} excluded because the decision value "${excludedValue}" is unrecognized.`,
      observedAt: new Date().toISOString(),
    };
  }
  return { status: "ready", data: items, observedAt: new Date().toISOString() };
}

function mapWorkflowSnapshot(value: unknown): ApprovalWorkflowReference | null {
  // Exact workflow ID/version comes only from the recorded Spec.Workflow
  // snapshot. RecommendedWorkflow (compact name+version) is never a
  // substitute: no name/latest/first-record matching.
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const id = asString(record.workflowId ?? record.workflow_id ?? record.WorkflowID);
  if (!id) return null;
  const version = asNullableString(record.version);
  if (version === null) return null;
  return {
    id,
    version,
    displayName: asNullableString(record.displayName ?? record.name),
    rationale: asNullableString(record.rationale),
    parameters: null,
  };
}

function mapParentEvidence(value: unknown): ApprovalReadState<ApprovalRelatedEvidence> {
  if (!value || typeof value !== "object") {
    return { status: "unavailable", message: "Related evidence is unavailable. The loaded RAR context remains reviewable." };
  }
  const record = value as Record<string, unknown>;
  const state = asString(record.state);
  const truncated = record.truncated === true;
  const parent = record.parent && typeof record.parent === "object" ? (record.parent as Record<string, unknown>) : null;
  const approval = parent && parent.approval && typeof parent.approval === "object"
    ? (parent.approval as Record<string, unknown>)
    : {};
  const targetResource = parent && parent.target_resource && typeof parent.target_resource === "object"
    ? (parent.target_resource as Record<string, unknown>)
    : {};

  if (state === "missing") {
    return { status: "missing", message: "The server-resolved parent request for this approval is missing." };
  }
  if (state !== "complete") {
    return { status: "unavailable", message: "Related evidence is unavailable. The loaded RAR context remains reviewable." };
  }
  if (!parent) {
    // Truncation dropped the whole projection: partial, with the loss named.
    if (truncated) {
      const truncatedEvidence: ApprovalParentEvidence = {
        kind: "parent-evidence",
        state: "partial",
        missingFields: ["parentEvidence.parent (truncated server-side)"],
        projection: null,
      };
      return { status: "ready", data: truncatedEvidence, observedAt: new Date().toISOString() };
    }
    return { status: "unavailable", message: "Related evidence is unavailable. The loaded RAR context remains reviewable." };
  }

  const evidence: ApprovalParentEvidence = {
    kind: "parent-evidence",
    state: truncated ? "partial" : "complete",
    missingFields: truncated ? ["parentEvidence.parent (truncated server-side)"] : [],
    projection: {
      parentRequestId: asString(parent.name),
      overallPhase: asString(parent.overall_phase),
      // Per-field not-supplied: an absent field never nulls the projection.
      target: {
        kind: asNullableString(targetResource.kind),
        name: asNullableString(targetResource.name),
        namespace: asNullableString(targetResource.namespace),
      },
      source: {
        clusterId: asNullableString(parent.cluster_id),
        environment: asNullableString(parent.signal_source),
      },
      approvalRequiredBy: asString(approval.required_by),
      decision: asNullableString(approval.decision),
      decidedBy: asNullableString(approval.decided_by),
      decidedAt: asNullableString(approval.decided_at),
      expired: typeof approval.expired === "boolean" ? approval.expired : null,
    },
  };
  return { status: "ready", data: evidence, observedAt: new Date().toISOString() };
}

/**
 * kubernaut#2761 contract v1.0.1 (frozen): RAR-scoped review-evidence read
 * (`kubernaut_list_approval_request_evidence`). Purely additive: no existing
 * tool call changes. The console sends `rar_id` only (the server's ParseRARID
 * prefers it over `name`, which is never sent) and never sends `limit`: the
 * frozen bounds are 1–50 with default 25, and the side-panel rendering uses
 * the server default so the page size stays constant across a continuation.
 *
 * §8 (informational): the upstream read trail's `tool_executed` detail carries
 * `resource_name` (the requested RAR name) and `correlation_fingerprint` =
 * sha256("rar-evidence:" + rar_name) — a fingerprint of the REQUESTED RAR
 * identity, not the resolved correlation. The console never derives or echoes
 * correlations client-side; `correlationId` below is only the wire value as
 * recorded.
 */
const RAR_EVIDENCE_TOOL = "kubernaut_list_approval_request_evidence";
/**
 * SI-10: the contract's opaque forward cursor is decimal digits only. A
 * cursor that does not match is refused client-side before any dispatch —
 * never sent, never retried with a guessed shape.
 */
const RAR_EVIDENCE_CURSOR_PATTERN = /^[0-9]+$/;

/** Client-side SI-10 check shared by the dispatch path and the mapper. */
export function isValidRarEvidenceCursor(value: string): boolean {
  return RAR_EVIDENCE_CURSOR_PATTERN.test(value);
}

/**
 * AU-3-adjacent: the recorded wire actor, mapped as recorded. `kind` is
 * intentionally lossy by upstream contract (`human` iff actor_type was
 * "user", else `service`); anything else maps to null, never guessed.
 */
function mapRarEvidenceActor(value: unknown): ApprovalRarEvidenceEvent["actor"] {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  if (kind !== "human" && kind !== "service") return null;
  return { kind, name: asNullableString(record.name) };
}

/**
 * Recognized wire keys of the 20-field event projection. A row that carries
 * none of them is not an event row (wrong shape), so it is excluded and
 * named — never mapped to an all-null event that would render as plausible
 * data (mapList's `name`-required precedent).
 */
const RAR_EVIDENCE_EVENT_KEYS = [
  "id", "version", "time", "phase", "category", "type", "action", "outcome", "actor",
  "acting_user", "initiator", "reviewer", "reason", "policy_ref", "resource", "severity",
  "cluster_id", "namespace", "legal_hold", "retention_days",
] as const;

/**
 * Typed passthrough, per-field nullable: `version` is never coerced between
 * number and string, booleans and numbers stay typed, and every absent field
 * stays null (not blank, not inferred).
 */
function mapRarEvidenceEvent(row: unknown): ApprovalRarEvidenceEvent | null {
  if (!row || typeof row !== "object") return null;
  const record = row as Record<string, unknown>;
  if (!RAR_EVIDENCE_EVENT_KEYS.some((key) => key in record)) return null;
  const version = record.version;
  return {
    id: asNullableString(record.id),
    version: typeof version === "string" || typeof version === "number" ? version : null,
    time: asNullableString(record.time),
    phase: asNullableString(record.phase),
    category: asNullableString(record.category),
    type: asNullableString(record.type),
    action: asNullableString(record.action),
    outcome: asNullableString(record.outcome),
    actor: mapRarEvidenceActor(record.actor),
    actingUser: asNullableString(record.acting_user),
    initiator: asNullableString(record.initiator),
    reviewer: asNullableString(record.reviewer),
    // Server-side redaction truncates these two to 512 runes; rendered as
    // recorded, never re-derived.
    reason: asNullableString(record.reason),
    policyRef: asNullableString(record.policy_ref),
    resource: asNullableString(record.resource),
    severity: asNullableString(record.severity),
    clusterId: asNullableString(record.cluster_id),
    namespace: asNullableString(record.namespace),
    legalHold: typeof record.legal_hold === "boolean" ? record.legal_hold : null,
    retentionDays: typeof record.retention_days === "number" ? record.retention_days : null,
  };
}

interface RarEvidencePaging {
  hasMore: boolean;
  nextCursor: string | null;
  total: number | null;
  malformedCursor: boolean;
}

function mapRarEvidencePaging(value: unknown): RarEvidencePaging | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  // An object carrying none of the recognized paging keys is not paging
  // metadata: mapping it would present malformed metadata as a terminal
  // successful read, so it fails visible as an unreadable response instead.
  if (!("has_more" in record) && !("next_cursor" in record) && !("total" in record)) return null;
  const nextCursor = asNullableString(record.next_cursor);
  const hasMore = record.has_more === true;
  // SI-10: a malformed server cursor is never stored as an offerable
  // continuation — the adapter would refuse to dispatch it, so the mapper
  // drops it and the read names the loss instead of rendering a permanently
  // failing Load-more.
  const cursorValid = nextCursor === null || isValidRarEvidenceCursor(nextCursor);
  return {
    hasMore,
    nextCursor: cursorValid ? nextCursor : null,
    total: typeof record.total === "number" ? record.total : null,
    malformedCursor: !cursorValid,
  };
}

/**
 * Wire `state` → console read state, pinned to the frozen kubernaut#2761
 * contract v1.0 state table:
 * - RAR not found / empty RemediationRequestRef.Name / zero events /
 *   correlation spanning cases / PaginationKnown=false without events /
 *   offset past end of a resolvable correlation's tail → `not_found` wire
 *   (missing RAR / empty-ref / zero-event / spanning map to `missing`;
 *   offset-past-end arrives as wire `empty`).
 * - PaginationKnown=false with events / case-scan failure or exhaustion /
 *   DS query error → wire `unavailable`.
 * - has_more or byte-trim → wire `partial` (`truncated=true` only for a
 *   byte-trimmed page; the two signals are distinct by contract).
 *
 * `next_cursor = offset + len(events_served)` whenever `has_more ||
 * truncated`, so a byte-trimmed page never skips dropped events: the console
 * always drives continuation off `next_cursor` and never computes
 * offset+limit itself.
 *
 * SAR denial is a guard-level tool rejection, never a response state (the
 * enum omits forbidden by design): permission-denied tool errors map to the
 * `forbidden` read state through the normal read-error classification.
 */
function mapRarEvidenceReadState(
  wireState: string,
  page: ApprovalRarEvidencePage,
  excludedEvents: number,
  malformedCursor: boolean,
  absentCursor: boolean,
  observedAt: string,
): ApprovalReadState<ApprovalRarEvidencePage> {
  const missingFields: string[] = [];
  let message: string | undefined;
  // Frozen F1: `truncated` means the served page was byte-trimmed to fit the
  // 16 KB tool-output cap (tail/oldest events dropped) — distinct from
  // has_more. Surfaced as an honest partial, never silently dropped (AU-6).
  if (page.truncated) {
    missingFields.push("rarEvidence.truncated (page trimmed server-side to fit the output cap)");
    message = "This evidence page was trimmed server-side to fit the tool-output cap; the oldest events on this page were dropped.";
  }
  if (malformedCursor) missingFields.push("rarEvidence.nextCursor (malformed server cursor)");
  if (absentCursor) {
    missingFields.push("rarEvidence.nextCursor (absent while more evidence exists)");
    message = message ?? "The server reports more evidence exists but did not supply a continuation cursor, so no further pages can be loaded.";
  }
  if (excludedEvents > 0) {
    missingFields.push(`rarEvidence.events (${excludedEvents} malformed ${excludedEvents === 1 ? "event was" : "events were"} excluded)`);
    message = `${excludedEvents} evidence ${excludedEvents === 1 ? "event was" : "events were"} excluded because the row did not match the recorded shape.`;
  }

  switch (wireState) {
    case "success":
    case "partial":
      if (missingFields.length > 0) {
        return { status: "partial", data: page, missingFields, observedAt, message };
      }
      return { status: "ready", data: page, observedAt };
    case "empty":
      // Offset past the end of a resolvable correlation — the only source of
      // wire `empty` per the frozen state table; distinct from not_found and
      // unavailable.
      return { status: "empty", observedAt };
    case "not_found":
      return { status: "missing", message: "The server does not record review evidence for this approval request." };
    case "unavailable":
      return { status: "unavailable", message: "Review evidence is unavailable for this approval request." };
    default:
      // Fail closed: an unrecognized state is never guessed into data.
      return { status: "unavailable", message: `The RAR evidence read returned an unrecognized state "${wireState}".` };
  }
}

/**
 * Deterministic shape validation: a data-carrying wire state without an
 * events array and a paging object is a wrong-shape payload and fails
 * visibly as an honest unavailable, like every other mapped read.
 */
function mapRarEvidencePage(dto: Record<string, unknown>): ApprovalReadState<ApprovalRarEvidencePage> {
  const wireState = asString(dto.state);
  if (wireState === null) {
    return { status: "unavailable", message: "The RAR evidence read returned an unreadable response." };
  }
  const carriesData = wireState === "success" || wireState === "partial";
  const paging = mapRarEvidencePaging(dto.paging);
  if (carriesData && (!Array.isArray(dto.events) || paging === null)) {
    return { status: "unavailable", message: "The RAR evidence read returned an unreadable response." };
  }

  const events: ApprovalRarEvidenceEvent[] = [];
  let excluded = 0;
  if (Array.isArray(dto.events)) {
    for (const row of dto.events) {
      const event = mapRarEvidenceEvent(row);
      if (event === null) excluded += 1;
      else events.push(event);
    }
  }

  const page: ApprovalRarEvidencePage = {
    kind: "rar-evidence",
    rarName: asNullableString(dto.rar_name),
    correlationId: asNullableString(dto.correlation_id),
    caseId: asNullableString(dto.case_id),
    completeness: dto.completeness === "complete" || dto.completeness === "partial" ? dto.completeness : null,
    truncated: dto.truncated === true,
    hasMore: paging ? paging.hasMore : false,
    nextCursor: paging ? paging.nextCursor : null,
    // Point-in-time count for this page, as recorded; never a client-side total.
    total: paging ? paging.total : null,
    events,
  };
  return mapRarEvidenceReadState(
    wireState,
    page,
    excluded,
    paging ? paging.malformedCursor : false,
    // Frozen contract: next_cursor is set whenever has_more || truncated.
    // More evidence (including a byte-trimmed page whose dropped events
    // stay reachable only through the cursor) without a cursor is a
    // contract violation: named as a loss, never silently swallowed.
    paging !== null && paging.nextCursor === null && (paging.hasMore || dto.truncated === true),
    new Date().toISOString(),
  );
}

function mapDecisionAttribution(dto: Record<string, unknown>): {
  decision: ApprovalDecision | null;
  status: ApprovalReview["decision"]["status"];
  decidedBy: string | null;
  decidedAt: string | null;
} {
  const wireDecision = asNullableString(dto.decision);
  const decidedBy = asNullableString(dto.decided_by);
  const decidedAt = asNullableString(dto.decided_at);
  if (wireDecision === "Approved" || wireDecision === "Rejected") {
    return {
      decision: wireDecision,
      status: wireDecision === "Approved" ? "approved" : "rejected",
      decidedBy,
      decidedAt,
    };
  }
  if (wireDecision !== null && wireDecision !== "Pending") {
    return { decision: null, status: "decided-elsewhere", decidedBy, decidedAt };
  }
  return { decision: null, status: "pending", decidedBy: null, decidedAt: null };
}

/**
 * Display-only reviewed-content fingerprint. It never leaves the browser and
 * is never the decision binding: kubernaut#2760's binding is the opaque
 * `review_token` the server returns on the read (`ApprovalReview.reviewToken`).
 * This only lets the confirmation snapshot name what was reviewed.
 */
export function fingerprintApprovalReview(review: Pick<ApprovalReview, "id" | "parentRequestId" | "deadline" | "expired" | "workflowConfidence" | "rcaConfidence" | "workflow">): string {
  const workflow = review.workflow ? `${review.workflow.id}@${review.workflow.version}` : "none";
  return [
    review.id,
    review.parentRequestId ?? "",
    review.deadline ?? "",
    String(review.expired),
    String(review.workflowConfidence),
    String(review.rcaConfidence),
    workflow,
  ].join("\u0000");
}

function mapReview(name: string, dto: Record<string, unknown>): ApprovalReview {
  const requiredBy = asString(dto.required_by);
  const expired = dto.expired === true;
  const attribution = mapDecisionAttribution(dto);
  const workflow = mapWorkflowSnapshot(dto.workflow);
  const workflowConfidence = typeof dto.workflow_confidence === "number" ? dto.workflow_confidence : Number.NaN;
  const rcaConfidence = typeof dto.rca_confidence === "number" ? dto.rca_confidence : null;
  const parentEvidence = mapParentEvidence(dto.parent_evidence);
  const parentProjection = parentEvidence.status === "ready" && parentEvidence.data.kind === "parent-evidence"
    ? parentEvidence.data.projection
    : null;

  return {
    id: name,
    requestNamespace: asNullableString(dto.namespace),
    uid: null,
    parentRequestId: asString(dto.remediation_request) ?? parentProjection?.parentRequestId ?? null,
    // Target/source come only from the bounded server-resolved parent
    // projection; the RAR namespace is the object's own namespace and is
    // deliberately not borrowed as target scope (G4).
    target: parentProjection ? parentProjection.target : NOT_SUPPLIED_TARGET,
    source: parentProjection ? parentProjection.source : NOT_SUPPLIED_SOURCE,
    submitter: null,
    reviewer: null,
    createdAt: null,
    deadline: requiredBy,
    expired,
    approvalRationale: asNullableString(dto.why_approval_required ?? dto.reason),
    investigationSummary: asNullableString(dto.investigation_summary),
    workflow,
    workflowConfidence,
    rcaConfidence,
    confidenceLevel: asNullableString(dto.confidence_level),
    reviewedContentVersion: "",
    // kubernaut#2760: the server-issued reviewed-content binding, taken
    // verbatim. Never derived here; an absent field stays null so the write
    // path can fail closed instead of guessing.
    reviewToken: asString(dto.review_token),
    relatedEvidence: parentEvidence,
    decision: {
      status: attribution.status,
      decision: attribution.decision,
      // Live attribution is the server record, rendered as recorded strings;
      // the browser never asserts the actor.
      actor: attribution.decidedBy !== null || attribution.decidedAt !== null
        ? { displayName: attribution.decidedBy, principal: null, role: "reviewer" }
        : null,
      reason: null,
      decidedAt: attribution.decidedAt,
    },
  };
}

function reviewReadState(review: ApprovalReview): ApprovalReadState<ApprovalReview> {
  // notSupplied partition: only a missing workflowConfidence downgrades the
  // read to partial. Every other absent field is display-level not-supplied.
  if (!Number.isFinite(review.workflowConfidence)) {
    return {
      status: "partial",
      data: { ...review, workflowConfidence: Number.NaN },
      missingFields: ["workflowConfidence"],
      observedAt: new Date().toISOString(),
    };
  }
  return { status: "ready", data: review, observedAt: new Date().toISOString() };
}

function decideErrorClassification(error: WireError, onAuthLost?: () => void): ApprovalDecisionResult {
  if (error.message.toLowerCase().startsWith(PERMISSION_DENIED_PREFIX)) {
    return { status: "forbidden", message: error.message };
  }
  if (isAuthRejection(error)) {
    observeAuthLoss(error, onAuthLost);
    return { status: "authentication-required", message: "The decision could not be submitted because the session must be re-authenticated." };
  }
  // #416 c5a561 sweep: the three marker arms below never fire on a
  // body-quoting -1 — its message embeds untrusted wire text, and a poisoned
  // marker must not convert an unknown, possibly-recorded write into a
  // definitive rejection that skips reconciliation (isMarkerEligible is the
  // one predicate every marker arm in this file shares; mirrors
  // ChatContainer's bindingDenial -1 discipline).
  if (isMarkerEligible(error) && error.message.includes(DEADLINE_MARKER)) {
    return { status: "expired", message: "The server rejected the decision: the approval deadline has passed." };
  }
  // Reviewed-content binding denials (kubernaut#2760). `stale` is the closest
  // existing outcome and the honest one: the reviewed snapshot no longer binds
  // this request, the server recorded nothing, and the only way forward is a
  // fresh read (which yields a fresh token). It is deliberately not `unknown`/
  // `unknown-blocked`, which mean "a write may have committed".
  if (isMarkerEligible(error) && error.message.toLowerCase().includes(REVIEW_CONTENT_STALE_MARKER)) {
    return {
      status: "stale",
      message: "The server rejected the decision because the reviewed content is stale: this request changed, or was replaced, after it was read. Re-read the request and decide again from the current content.",
    };
  }
  if (isMarkerEligible(error) && error.message.toLowerCase().includes(REVIEW_TOKEN_REQUIRED_MARKER)) {
    return {
      status: "stale",
      message: "The server rejected the decision because the reviewed-content binding was missing or malformed. Re-read the request and decide again from the current read.",
    };
  }
  // Verified ambiguity marker, client fence markers (a fence after dispatch
  // may hide a committed write), and every unclassified error all reconcile
  // the same way: reread, never replay.
  return { status: "unknown", message: `The decision outcome is unresolved: ${error.message}` };
}

/** Post-write reconciliation: the reread, never the write result, decides. */
async function reconcileByRead(
  input: ApprovalDecisionInput,
  readInternal: (requestId: string) => Promise<ApprovalReadState<ApprovalReview>>,
): Promise<ApprovalDecisionResult> {
  const reread = await readInternal(input.requestId);
  if (reread.status === "ready" || reread.status === "partial" || reread.status === "stale") {
    const recorded = reread.data.decision;
    if (recorded.decision === input.decision) {
      return {
        status: "accepted",
        receipt: {
          source: "live",
          requestId: input.requestId,
          requestUid: null,
          decision: input.decision,
          decidedBy: recorded.actor?.displayName ?? null,
          decidedAt: recorded.decidedAt,
        },
      };
    }
    if (recorded.decision !== null) {
      return { status: "conflict", message: "The server records a different decision for this request." };
    }
    return { status: "unknown", message: "The decision outcome is unresolved: the server still records this request as pending." };
  }
  if (reread.status === "fenced") {
    return { status: "unknown-blocked", message: `The decision outcome is unresolved and the session was fenced: ${readStateMessage(reread)}` };
  }
  if (reread.status === "missing") {
    return { status: "unknown-blocked", message: "The decision outcome is unresolved — the request could not be re-read. Re-read to reconcile." };
  }
  return { status: "unknown-blocked", message: `The decision outcome is unresolved — the request could not be re-read: ${readStateMessage(reread)}` };
}

export function createApprovalLiveAdapter(options: ApprovalLiveAdapterOptions): ApprovalReviewAdapter {
  const call = options.call;
  const onAuthLost = options.onAuthLost;
  const now = options.now ?? (() => Date.now());

  async function readInternal(requestId: string): Promise<ApprovalReadState<ApprovalReview>> {
    let result: McpResult;
    try {
      result = await call("kubernaut_get_approval_request", { name: requestId, include_parent_evidence: true });
    } catch {
      return { status: "unavailable", message: "The approval request could not be read." };
    }
    if (isErrorResult(result)) {
      const classified = classifyReadError(result.error, onAuthLost);
      if (classified.status === "forbidden") return { status: "forbidden", message: classified.message };
      if (classified.status === "fenced") {
        return { status: "fenced", reason: classified.reason, message: classified.message };
      }
      // No verified not-found marker exists upstream: an unknown-name read is
      // unavailable, never guessed as missing.
      return { status: "unavailable", message: classified.message };
    }
    const payload = extractToolPayload(result);
    if (!payload) return { status: "unavailable", message: "The approval request read returned an unreadable response." };
    const review = mapReview(requestId, payload);
    // Display copy only: a browser-local descriptor of what was reviewed. The
    // decision binding is review.reviewToken, taken verbatim from the server.
    review.reviewedContentVersion = fingerprintApprovalReview(review);
    return reviewReadState(review);
  }

  return {
    source: "live",
    now,
    async list() {
      let result: McpResult;
      try {
        result = await call("kubernaut_list_approval_requests", {});
      } catch {
        return { status: "unavailable", message: "The approval request list could not be read." };
      }
      if (isErrorResult(result)) {
        const classified = classifyReadError(result.error, onAuthLost);
        if (classified.status === "forbidden") return { status: "forbidden", message: classified.message };
        if (classified.status === "fenced") return { status: "fenced", reason: classified.reason, message: classified.message };
        return { status: "unavailable", message: classified.message };
      }
      const payload = extractToolPayload(result);
      if (!payload) return { status: "unavailable", message: "The approval request list returned an unreadable response." };
      return mapList(payload);
    },

    read: readInternal,

    /**
     * kubernaut#2761 typed, paged, RAR-scoped review-evidence read. The
     * backend tool is not deployed yet: an undeployed tool surfaces through
     * the normal read-error classification as an honest fail-closed state
     * (forbidden/fenced/unavailable), never as data or a stuck loading line.
     */
    async readRarEvidence(requestId: string, cursor?: string): Promise<ApprovalReadState<ApprovalRarEvidencePage>> {
      // SI-10: validate the continuation cursor client-side before any
      // dispatch. A malformed cursor is refused without a request.
      let cursorArg: string | undefined;
      if (cursor !== undefined) {
        if (typeof cursor !== "string" || !isValidRarEvidenceCursor(cursor)) {
          return { status: "unavailable", message: "The evidence continuation cursor was malformed, so no read was sent." };
        }
        cursorArg = cursor;
      }
      let result: McpResult;
      try {
        // No `limit`: the frozen bounds are 1–50 default 25 and the console
        // uses the server default (constant page size across continuations).
        // Continuation drives off the server's `next_cursor`
        // (offset + len(events_served)), never a client-computed offset.
        result = await call(RAR_EVIDENCE_TOOL, {
          rar_id: requestId,
          ...(cursorArg !== undefined ? { cursor: cursorArg } : {}),
        });
      } catch {
        return { status: "unavailable", message: "The RAR evidence could not be read." };
      }
      if (isErrorResult(result)) {
        const classified = classifyReadError(result.error, onAuthLost);
        if (classified.status === "forbidden") return { status: "forbidden", message: classified.message };
        if (classified.status === "fenced") return { status: "fenced", reason: classified.reason, message: classified.message };
        return { status: "unavailable", message: classified.message };
      }
      const payload = extractToolPayload(result);
      if (!payload) return { status: "unavailable", message: "The RAR evidence read returned an unreadable response." };
      return mapRarEvidencePage(payload);
    },

    async retryEvidence(requestId) {
      const state = await readInternal(requestId);
      if (state.status === "ready" || state.status === "partial" || state.status === "stale") {
        return state.data.relatedEvidence;
      }
      if (state.status === "fenced") return { status: "fenced", reason: state.reason, message: state.message };
      if (state.status === "forbidden") return { status: "forbidden", message: state.message };
      return { status: "unavailable", message: readStateMessage(state) };
    },

    async decide(input: ApprovalDecisionInput): Promise<ApprovalDecisionResult> {
      // kubernaut#2760: kubernaut_approve binds the decision to the reviewed
      // instance and content through a required `review_token`. Without one in
      // hand there is nothing honest to send, so fail closed: no write is
      // dispatched, nothing can have committed, and a fresh read is the only
      // way forward.
      const reviewToken = input.reviewToken && input.reviewToken.trim() ? input.reviewToken : null;
      if (reviewToken === null) {
        return {
          status: "stale",
          message: "The reviewed-content binding is missing for this request, so no decision was sent. Re-read the request to obtain a current binding before deciding.",
        };
      }
      let result: McpResult;
      try {
        result = await call("kubernaut_approve", {
          rar_name: input.requestId,
          decision: input.decision,
          reason: input.reason,
          // Verbatim server token: never derived, normalized or re-fingerprinted.
          review_token: reviewToken,
        });
      } catch {
        // Transport exception: the write may have committed. Reconcile by read.
        result = { error: { code: -1, message: "The decision request failed before an outcome was known." } };
      }
      if (isErrorResult(result)) {
        const classified = decideErrorClassification(result.error, onAuthLost);
        // Definitive failures return directly; every unknown-class outcome
        // (verified ambiguity marker, client fence, unclassified error)
        // reconciles by read before another write could be allowed.
        if (classified.status !== "unknown") return classified;
        return reconcileByRead(input, readInternal);
      }

      // Tool success is not authoritative decision evidence: reconcile by
      // rereading the authoritative request in the same trusted scope.
      return reconcileByRead(input, readInternal);
    },
  };
}
