/**
 * Parsing and mapping for the chat card's `kubernaut_get_approval_request`
 * reads (kubernaut#2760). Pure helpers, shared by the card-render fetch and
 * the binding refresh that follows a reviewed-content denial, so both read
 * the same wire shape. Every payload is untrusted: a JSON scalar (e.g.
 * literal `null`) maps to "no data", never a throw (#254).
 */
import type { ApprovalRequest } from "../hooks/useChat";

/** A parsed JSON payload is only usable as a record; any scalar maps to null. */
function asRecordOrNull(parsed: unknown): Record<string, unknown> | null {
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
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
    confidence: (data.confidence as number) ?? 0,
    confidenceLevel: (data.confidence_level as string) ?? (data.confidenceLevel as string) ?? "Medium",
    reason: (data.reason as string) ?? (data.whyApprovalRequired as string)
      ?? (data.why_approval_required as string) ?? "Workflow execution requires human approval.",
    whyApprovalRequired: (data.whyApprovalRequired as string) ?? (data.why_approval_required as string) ?? undefined,
    recommendedWorkflow: (data.recommendedWorkflow ?? data.recommended_workflow) as ApprovalRequest["recommendedWorkflow"],
    recommendedActions: (data.recommendedActions ?? data.recommended_actions) as ApprovalRequest["recommendedActions"],
    alternativesConsidered: (data.alternativesConsidered ?? data.alternatives_considered) as ApprovalRequest["alternativesConsidered"],
    investigationSummary: (data.investigationSummary as string) ?? (data.investigation_summary as string) ?? undefined,
    evidenceCollected: (data.evidenceCollected ?? data.evidence_collected) as string[] | undefined,
    policyEvaluation: (data.policyEvaluation ?? data.policy_evaluation) as ApprovalRequest["policyEvaluation"],
    requiredBy: (data.requiredBy as string) ?? (data.required_by as string) ?? new Date(Date.now() + 300_000).toISOString(),
    reviewToken: (data.review_token as string) ?? (data.reviewToken as string) ?? undefined,
    // Empty string is the CRD's stored "no decision" value; normalize THAT
    // spelling to undefined (reports nothing decided — the consumer's
    // abstain path). The tool DTO's "Pending" spelling passes through
    // VERBATIM: the consumer's pending branch keys on it (F1/F2 re-open).
    decision: ((data.decision as string) || undefined),
    decidedBy: ((data.decided_by as string) || (data.decidedBy as string) || undefined),
  };
}
