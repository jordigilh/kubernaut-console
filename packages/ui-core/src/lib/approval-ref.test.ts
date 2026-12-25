import { describe, it, expect } from "vitest";
import {
  approvalRefMarkerFromSessionEventPayload,
  isApprovalRefCandidate,
  isApprovalRefMarker,
  verifyApprovalRefAgainstApprovalsList,
} from "./approval-ref";
import type { ApprovalListItem } from "./approval-review";

// Control objectives (kubernaut-console#406): ASVS V4.1/V5.1 — the
// approval_ref candidate is UNTRUSTED INPUT (forward-only legacy sessions
// keep the model-authored rr_id hint forever, kubernaut#2909) and every
// candidate must be verified against the authoritative approvals read
// before it backs any link; FedRAMP AU-2/AU-3 — verification asserts
// EXISTENCE only, never decision attribution (owner-accepted adjacency
// residual, kubernaut#2903 GAP 2).

function listItem(parentRequestId: string | null, id: string): ApprovalListItem {
  return {
    id,
    namespace: null,
    parentRequestId,
    target: { kind: null, name: null, namespace: null },
    source: { clusterId: null, environment: null },
    submitter: null,
    createdAt: null,
    deadline: null,
    status: "pending",
    workflowConfidence: null,
    rcaConfidence: null,
    confidenceLevel: null,
  };
}

describe("isApprovalRefCandidate", () => {
  it("UT-CONSOLE-406-010: a nonempty string is a candidate, compared AS RECEIVED (never trimmed or normalized — server-owned opaque identity)", () => {
    expect(isApprovalRefCandidate("rr-123")).toBe("rr-123");
    // Whitespace is PART of the opaque id, not noise to trim.
    expect(isApprovalRefCandidate(" rr-123 ")).toBe(" rr-123 ");
  });

  it("UT-CONSOLE-406-011: absent/empty/non-string values mean NO candidate (the spec's optional marker), never a fabricated one", () => {
    expect(isApprovalRefCandidate(undefined)).toBeNull();
    expect(isApprovalRefCandidate(null)).toBeNull();
    expect(isApprovalRefCandidate("")).toBeNull();
    expect(isApprovalRefCandidate(123)).toBeNull();
    expect(isApprovalRefCandidate({ ref: "rr-1" })).toBeNull();
  });
});

describe("verifyApprovalRefAgainstApprovalsList", () => {
  it("UT-CONSOLE-406-012: a parentRequestId match against the authoritative list read verifies EXISTENCE and yields the RAR name", () => {
    const items = [listItem("rr-other", "rar-a"), listItem("rr-1", "rar-b")];
    expect(verifyApprovalRefAgainstApprovalsList("rr-1", items)).toEqual({ rarName: "rar-b" });
  });

  it("UT-CONSOLE-406-013: no match verifies nothing — the candidate never backs a link", () => {
    const items = [listItem("rr-other", "rar-a")];
    expect(verifyApprovalRefAgainstApprovalsList("rr-1", items)).toBeNull();
    expect(verifyApprovalRefAgainstApprovalsList("", items)).toBeNull();
  });

  it("UT-CONSOLE-406-014: multiple matches still verify (existence is the claim); the pick is read-order navigation only, never attribution", () => {
    // The owner-accepted adjacency residual (kubernaut#2903 GAP 2): a
    // matching approval establishes the approval EXISTS — NOT that it
    // belongs to this decision. No cross-source join disambiguates here.
    const items = [listItem("rr-1", "rar-first"), listItem("rr-1", "rar-second")];
    expect(verifyApprovalRefAgainstApprovalsList("rr-1", items)).toEqual({ rarName: "rar-first" });
  });

  it("UT-CONSOLE-406-015: a null parentRequestId on a list row is 'not supplied', never a match", () => {
    const items = [listItem(null, "rar-null-parent")];
    expect(verifyApprovalRefAgainstApprovalsList("rr-1", items)).toBeNull();
  });

  // Row ids are validated exactly like the candidate: non-empty string,
  // AS RECEIVED (never trimmed — server-owned opaque identity, UT-406-010
  // parity). A whitespace-padded id IS usable and returned verbatim. An
  // unusable row is SKIPPED, not fatal — a later row with the same
  // parentRequestId and a valid id can still back the name, and existence
  // verification is unaffected either way.
  it("UT-CONSOLE-406-089: a list row whose id is unusable is SKIPPED, not fatal — a later row with the same parentRequestId and a valid id backs the name (existence verification unaffected)", () => {
    expect(verifyApprovalRefAgainstApprovalsList("rr-1", [
      listItem("rr-1", ""),
      listItem("rr-1", "rar-valid"),
    ])).toEqual({ rarName: "rar-valid" });
    expect(verifyApprovalRefAgainstApprovalsList("rr-1", [
      listItem("rr-1", "  rar-padded  "),
    ])).toEqual({ rarName: "  rar-padded  " });
    // Every matching row unusable → no name to return, though the candidate matched.
    expect(verifyApprovalRefAgainstApprovalsList("rr-1", [
      listItem("rr-1", ""),
    ])).toBeNull();
  });
});

describe("approvalRefMarkerFromSessionEventPayload", () => {
  it("UT-CONSOLE-406-016: the pinned-spec shape projects a session-approval-ref marker from payload.approval_ref", () => {
    expect(approvalRefMarkerFromSessionEventPayload({ approval_ref: "rr-abc" }))
      .toEqual({ ref: "rr-abc", source: "session-approval-ref" });
  });

  it("UT-CONSOLE-406-017: absent/malformed approval_ref means no candidate (fail-closed, never fabricated)", () => {
    expect(approvalRefMarkerFromSessionEventPayload({})).toBeNull();
    expect(approvalRefMarkerFromSessionEventPayload({ approval_ref: "" })).toBeNull();
    expect(approvalRefMarkerFromSessionEventPayload({ approval_ref: 42 })).toBeNull();
    expect(approvalRefMarkerFromSessionEventPayload(undefined)).toBeNull();
    expect(approvalRefMarkerFromSessionEventPayload(null)).toBeNull();
    // Near-miss shapes: non-string object/array payloads are
    // never candidates.
    expect(approvalRefMarkerFromSessionEventPayload({ approval_ref: {} })).toBeNull();
    expect(approvalRefMarkerFromSessionEventPayload({ approval_ref: [] })).toBeNull();
  });

  it("UT-CONSOLE-406-017b: a whitespace-only approval_ref IS a candidate (opaque server-owned ids are never trimmed — pinned at the projection level)", () => {
    expect(approvalRefMarkerFromSessionEventPayload({ approval_ref: " " }))
      .toEqual({ ref: " ", source: "session-approval-ref" });
  });
});

describe("isApprovalRefMarker (persisted/restored shape)", () => {
  it("UT-CONSOLE-406-018: validates the marker a tampered snapshot may carry — only a well-formed {ref, source} survives restore", () => {
    expect(isApprovalRefMarker({ ref: "rar-1", source: "live-rar" })).toBe(true);
    expect(isApprovalRefMarker({ ref: "rr-1", source: "session-approval-ref" })).toBe(true);
    expect(isApprovalRefMarker({ ref: "", source: "live-rar" })).toBe(false);
    expect(isApprovalRefMarker({ ref: "rar-1", source: "unknown" })).toBe(false);
    expect(isApprovalRefMarker({ ref: "rar-1" })).toBe(false);
    expect(isApprovalRefMarker("rar-1")).toBe(false);
    expect(isApprovalRefMarker(null)).toBe(false);
    // The source set is CASE-SENSITIVE and whitespace-exact —
    // near-miss variants are rejected, never normalized.
    expect(isApprovalRefMarker({ ref: "rar-1", source: "live-RAR" })).toBe(false);
    expect(isApprovalRefMarker({ ref: "rar-1", source: " live-rar" })).toBe(false);
    expect(isApprovalRefMarker({ ref: "rar-1", source: "Live-rar" })).toBe(false);
    // Prototype-chain near-misses: inherited property names must NOT
    // pass the membership check — the guard consults OWN properties only.
    expect(isApprovalRefMarker({ ref: "rar-1", source: "toString" })).toBe(false);
    expect(isApprovalRefMarker({ ref: "rar-1", source: "constructor" })).toBe(false);
    expect(isApprovalRefMarker({ ref: "rar-1", source: "hasOwnProperty" })).toBe(false);
    expect(isApprovalRefMarker({ ref: "rar-1", source: "__proto__" })).toBe(false);
  });
});
