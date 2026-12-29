// The durable lightweight approval reference marker and its
// console-side verification seam.
//
// Design contract: the chat transcript
// carries ONLY this marker for approvals — never the approval card, live or
// resynced. The marker is a CANDIDATE KEY ONLY: every candidate must be
// verified against the authoritative approvals read before it can back any
// link or action surface (ASVS 7.x render-time access control; mandatory
// permanent defense-in-depth).
//
// Forward-only legacy: sessions stored before
// the server-grounded identity keep the model-authored rr_id hint forever,
// so a session-approval-ref candidate is UNTRUSTED INPUT in every session —
// newer sessions are verified exactly the same way, never trusted.
//
// Accepted residual (owner-ruled, do not re-litigate): the marker carries
// the session's ACTIVE RR identity; a matching approval establishes the
// approval EXISTS — not that it belongs to this decision. Verification
// asserts existence only, never attribution, and the console adds NO
// cross-source joins to the transcript read to resolve adjacency.

import type { ApprovalListItem } from "./approval-review";
// The candidate-key validator delegates to the shared wire validator:
// both contracts are the same predicate (nonempty string or null), so
// one implementation serves both (ensemble-3 dedup finding).
import { asNullableString } from "./wire-string";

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
 *   `payload.approval_ref` (pinned spec) — the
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

const APPROVAL_REF_SOURCES: ReadonlySet<string> = new Set(["live-rar", "session-approval-ref"]);

/**
 * Validates an untrusted `approval_ref` candidate. The value is compared
 * AS RECEIVED — never trimmed or normalized (the id is server-owned opaque
 * metadata; the console must not redefine a server-owned identity:
 * trimming could join distinct decisions or suppress valid candidates as
 * duplicates). Only a nonempty string is a candidate; null/undefined/""/
 * non-strings mean "no candidate" (the spec marks the field optional).
 */
export function isApprovalRefCandidate(value: unknown): string | null {
  return asNullableString(value);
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
    && APPROVAL_REF_SOURCES.has(marker.source);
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
  const match = items.find((item) => item.parentRequestId === candidate);
  return match === undefined ? null : { rarName: match.id };
}

/**
 * The single construction site for the live-rar marker literal (#470,
 * #406 post-merge cleanup): the live A2A status stream's
 * `approval_request` artifact writes its RAR name through this factory
 * so the source-stamping has one home beside the marker model. The
 * candidate stays UNTRUSTED input (see `ApprovalRefMarker.ref`). The
 * sibling session-approval-ref literal is a DIFFERENT source, constructed
 * in its own projection below — deliberately not folded (#470 scopes
 * only the live-rar literal).
 */
export function liveRarApprovalRef(ref: string): ApprovalRefMarker {
  return { ref, source: "live-rar" };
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
