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
import type {
  ApprovalDecision,
  ApprovalDecisionInput,
  ApprovalDecisionResult,
  ApprovalListItem,
  ApprovalParentEvidence,
  ApprovalReadState,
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

function isFenceSession(error: WireError): boolean {
  return error.code === 404 || FENCE_SESSION_MARKERS.some((marker) => error.message.includes(marker));
}

function isFenceTransport(error: WireError): boolean {
  return error.message.includes(FENCE_TRANSPORT_MARKER);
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

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNullableString(value: unknown): string | null {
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
  if (error.message.includes(DEADLINE_MARKER)) {
    return { status: "expired", message: "The server rejected the decision: the approval deadline has passed." };
  }
  // Reviewed-content binding denials (kubernaut#2760). `stale` is the closest
  // existing outcome and the honest one: the reviewed snapshot no longer binds
  // this request, the server recorded nothing, and the only way forward is a
  // fresh read (which yields a fresh token). It is deliberately not `unknown`/
  // `unknown-blocked`, which mean "a write may have committed".
  if (error.message.toLowerCase().includes(REVIEW_CONTENT_STALE_MARKER)) {
    return {
      status: "stale",
      message: "The server rejected the decision because the reviewed content is stale: this request changed, or was replaced, after it was read. Re-read the request and decide again from the current content.",
    };
  }
  if (error.message.toLowerCase().includes(REVIEW_TOKEN_REQUIRED_MARKER)) {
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
