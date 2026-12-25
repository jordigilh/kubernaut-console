// #406 — the durable lightweight approval reference marker and its
// console-side verification seam.
//
// Owner ruling (kubernaut#2903 GAP 2, 2026-12-21): the chat transcript
// carries ONLY this marker for approvals — never the approval card, live or
// resynced. The marker is a CANDIDATE KEY ONLY: every candidate must be
// verified against the authoritative approvals read before it can back any
// link or action surface (ASVS 7.x render-time access control; mandatory
// permanent defense-in-depth).
//
// Forward-only legacy (kubernaut#2909 / PR #2931): sessions stored before
// the server-grounded identity keep the model-authored rr_id hint forever,
// so a session-approval-ref candidate is UNTRUSTED INPUT in every session —
// post-#2909 sessions are verified exactly the same way, never trusted.
//
// Accepted residual (owner-ruled, do not re-litigate): the marker carries
// the session's ACTIVE RR identity; a matching approval establishes the
// approval EXISTS — not that it belongs to this decision. Verification
// asserts existence only, never attribution, and the console adds NO
// cross-source joins to the transcript read to resolve adjacency.

import type { ApprovalListItem } from "./approval-review";

/**
 * Which read family projected the candidate — drives which authoritative
 * read verifies it.
 *
 * - `live-rar`: the live A2A status stream's `approval_request` artifact.
 *   The candidate is the RAR name from the shape-validated payload. Its
 *   control-bearing verification is the `kubernaut_get_approval_request`
 *   read that gates the permission-checked side card (a forbidden or
 *   missing read renders no approval UI at all).
 * - `session-approval-ref`: the session-events resync read's
 *   `payload.approval_ref` (pinned spec, kubernaut#2908 lineage) — the
 *   stored present_decision function call's rr_id argument. An OPTIONAL
 *   string; absent marker = no candidate. Verified against the approvals
 *   LIST read family by parent-request identity
 *   (`verifyApprovalRefAgainstApprovalsList`).
 */
export type ApprovalRefSource = "live-rar" | "session-approval-ref";

/** The transcript's durable lightweight approval reference marker. */
export interface ApprovalRefMarker {
  /** The CANDIDATE KEY ONLY — untrusted input until verified. */
  ref: string;
  /** Which read family projected the candidate (drives verification). */
  source: ApprovalRefSource;
}

const APPROVAL_REF_SOURCES = {
  "live-rar": true,
  "session-approval-ref": true,
} satisfies Record<ApprovalRefSource, true>;
/**
 * Validates an untrusted `approval_ref` candidate (plan §3). The value is
 * compared AS RECEIVED — never trimmed or normalized (the id is server-owned opaque
 * metadata; the console must not redefine a server-owned identity:
 * trimming could join distinct decisions or suppress valid candidates as
 * duplicates). Only a nonempty string is a candidate; null/undefined/""/
 * non-strings mean "no candidate" (the spec marks the field optional).
 */
export function isApprovalRefCandidate(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Runtime shape guard for a persisted/restored marker (untrusted snapshot
 * input — the same validation gates both the snapshot write projection and
 * the restore projection).
 */
export function isApprovalRefMarker(value: unknown): value is ApprovalRefMarker {
  if (!value || typeof value !== "object") return false;
  const marker = value as Record<string, unknown>;
  return isApprovalRefCandidate(marker.ref) !== null
    && typeof marker.source === "string"
    // OWN-property membership only: `in` walks the prototype chain, so a
    // tampered snapshot carrying source "toString"/"constructor"/"__proto__"
    // would pass that form. Object.hasOwn instead asks whether THIS string
    // is an own property key of the constant — only the two declared source
    // literals can answer true.
    && Object.hasOwn(APPROVAL_REF_SOURCES, marker.source);
}

/**
 * Trust rule (owner-ruled): verify a session-approval-ref candidate (an RR
 * identity) against the authoritative approvals LIST read family
 * (`kubernaut_list_approval_requests` → `ApprovalListItem.parentRequestId`,
 * the wire's `remediation_request`). A match establishes the approval
 * EXISTS — never that it belongs to any particular decision (the
 * owner-accepted adjacency residual). The list read's ordering is not
 * contractual, so the returned name is a read-order pick for navigation
 * only; verification itself is the boolean fact. Multiple matches still
 * verify (existence), zero matches verify nothing.
 */
export function verifyApprovalRefAgainstApprovalsList(
  ref: string,
  items: readonly ApprovalListItem[],
): { rarName: string } | null {
  const candidate = isApprovalRefCandidate(ref);
  if (candidate === null) return null;
  // The row's id is validated the same way the candidate is — non-empty,
  // AS RECEIVED (never trimmed: it is a server-owned opaque id; trimming
  // could mint a name the server never issued). A row whose id is unusable
  // is skipped, not fatal: a later row carrying the same parentRequestId
  // with a usable id still backs the navigation name, and verification
  // (existence) is unaffected.
  const match = items.find(
    (item) => item.parentRequestId === candidate && typeof item.id === "string" && item.id.length > 0,
  );
  return match === undefined ? null : { rarName: match.id };
}

/**
 * Projects the marker from a session-events resync payload (pinned spec
 * `SessionEventPayload`): `approval_ref` is an OPTIONAL string — absent
 * marker = no candidate, never a fabricated one.
 */
export function approvalRefMarkerFromSessionEventPayload(
  payload: { approval_ref?: unknown } | undefined | null,
): ApprovalRefMarker | null {
  if (!payload || typeof payload !== "object") return null;
  const candidate = isApprovalRefCandidate(payload.approval_ref);
  return candidate === null ? null : { ref: candidate, source: "session-approval-ref" };
}
