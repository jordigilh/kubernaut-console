/**
 * Parsing and mapping for the chat card's `kubernaut_get_approval_request`
 * reads (kubernaut#2760). Pure helpers, shared by the card-render fetch and
 * the binding refresh that follows a reviewed-content denial, so both read
 * the same wire shape. Every payload is untrusted: a JSON scalar (e.g.
 * literal `null`) maps to "no data", never a throw (#254).
 */
import type { ApprovalRequest } from "../hooks/useChat";
import { asNullableString } from "./wire-string";

/** A parsed JSON payload is only usable as a record; any scalar maps to null. */
function asRecordOrNull(parsed: unknown): Record<string, unknown> | null {
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

/**
 * Normalizes a wire list of string items (evidenceCollected and
 * policyEvaluation.matchedRules): only an array keeps the field, and
 * only non-empty string items survive — a non-string OR empty-string
 * item would render as a direct JSX child in ApprovalCard's lists, and
 * the empty string abstains per the mapper's scalar convention (ASVS
 * V5.1; the convention's valid-wire receipts live in the slice's plan
 * doc). An EMPTY result list abstains like the
 * empty string does for scalar fields: it falls through to the alternate
 * wire spelling, and absent-both maps to undefined for evidenceCollected
 * (or the explicit [] default in asPolicyEvaluation's matchedRules) — an
 * explicit "no items" is indistinguishable from malformed at the mapping
 * boundary, by design.
 */
function asStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => asNullableString(item) !== null);
  return items.length > 0 ? items : undefined;
}

/**
 * Normalizes the wire's deadline fields: only a non-empty string that
 * parses to a finite instant passes — an unparseable string would feed
 * Date.parse downstream (the countdown, ApprovalReviewPage's deadline)
 * and produce NaN (ASVS V5.1).
 */
function asDeadline(value: unknown): string | null {
  const text = asNullableString(value);
  return text !== null && Number.isFinite(Date.parse(text)) ? text : null;
}

/**
 * Shape-guards the wire's recommended-workflow projection. The DTO
 * family's id key is `name` (crd_tools.go maps RAR
 * RecommendedWorkflow.WorkflowID to recommended_workflow.name; version
 * optional, no rationale on the wire — the rar-stage-3 matrix). The
 * camel/snake/Go id spellings are accepted as a defensive fallback
 * chain mirroring mapWorkflowSnapshot's ID chain; `version` and
 * `rationale` accept their plain spellings only. A missing id abstains;
 * missing version/rationale map to the explicit unknown spelling ""
 * (ASVS V5.1).
 */
function asRecommendedWorkflow(value: unknown): ApprovalRequest["recommendedWorkflow"] {
  const record = asRecordOrNull(value);
  if (!record) return undefined;
  const workflowId = asNullableString(record.name)
    ?? asNullableString(record.workflowId) ?? asNullableString(record.workflow_id) ?? asNullableString(record.WorkflowID);
  if (!workflowId) return undefined;
  return {
    workflowId,
    version: asNullableString(record.version) ?? "",
    rationale: asNullableString(record.rationale) ?? "",
  };
}

/**
 * Shape-guards a wire list of string-record items: only an array keeps
 * the field, and only items whose projection yields a value survive
 * (ASVS V5.1). An all-malformed or empty list abstains.
 */
function asItemList<T>(value: unknown, project: (record: Record<string, unknown>) => T | null): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.flatMap((item) => {
    const record = asRecordOrNull(item);
    if (!record) return [];
    const projected = project(record);
    return projected === null ? [] : [projected];
  });
  return items.length > 0 ? items : undefined;
}

/**
 * Shape-guards the wire's recommended actions: each item needs a string
 * action and rationale (ASVS V5.1).
 */
function asRecommendedActions(value: unknown): ApprovalRequest["recommendedActions"] {
  return asItemList(value, (record) => {
    const action = asNullableString(record.action);
    const rationale = asNullableString(record.rationale);
    return action !== null && rationale !== null ? { action, rationale } : null;
  });
}

/**
 * Shape-guards the wire's alternatives-considered list: each item needs
 * a string approach and prosCons (ASVS V5.1).
 */
function asAlternativesConsidered(value: unknown): ApprovalRequest["alternativesConsidered"] {
  return asItemList(value, (record) => {
    const approach = asNullableString(record.approach);
    const prosCons = asNullableString(record.prosCons) ?? asNullableString(record.pros_cons);
    return approach !== null && prosCons !== null ? { approach, prosCons } : null;
  });
}

/**
 * Shape-guards the wire's policy evaluation: a missing/non-string
 * policy name abstains (the whole section), matched rules keep only
 * non-empty string items (each renders as a direct JSX child), and a
 * missing decision maps to the empty-string "no decision" spelling so
 * consumers can distinguish it from a recorded decision (ASVS V5.1).
 * Object-level camel/snake resolution is the caller's ??:
 * a camel object with a VALID policy name wins even when its rules or
 * decision are malformed — partial data preserves the section, and the
 * object's own field-level snake fallbacks (matchedRules) still apply;
 * the whole-object fall-through happens only when the policy NAME
 * abstains (the section's identity). Pinned by UT-CONSOLE-473-007.
 */
function asPolicyEvaluation(value: unknown): ApprovalRequest["policyEvaluation"] {
  const record = asRecordOrNull(value);
  if (!record) return undefined;
  const policyName = asNullableString(record.policyName) ?? asNullableString(record.policy_name);
  if (!policyName) return undefined;
  return {
    policyName,
    matchedRules: asStringList(record.matchedRules) ?? asStringList(record.matched_rules) ?? [],
    decision: asNullableString(record.decision) ?? "",
  };
}

/**
 * Whether a parsed kubernaut_get_approval_request payload carries the
 * DTO's identity field at any mapped level. The backend ALWAYS emits
 * `name` (non-omitempty), so a payload without one is not live data — a
 * caller can refuse to fabricate a card from it. Shares the mapper's own
 * resolution levels (dtoNameLevels), so the guard and toApprovalRequest
 * cannot diverge.
 */
export function hasLiveDtoName(parsed: Record<string, unknown>): boolean {
  const { meta, data } = dtoNameLevels(parsed);
  return asNullableString(meta?.name) !== null || asNullableString(data.name) !== null;
}

/** The mapper's data-resolution levels, shared by toApprovalRequest and
 * hasLiveDtoName: metadata, and data = spec ?? parsed. */
function dtoNameLevels(parsed: Record<string, unknown>): { meta: Record<string, unknown> | null; data: Record<string, unknown> } {
  return {
    meta: asRecordOrNull(parsed.metadata),
    data: asRecordOrNull(parsed.spec) ?? parsed,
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
  const { meta, data } = dtoNameLevels(parsed);
  return {
    name: asNullableString(meta?.name) ?? asNullableString(data.name) ?? rarName,
    namespace: asNullableString(meta?.namespace) ?? asNullableString(data.namespace) ?? undefined,
    remediationRequestName: asNullableString(asRecordOrNull(data.remediationRequestRef)?.name)
      ?? asNullableString(data.remediation_request) ?? asNullableString(data.remediationRequest) ?? undefined,
    confidence: typeof data.confidence === "number" && Number.isFinite(data.confidence) ? data.confidence : 0,
    confidenceLevel: asNullableString(data.confidence_level) ?? asNullableString(data.confidenceLevel) ?? "Medium",
    reason: asNullableString(data.reason) ?? asNullableString(data.whyApprovalRequired)
      ?? asNullableString(data.why_approval_required) ?? "Workflow execution requires human approval.",
    whyApprovalRequired: asNullableString(data.whyApprovalRequired) ?? asNullableString(data.why_approval_required) ?? undefined,
    recommendedWorkflow: asRecommendedWorkflow(data.recommendedWorkflow) ?? asRecommendedWorkflow(data.recommended_workflow),
    recommendedActions: asRecommendedActions(data.recommendedActions) ?? asRecommendedActions(data.recommended_actions),
    alternativesConsidered: asAlternativesConsidered(data.alternativesConsidered)
      ?? asAlternativesConsidered(data.alternatives_considered),
    // The untrusted wire family normalizes at the mapping boundary
    // (ASVS V5.1): every mapped field takes its abstain/default
    // spelling on a malformed shape, and — for the fields that keep
    // them — the camel/snake fallbacks normalize FIRST so a malformed
    // camel value falls through to a valid snake value — a blind cast
    // would pass objects into typed fields. The round-identity trio
    // below (reviewToken, decidedBy, rarUid) is the exception by the
    // owner's naming directive: one key per value, the DTO's canonical
    // snake spelling only, no fallbacks.
    // Empty strings and empty arrays fall through the same way (the
    // valid-wire ""-receipts live in the slice's plan doc). The two
    // "no data" list spellings differ by design: evidenceCollected
    // abstains to undefined, policyEvaluation.matchedRules stamps []
    // (the type requires the field; ApprovalCard.tsx's length guard
    // treats both identically — pinned by the ApprovalCard cells).
    // The recommended trio's asymmetry is type-driven: the workflow
    // singleton maps missing version/rationale to the explicit-unknown
    // "" (the wire never carries them; abstaining would drop every real
    // payload), while list ITEMS missing a required field drop (no
    // unknown spelling exists for item fields).
    investigationSummary: asNullableString(data.investigationSummary) ?? asNullableString(data.investigation_summary) ?? undefined,
    evidenceCollected: asStringList(data.evidenceCollected) ?? asStringList(data.evidence_collected),
    policyEvaluation: asPolicyEvaluation(data.policyEvaluation) ?? asPolicyEvaluation(data.policy_evaluation),
    requiredBy: asDeadline(data.requiredBy) ?? asDeadline(data.required_by)
      ?? new Date(Date.now() + 300_000).toISOString(),
    // The round-identity fields (reviewToken, decidedBy, rarUid) read the
    // DTO's canonical wire spelling ONLY (the backend DTO's json tags) —
    // one key per value per the owner's naming directive (see the
    // boundary note above; approval-live.ts reads the same backend tool
    // DTO's snake fields directly — a separate boundary). The SSE artifact
    // family is a DIFFERENT wire with its own spelling: its camelCase
    // rarUid is read by the text-payload mappers (useChat) per the backend
    // event contract, and the resolution's decidedBy rides the parsed
    // payload — the two producers spell the same logical fields
    // differently, and each boundary maps its own producer's spelling.
    // The `decision` field is single-key (no snake/camel pair exists —
    // unlike the trio, nothing was collapsed there). The other mapped fields above keep their
    // standing camel/snake fallbacks.
    // Normalized to camelCase HERE, the single boundary.
    reviewToken: asNullableString(data.review_token) ?? undefined,
    // Empty string is the CRD's stored "no decision" value; normalize THAT
    // spelling to undefined (reports nothing decided — the consumer's
    // abstain path). The tool DTO's "Pending" spelling passes through
    // VERBATIM: the consumer's pending branch keys on it (F1/F2 re-open).
    decision: asNullableString(data.decision) ?? undefined,
    decidedBy: asNullableString(data.decided_by) ?? undefined,
    // The RAR instance UID — the approval-round identity, mapped
    // once at this boundary from the DTO's snake spelling (omitempty —
    // absent means the name-only fallback, never a wrong-state).
    rarUid: asNullableString(data.rar_uid) ?? undefined,
  };
}
