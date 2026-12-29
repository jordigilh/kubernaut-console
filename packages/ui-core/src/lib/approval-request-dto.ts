/**
 * Parsing and mapping for the chat card's `kubernaut_get_approval_request`
 * reads (kubernaut#2760). Pure helpers, shared by the card-render fetch and
 * the binding refresh that follows a reviewed-content denial, so both read
 * the same wire shape. Every payload is untrusted: a JSON scalar (e.g.
 * literal `null`) maps to "no data", never a throw (#254).
 */
import type { ApprovalRequest } from "../hooks/useChat";
import { asNullableString } from "./approval-live";

/** A parsed JSON payload is only usable as a record; any scalar maps to null. */
function asRecordOrNull(parsed: unknown): Record<string, unknown> | null {
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

/**
 * Normalizes the wire's string-list evidence field: only an array keeps
 * the field, and only string items survive — a non-string item would
 * render as a direct JSX child in ApprovalCard's evidence list (#473
 * sweep, ASVS V5.1).
 */
function asEvidenceCollected(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string");
  return items.length > 0 ? items : undefined;
}

/**
 * Shape-guards the wire's policy evaluation: a missing/non-string
 * policy name abstains (the whole section), matched rules keep only
 * string items (each renders as a direct JSX child), and the decision
 * string normalizes like its siblings (#473 sweep, ASVS V5.1).
 */
function asPolicyEvaluation(value: unknown): ApprovalRequest["policyEvaluation"] {
  const record = asRecordOrNull(value);
  if (!record) return undefined;
  const policyName = asNullableString(record.policyName) ?? asNullableString(record.policy_name);
  if (!policyName) return undefined;
  return {
    policyName,
    matchedRules: asEvidenceCollected(record.matchedRules ?? record.matched_rules) ?? [],
    decision: asNullableString(record.decision) ?? "",
  };
}

/** Extracts the JSON payload of a kubernaut_get_approval_request tool result. */
export function parseApprovalToolResult(result: unknown): Record<string, unknown> {
  // A success-shaped response may still carry no payload — or a payload that
  // parses to a JSON scalar (e.g. literal `null`); treat both as empty rather
  // than throwing, so a failed re-read surfaces as "no binding".
  if (!result || typeof result !== "object") return {};
  const rawResult = result as { content?: Array<{ type: string; text: string }> } | Record<string, unknown>;
  if ("content" in rawResult && Array.isArray(rawResult.content)) {
    const textEntry = rawResult.content.find((c: { type: string; text: string }) => c.type === "text");
    if (!textEntry?.text) return {};
    try {
      return asRecordOrNull(JSON.parse(textEntry.text)) ?? {};
    } catch {
      return {};
    }
  }
  return rawResult as Record<string, unknown>;
}

/**
 * Maps a parsed kubernaut_get_approval_request payload onto the chat card's
 * ApprovalRequest.
 */
export function toApprovalRequest(parsed: Record<string, unknown>, rarName: string): ApprovalRequest {
  const spec = (parsed.spec as Record<string, unknown>) ?? undefined;
  const data = spec ?? parsed;
  const meta = parsed.metadata as Record<string, unknown> | undefined;
  return {
    name: (meta?.name as string) ?? (data.name as string) ?? rarName,
    namespace: (meta?.namespace as string) ?? (data.namespace as string) ?? undefined,
    remediationRequestName: (data.remediationRequestRef as { name?: string })?.name
      ?? (data.remediation_request as string) ?? (data.remediationRequest as string) ?? undefined,
    confidence: typeof data.confidence === "number" ? data.confidence : 0,
    confidenceLevel: asNullableString(data.confidence_level) ?? asNullableString(data.confidenceLevel) ?? "Medium",
    reason: asNullableString(data.reason) ?? asNullableString(data.whyApprovalRequired)
      ?? asNullableString(data.why_approval_required) ?? "Workflow execution requires human approval.",
    whyApprovalRequired: asNullableString(data.whyApprovalRequired) ?? asNullableString(data.why_approval_required) ?? undefined,
    recommendedWorkflow: (data.recommendedWorkflow ?? data.recommended_workflow) as ApprovalRequest["recommendedWorkflow"],
    recommendedActions: (data.recommendedActions ?? data.recommended_actions) as ApprovalRequest["recommendedActions"],
    alternativesConsidered: (data.alternativesConsidered ?? data.alternatives_considered) as ApprovalRequest["alternativesConsidered"],
    // The wire family normalizes untrusted values at the mapping boundary
    // (#473 sweep, ASVS V5.1): every field a consumer renders, coerces, or
    // forwards takes its abstain/default spelling on a non-string shape —
    // a blind cast would pass objects through into typed fields.
    investigationSummary: asNullableString(data.investigationSummary) ?? asNullableString(data.investigation_summary) ?? undefined,
    evidenceCollected: asEvidenceCollected(data.evidenceCollected ?? data.evidence_collected),
    policyEvaluation: asPolicyEvaluation(data.policyEvaluation ?? data.policy_evaluation),
    requiredBy: asNullableString(data.requiredBy) ?? asNullableString(data.required_by)
      ?? new Date(Date.now() + 300_000).toISOString(),
    reviewToken: asNullableString(data.review_token) ?? asNullableString(data.reviewToken) ?? undefined,
    // Empty string is the CRD's stored "no decision" value; normalize THAT
    // spelling to undefined (reports nothing decided — the consumer's
    // abstain path). The tool DTO's "Pending" spelling passes through
    // VERBATIM: the consumer's pending branch keys on it (F1/F2 re-open).
    decision: asNullableString(data.decision) ?? undefined,
    decidedBy: asNullableString(data.decided_by) ?? asNullableString(data.decidedBy) ?? undefined,
  };
}
