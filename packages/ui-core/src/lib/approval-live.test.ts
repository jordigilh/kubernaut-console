import { describe, expect, it, vi } from "vitest";
import { createApprovalLiveAdapter, fingerprintApprovalReview, normalizeDisplayName } from "./approval-live";
import type { ApprovalLiveCall } from "./approval-live";
import type { McpResult } from "./mcp-client";
import type { ApprovalDecisionInput, ApprovalReview } from "./approval-review";

function toolResult(payload: unknown): McpResult {
  return { result: { content: [{ type: "text", text: JSON.stringify(payload) }] } };
}

function errorResult(code: number, message: string): McpResult {
  return { error: { code, message } };
}

const REVIEWER = { displayName: "Operator B", principal: "iss\u0000sub-op-b", role: "reviewer" as const };

// kubernaut#2760 wire shape: opaque `v1:<64 hex>`, derived server-side from the
// RAR instance and reviewed spec. The console never derives or validates it.
const REVIEW_TOKEN = `v1:${"a1".repeat(32)}`;

function pendingDetailDto(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "rar-rr-1",
    review_token: REVIEW_TOKEN,
    namespace: "kubernaut-system",
    remediation_request: "rr-1",
    decision: "Pending",
    required_by: "2027-01-01T00:00:00Z",
    expired: false,
    workflow_confidence: 0.9,
    rca_confidence: 0.4,
    confidence_level: "High",
    workflow: { workflowId: "wf-1", version: "1.0.0" },
    why_approval_required: "Policy requires human approval",
    investigation_summary: "Investigated",
    parent_evidence: {
      state: "complete",
      complete: true,
      truncated: false,
      parent: {
        name: "rr-1",
        namespace: "kubernaut-system",
        uid: "uid-1",
        overall_phase: "AwaitingApproval",
        cluster_id: "spoke-a",
        signal_source: "prometheus",
        target_resource: { kind: "Deployment", name: "checkout-api", namespace: "payments" },
        approval: { required_by: "2027-01-01T00:00:00Z" },
      },
    },
    ...overrides,
  };
}

function decisionInput(requestId: string, decision: "Approved" | "Rejected" = "Approved"): ApprovalDecisionInput {
  return {
    requestId,
    requestUid: null,
    decision,
    reason: "Recorded justification",
    reviewedContentVersion: "fingerprint",
    reviewToken: REVIEW_TOKEN,
    reviewer: REVIEWER,
  };
}

describe("approval-live list mapping", () => {
  it("maps only compact-DTO fields and marks the rest not supplied (no compact-DTO enrichment)", async () => {
    const call = vi.fn(async () => toolResult({
      approval_requests: [
        { name: "rar-a", namespace: "ns", decision: "Pending", remediation_request: "rr-a", workflow_confidence: 0.8, confidence_level: "High", required_by: "2027-01-01T00:00:00Z" },
        { name: "rar-b", namespace: "ns", decision: "Approved", remediation_request: "rr-b", workflow_confidence: 0.7 },
      ],
      count: 2,
    })) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const state = await adapter.list();
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    expect(state.data).toHaveLength(2);
    const [a, b] = state.data;
    expect(a.id).toBe("rar-a");
    expect(a.status).toBe("pending");
    // The RAR's own namespace is surfaced as identity context, never target scope.
    expect(a.namespace).toBe("ns");
    expect(a.parentRequestId).toBe("rr-a");
    expect(a.deadline).toBe("2027-01-01T00:00:00Z");
    expect(a.workflowConfidence).toBe(0.8);
    // The compact list DTO supplies none of these; never inferred.
    expect(a.target).toEqual({ kind: null, name: null, namespace: null });
    expect(a.source).toEqual({ clusterId: null, environment: null });
    expect(a.submitter).toBeNull();
    expect(a.createdAt).toBeNull();
    expect(b.status).toBe("approved");
    expect(b.deadline).toBeNull();
    // Exactly one unfiltered call; filtering stays client-side.
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][1]).toEqual({});
  });

  it("excludes rows with unrecognized decision values and names them in a partial message", async () => {
    const call = vi.fn(async () => toolResult({
      approval_requests: [
        { name: "rar-a", decision: "Pending", remediation_request: "rr-a", workflow_confidence: 0.8 },
        { name: "rar-x", decision: "DeprecatedValue", remediation_request: "rr-x", workflow_confidence: 0.5 },
      ],
      count: 2,
    })) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const state = await adapter.list();
    expect(state.status).toBe("partial");
    if (state.status !== "partial") return;
    expect(state.data).toHaveLength(1);
    expect(state.data[0].id).toBe("rar-a");
    expect(state.message).toBe('1 request was excluded because the decision value "DeprecatedValue" is unrecognized.');
  });
});

describe("approval-live read mapping", () => {
  it("surfaces the RAR's own namespace in the detail read without borrowing it as target scope", async () => {
    const call = vi.fn(async () => toolResult(pendingDetailDto())) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const state = await createApprovalLiveAdapter({ call }).read("rar-rr-1");
    if (state.status !== "ready") throw new Error("expected ready");
    expect(state.data.requestNamespace).toBe("kubernaut-system");
    // Target scope still comes only from the parent projection.
    expect(state.data.target.namespace).toBe("payments");
  });

  it("maps the detail read with unknowns explicit, the server binding token, and a display-only fingerprint", async () => {
    const call = vi.fn(async () => toolResult(pendingDetailDto())) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const state = await adapter.read("rar-rr-1");
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    const review = state.data;
    expect(review.id).toBe("rar-rr-1");
    expect(review.uid).toBeNull();
    expect(review.expired).toBe(false);
    expect(review.deadline).toBe("2027-01-01T00:00:00Z");
    expect(review.workflow).toMatchObject({ id: "wf-1", version: "1.0.0" });
    expect(review.rcaConfidence).toBe(0.4);
    // Target/source come from the bounded parent projection.
    expect(review.target).toEqual({ kind: "Deployment", name: "checkout-api", namespace: "payments" });
    expect(review.source).toEqual({ clusterId: "spoke-a", environment: "prometheus" });
    // Decision reason is not in the read: not-supplied, never fabricated.
    expect(review.decision.reason).toBeNull();
    // The reviewed-content binding is the server's token, verbatim.
    expect(review.reviewToken).toBe(REVIEW_TOKEN);
    // The fingerprint stays local display copy; it is never the binding.
    expect(review.reviewedContentVersion).toBe(fingerprintApprovalReview(review));
    expect(review.reviewedContentVersion).not.toBe(REVIEW_TOKEN);
  });

  it("maps a read without a review_token to a null binding, never a synthesized one", async () => {
    const call = vi.fn(async () => toolResult(pendingDetailDto({ review_token: undefined }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const state = await createApprovalLiveAdapter({ call }).read("rar-rr-1");
    if (state.status !== "ready") throw new Error("expected ready");
    expect(state.data.reviewToken).toBeNull();
  });

  it("downgrades to partial only for missing workflowConfidence (notSupplied partition)", async () => {
    const call = vi.fn(async () => toolResult(pendingDetailDto({ workflow_confidence: undefined }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const state = await adapter.read("rar-rr-1");
    expect(state.status).toBe("partial");
    if (state.status !== "partial") return;
    expect(state.missingFields).toEqual(["workflowConfidence"]);
  });

  it("keeps a ready read when optional fields are absent (display-level not-supplied)", async () => {
    const call = vi.fn(async () => toolResult(pendingDetailDto({
      parent_evidence: { state: "unavailable", complete: false },
      rca_confidence: undefined,
    }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const state = await adapter.read("rar-rr-1");
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    expect(state.data.rcaConfidence).toBeNull();
    expect(state.data.target.kind).toBeNull();
    expect(state.data.relatedEvidence.status).toBe("unavailable");
  });

  it("marks truncated parent evidence partial with a named missing field", async () => {
    const call = vi.fn(async () => toolResult(pendingDetailDto({
      parent_evidence: { state: "complete", complete: false, truncated: true },
    }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const state = await adapter.read("rar-rr-1");
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    expect(state.data.relatedEvidence.status).toBe("ready");
    const evidence = state.data.relatedEvidence;
    if (evidence.status !== "ready" || evidence.data.kind !== "parent-evidence") return;
    expect(evidence.data.state).toBe("partial");
    expect(evidence.data.missingFields).toContain("parentEvidence.parent (truncated server-side)");
    expect(evidence.data.projection).toBeNull();
  });

  it("maps an unknown-name read to unavailable, never guessed as missing", async () => {
    const call = vi.fn(async () => errorResult(-1, "some unclassified backend error")) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const state = await adapter.read("rar-nope");
    expect(state.status).toBe("unavailable");
  });
});

describe("approval-live read/list error classification (verified markers only)", () => {
  const cases: Array<{ name: string; result: McpResult; expected: string; authLost?: boolean }> = [
    { name: "permission-denied prefix", result: errorResult(-32000, "permission denied: approver role required"), expected: "forbidden" },
    { name: "HTTP 401", result: errorResult(401, "HTTP 401: Unauthorized"), expected: "fenced", authLost: true },
    { name: "JSON-RPC -32002", result: errorResult(-32002, "access denied"), expected: "fenced", authLost: true },
    { name: "client invalidated", result: errorResult(-1, "MCP client invalidated"), expected: "fenced" },
    { name: "session superseded", result: errorResult(-1, "MCP session superseded"), expected: "fenced" },
    { name: "scoped session expiry", result: errorResult(404, "invalid during session initialization"), expected: "fenced" },
    { name: "response size limit", result: errorResult(-1, "MCP response exceeds the configured size limit"), expected: "fenced" },
    { name: "SSE size limit", result: errorResult(-1, "MCP SSE event exceeds the configured size limit"), expected: "fenced" },
    { name: "unclassified", result: errorResult(-1, "boom"), expected: "unavailable" },
  ];

  for (const { name, result, expected, authLost } of cases) {
    it(`classifies ${name} as ${expected}`, async () => {
      const onAuthLost = vi.fn();
      const call = vi.fn(async () => result) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
      const adapter = createApprovalLiveAdapter({ call, onAuthLost });

      const state = await adapter.read("rar-a");
      expect(state.status).toBe(expected);
      if (expected === "fenced" && state.status === "fenced") {
        expect(state.reason).toBe(name.includes("size limit") ? "transport" : "session");
      }
      expect(onAuthLost).toHaveBeenCalledTimes(authLost ? 1 : 0);
    });
  }

  it("does not treat a 'permission denied' substring as a prefix match", async () => {
    const call = vi.fn(async () => errorResult(-32000, "tool failed: not permission denied at all")) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });
    const state = await adapter.read("rar-a");
    expect(state.status).toBe("unavailable");
  });
});

describe("approval-live decide classification and acceptance", () => {
  it("accepts on decision-only identity with server-recorded attribution", async () => {
    const call = vi.fn()
      .mockResolvedValueOnce(toolResult({ status: "Approved", message: "ok" }))
      .mockResolvedValueOnce(toolResult(pendingDetailDto({ decision: "Approved", decided_by: "op-a", decided_at: "2026-12-02T10:00:00Z" }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const result = await adapter.decide(decisionInput("rar-rr-1"));
    expect(result.status).toBe("accepted");
    if (result.status !== "accepted") return;
    expect(result.receipt.source).toBe("live");
    expect(result.receipt.requestId).toBe("rar-rr-1");
    expect(result.receipt.requestUid).toBeNull();
    if (result.receipt.source === "live") {
      expect(result.receipt.decidedBy).toBe("op-a");
      expect(result.receipt.decidedAt).toBe("2026-12-02T10:00:00Z");
    }
    // The write is verified by an authoritative reread, not the tool result.
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[1][0]).toBe("kubernaut_get_approval_request");
  });

  it("sends the name-based wire contract with the server review_token verbatim (#2783)", async () => {
    const call = vi.fn()
      .mockResolvedValueOnce(toolResult({ status: "Approved" }))
      .mockResolvedValueOnce(toolResult(pendingDetailDto({ decision: "Approved", decided_by: "op-a" }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });
    await adapter.decide(decisionInput("rar-rr-1"));
    const approveArgs = call.mock.calls[0];
    expect(approveArgs[0]).toBe("kubernaut_approve");
    expect(approveArgs[1]).toEqual({
      rar_name: "rar-rr-1",
      decision: "Approved",
      reason: "Recorded justification",
      review_token: REVIEW_TOKEN,
    });
    // The browser-local display fingerprint is never part of the write.
    expect(approveArgs[1]).not.toHaveProperty("reviewedContentVersion");
  });

  it("forwards the token returned by the read without rewriting it", async () => {
    const wireToken = `v1:${"0f".repeat(32)}`;
    const call = vi.fn()
      .mockResolvedValueOnce(toolResult(pendingDetailDto({ review_token: wireToken })))
      .mockResolvedValueOnce(toolResult({ status: "Approved" }))
      .mockResolvedValueOnce(toolResult(pendingDetailDto({ decision: "Approved", decided_by: "op-a" }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });
    const read = await adapter.read("rar-rr-1");
    if (read.status !== "ready") throw new Error("expected ready");
    expect(read.data.reviewToken).toBe(wireToken);
    await adapter.decide({ ...decisionInput("rar-rr-1"), reviewToken: read.data.reviewToken });
    expect(call.mock.calls.at(-2)?.[1]).toEqual({
      rar_name: "rar-rr-1",
      decision: "Approved",
      reason: "Recorded justification",
      review_token: wireToken,
    });
  });

  it("never dispatches a write when the read supplied no review_token (#2783 fail-closed)", async () => {
    for (const missing of [null, "", "   "]) {
      const call = vi.fn(async () => toolResult({ status: "Approved" })) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
      const adapter = createApprovalLiveAdapter({ call });

      const result = await adapter.decide({ ...decisionInput("rar-rr-1"), reviewToken: missing });
      expect(result.status).toBe("stale");
      expect(result.status === "stale" ? result.message : "").toMatch(/reviewed-content binding/i);
      // No write left the console, so there is nothing to reconcile or replay.
      expect(call).not.toHaveBeenCalled();
    }
  });

  it("classifies a stale-review denial as stale and never replays the write (fresh read required)", async () => {
    const call = vi.fn(async () => errorResult(
      -32000,
      "reviewed content is stale: the approval request changed since it was reviewed",
    )) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const result = await adapter.decide(decisionInput("rar-rr-1"));
    expect(result.status).toBe("stale");
    expect(result.status === "stale" ? result.message : "").toMatch(/re-read/i);
    // Exactly one write attempt: a definitive rejection is never replayed, and
    // the read that refreshes the token happens on the caller's re-read path.
    expect(call.mock.calls.filter((entry: unknown[]) => entry[0] === "kubernaut_approve")).toHaveLength(1);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("classifies a missing/malformed-token denial as stale (not an unresolved write)", async () => {
    const call = vi.fn(async () => errorResult(
      -32000,
      "invalid input: review_token is required and must be the token returned by kubernaut_get_approval_request for this approval request",
    )) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const result = await adapter.decide(decisionInput("rar-rr-1"));
    expect(result.status).toBe("stale");
    expect(result.status === "stale" ? result.message : "").toMatch(/re-read/i);
    expect(call.mock.calls.filter((entry: unknown[]) => entry[0] === "kubernaut_approve")).toHaveLength(1);
  });

  it("conflicts when the reread records a different terminal decision", async () => {
    const call = vi.fn()
      .mockResolvedValueOnce(toolResult({ status: "Rejected" }))
      .mockResolvedValueOnce(toolResult(pendingDetailDto({ decision: "Rejected", decided_by: "someone-else" }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const result = await adapter.decide(decisionInput("rar-rr-1"));
    expect(result.status).toBe("conflict");
  });

  it("returns unknown when the reread is still pending (no replay)", async () => {
    const call = vi.fn()
      .mockResolvedValueOnce(toolResult({ status: "Approved" }))
      .mockResolvedValueOnce(toolResult(pendingDetailDto())) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const result = await adapter.decide(decisionInput("rar-rr-1"));
    expect(result.status).toBe("unknown");
  });

  it("returns unknown-blocked when the post-write reread is a non-data state", async () => {
    const call = vi.fn()
      .mockResolvedValueOnce(toolResult({ status: "Approved" }))
      .mockResolvedValueOnce(errorResult(-1, "boom")) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const result = await adapter.decide(decisionInput("rar-rr-1"));
    expect(result.status).toBe("unknown-blocked");
  });

  const errorCases: Array<{ name: string; result: McpResult; expected: string; authLost?: boolean }> = [
    { name: "permission denied", result: errorResult(-32000, "permission denied: no approve grant"), expected: "forbidden" },
    { name: "HTTP 401", result: errorResult(401, "HTTP 401: Unauthorized"), expected: "authentication-required", authLost: true },
    { name: "-32002", result: errorResult(-32002, "access denied"), expected: "authentication-required", authLost: true },
    { name: "deadline passed", result: errorResult(-32000, "approval decision deadline has passed"), expected: "expired" },
    { name: "write outcome unknown marker", result: errorResult(-32000, "approval decision write outcome is unknown: timeout"), expected: "unknown" },
    { name: "client fence during decide (post-dispatch indistinguishable)", result: errorResult(-1, "MCP client invalidated"), expected: "unknown" },
    { name: "unclassified error", result: errorResult(-32000, "mystery failure"), expected: "unknown" },
  ];

  for (const { name, result, expected, authLost } of errorCases) {
    it(`classifies decide error ${name} as ${expected} without replaying`, async () => {
      const onAuthLost = vi.fn();
      // Unknown-class outcomes reread before reporting: the reread finds the
      // request still pending, so the outcome stays unresolved-but-known.
      const call = vi.fn()
        .mockResolvedValueOnce(result)
        .mockResolvedValueOnce(toolResult(pendingDetailDto())) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
      const adapter = createApprovalLiveAdapter({ call, onAuthLost });

      const decision = await adapter.decide(decisionInput("rar-rr-1"));
      expect(decision.status).toBe(expected);
      // Only verified-marker failures short-circuit; every other path either
      // rereads or refuses to replay. No second kubernaut_approve call.
      const approveCalls = call.mock.calls.filter((entry: unknown[]) => entry[0] === "kubernaut_approve");
      expect(approveCalls).toHaveLength(1);
      expect(onAuthLost).toHaveBeenCalledTimes(authLost ? 1 : 0);
    });
  }
});

describe("approval-live retryEvidence", () => {
  it("re-calls the detail read and projects the parent evidence", async () => {
    const call = vi.fn(async () => toolResult(pendingDetailDto())) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });

    const state = await adapter.retryEvidence("rar-rr-1");
    expect(call).toHaveBeenCalledWith("kubernaut_get_approval_request", { name: "rar-rr-1", include_parent_evidence: true });
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    expect(state.data.kind).toBe("parent-evidence");
  });
});

describe("approval-live helpers", () => {
  it("normalizes falsy and whitespace display names to null", () => {
    expect(normalizeDisplayName("")).toBeNull();
    expect(normalizeDisplayName("   ")).toBeNull();
    expect(normalizeDisplayName(undefined)).toBeNull();
    expect(normalizeDisplayName("Op B")).toBe("Op B");
  });

  it("fingerprints the reviewed content deterministically as display copy only", () => {
    const base: Pick<ApprovalReview, "id" | "parentRequestId" | "deadline" | "expired" | "workflowConfidence" | "rcaConfidence" | "workflow"> = {
      id: "rar-1",
      parentRequestId: "rr-1",
      deadline: "2027-01-01T00:00:00Z",
      expired: false,
      workflowConfidence: 0.9,
      rcaConfidence: null,
      workflow: { id: "wf-1", version: "1", displayName: null, rationale: null, parameters: null },
    };
    expect(fingerprintApprovalReview(base)).toBe(fingerprintApprovalReview(base));
    expect(fingerprintApprovalReview(base)).not.toBe(fingerprintApprovalReview({ ...base, expired: true }));
    // Display copy, not a wire credential: it never has the token's shape and
    // the live adapter never sends it as the reviewed-content binding.
    expect(fingerprintApprovalReview(base)).not.toMatch(/^v1:[0-9a-f]{64}$/);
  });
});

describe("approval-live transport exceptions and evidence projection", () => {
  it("maps a transport exception on list to unavailable", async () => {
    const call = vi.fn(async () => { throw new Error("network down"); }) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });
    const state = await adapter.list();
    expect(state.status).toBe("unavailable");
  });

  it("maps a transport exception on read to unavailable", async () => {
    const call = vi.fn(async () => { throw new Error("network down"); }) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });
    const state = await adapter.read("rar-a");
    expect(state.status).toBe("unavailable");
  });

  it("treats a thrown decide call as an unresolved write (may have committed; the failed reread blocks)", async () => {
    const call = vi.fn(async () => { throw new Error("aborted mid-flight"); }) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const adapter = createApprovalLiveAdapter({ call });
    const result = await adapter.decide(decisionInput("rar-rr-1"));
    expect(result.status).toBe("unknown-blocked");
    expect(result.status === "unknown-blocked" ? result.message : "").toContain("unresolved");
  });

  it("projects fenced and forbidden rereads through retryEvidence", async () => {
    const fenced = vi.fn(async () => errorResult(-1, "MCP client invalidated")) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const fencedState = await createApprovalLiveAdapter({ call: fenced }).retryEvidence("rar-a");
    expect(fencedState.status).toBe("fenced");

    const forbidden = vi.fn(async () => errorResult(-32000, "permission denied: no evidence grant")) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const forbiddenState = await createApprovalLiveAdapter({ call: forbidden }).retryEvidence("rar-a");
    expect(forbiddenState.status).toBe("forbidden");
  });

  it("maps a missing parent evidence state to missing", async () => {
    const call = vi.fn(async () => toolResult(pendingDetailDto({ parent_evidence: { state: "missing", complete: false } }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const state = await createApprovalLiveAdapter({ call }).read("rar-rr-1");
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    expect(state.data.relatedEvidence.status).toBe("missing");
  });

  it("maps an unavailable parent evidence state to unavailable without gating the read", async () => {
    const call = vi.fn(async () => toolResult(pendingDetailDto({ parent_evidence: { state: "unavailable", complete: false } }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const state = await createApprovalLiveAdapter({ call }).read("rar-rr-1");
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    expect(state.data.relatedEvidence.status).toBe("unavailable");
  });
});

describe("approval-live wire edge cases", () => {
  it("treats empty and absent wire decisions as pending, and unknown terminals as decided-elsewhere", async () => {
    for (const decision of ["", undefined, null]) {
      const call = vi.fn(async () => toolResult(pendingDetailDto({ decision }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
      const state = await createApprovalLiveAdapter({ call }).read("rar-rr-1");
      if (state.status !== "ready") throw new Error("expected ready");
      expect(state.data.decision.status).toBe("pending");
    }
    const call = vi.fn(async () => toolResult(pendingDetailDto({ decision: "Deprecated" }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const state = await createApprovalLiveAdapter({ call }).read("rar-rr-1");
    if (state.status !== "ready") throw new Error("expected ready");
    expect(state.data.decision.status).toBe("decided-elsewhere");
    expect(state.data.decision.actor).toBeNull();
  });

  it("renders a workflow snapshot without a display name and never substitutes the compact recommendation", async () => {
    const call = vi.fn(async () => toolResult(pendingDetailDto({
      workflow: { workflowId: "wf-plain", version: "2.0.0" },
      recommended_workflow: { name: "never-use-this", version: "9.9.9" },
    }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const state = await createApprovalLiveAdapter({ call }).read("rar-rr-1");
    if (state.status !== "ready") throw new Error("expected ready");
    expect(state.data.workflow).toMatchObject({ id: "wf-plain", version: "2.0.0", displayName: null });
  });

  it("rejects a workflow snapshot without an exact id/version pair", async () => {
    for (const workflow of [{ version: "1.0.0" }, { workflowId: "wf-x" }, null]) {
      const call = vi.fn(async () => toolResult(pendingDetailDto({ workflow }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
      const state = await createApprovalLiveAdapter({ call }).read("rar-rr-1");
      if (state.status !== "ready") throw new Error("expected ready");
      expect(state.data.workflow).toBeNull();
    }
  });

  it("falls back to the parent projection for the parent request id when the DTO omits it", async () => {
    const call = vi.fn(async () => toolResult(pendingDetailDto({ remediation_request: undefined }))) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const state = await createApprovalLiveAdapter({ call }).read("rar-rr-1");
    if (state.status !== "ready") throw new Error("expected ready");
    expect(state.data.parentRequestId).toBe("rr-1");
  });

  it("maps an unreadable tool payload to unavailable", async () => {
    const call = vi.fn(async () => ({ result: { content: [{ type: "text", text: "not-json" }] } })) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const list = await createApprovalLiveAdapter({ call }).list();
    expect(list.status).toBe("unavailable");
    const read = await createApprovalLiveAdapter({ call }).read("rar-a");
    expect(read.status).toBe("unavailable");
  });

  it("ignores non-object rows and rows without a name in the list mapping", async () => {
    const call = vi.fn(async () => toolResult({
      approval_requests: [null, 42, { decision: "Pending" }, { name: "rar-ok", decision: "Pending" }],
      count: 4,
    })) as unknown as ApprovalLiveCall & { mock: { calls: unknown[][] } };
    const state = await createApprovalLiveAdapter({ call }).list();
    if (state.status !== "ready") throw new Error("expected ready");
    expect(state.data).toHaveLength(1);
    expect(state.data[0].id).toBe("rar-ok");
  });
});
