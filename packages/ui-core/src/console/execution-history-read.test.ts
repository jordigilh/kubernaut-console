// Business-level tests for the #381 execution-history read adapter
// (audit-reconstructed sibling of the #319 live executions family,
// kubernaut #2833 / PR #2837 delivered at pin 008641737, now at pin 44c62c813).
//
// Control objectives (presentation adjuncts; the backend enforces the real
// boundary): fail-securely on every error and malformed body (OWASP ASVS
// V4.1/V14.4-adjacent), least-visibility mapping — a denied or missing read
// withholds all data and counts (FedRAMP AC-6), the envelope source const
// workflow-execution-history is asserted and a cross-const body fails closed
// (live and reconstructed dimensions never merge), NO freshness block is
// required (a reconstruction is not an observed-now read — the #313 shared
// validator's freshness requirement must not leak into this family),
// window honesty (AU-11): events_truncated / identity_loss / window bounds
// echo through verbatim and a truncated or identity-loss page is never
// presented as a confirmed-empty or complete population, exact-identity
// binding on the detail echo, DNS-1123 correlation filter gate and the
// #338-class dot-segment row gate (SI-10), and the whole-call deadline
// resolves honestly across token, transport and body parse (Symbol sentinel).

import { describe, expect, it, vi } from "vitest";
import { createExecutionHistoryRead, createExecutionHistoryReadService, EXECUTION_HISTORY_LIST_PATH } from "./execution-history-read";
import { AuthenticationUnavailableError } from "../providers/auth";

function jsonResponse(status: number, body: unknown) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

const observedAt = "2026-12-14T12:00:00Z";

const windowBlock = (overrides: Record<string, unknown> = {}) => ({
  tier1_window: "24h",
  tier2_window: "2160h",
  effective_window: "2160h",
  applied: true,
  events_truncated: false,
  identity_loss: false,
  since: "2026-11-15T12:00:00Z",
  until: observedAt,
  ...overrides,
});

const historyRow = (overrides: Record<string, unknown> = {}) => ({
  id: "we-abc-123",
  namespace: "kubernaut-system",
  cluster_id: "cluster-a",
  correlation_id: "rr-1",
  workflow: { workflow_id: "wf-hash-1", workflow_name: "crashloop-rollback-v1", action_type: "RollbackDeployment", version: "1.0.0" },
  target: { resource: "Deployment/apps/api-server", cluster_id: "cluster-a" },
  phase: "Completed",
  phase_history: [{ phase: "Pending", timestamp: observedAt }, { phase: "Completed", previous_phase: "Pending", timestamp: observedAt }],
  created_at: observedAt,
  started_at: observedAt,
  completed_at: observedAt,
  duration: "5m0s",
  // Absent-by-design dimensions are marked, never fabricated — a COMPLETE
  // row still carries the current_spec_hash marker.
  missing_fields: ["current_spec_hash: requires live assessment"],
  completeness: "complete",
  ...overrides,
});

const verificationBlock = (overrides: Record<string, unknown> = {}) => ({
  lifecycle: { phase: "Completed", assessment_reason: "Full", completed_at: observedAt },
  application: { overall_phase: "Completed", outcome: "Remediated" },
  assessment: {
    assessment_reason: "Full",
    components: {
      health: { assessed: true, score: 1 },
      alert: { assessed: true, score: 0.8 },
      metrics: { assessed: false },
      hash: { pre_remediation_spec_hash: "aaa", post_remediation_spec_hash: "bbb", hash_match: true },
    },
  },
  // effectiveness carries the #2842 ROW-QUALIFIED score when the DS
  // reconstruction row has one; a withheld score rides the missing_fields
  // marker instead (the old pin 008641737 never populated it).
  signal: { assessed: true, score: 0.8, name: "alert-1", alert_resolved: true, active_count: 0 },
  recovery: { assessed: true, score: 1 },
  ...overrides,
});

const listEnvelope = (overrides: Record<string, unknown> = {}) => ({
  state: "success",
  source: "workflow-execution-history",
  observed_at: observedAt,
  completeness: "complete",
  executions: [historyRow()],
  window: windowBlock(),
  paging: { limit: 50, has_more: false },
  ...overrides,
});

const detailEnvelope = (overrides: Record<string, unknown> = {}) => ({
  state: "success",
  source: "workflow-execution-history",
  observed_at: observedAt,
  completeness: "complete",
  execution_id: "we-abc-123",
  execution: historyRow({ verification: verificationBlock() }),
  ...overrides,
});

function makeRead(fetchImpl: unknown, options: Record<string, unknown> = {}) {
  return createExecutionHistoryRead({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 2000, ...options });
}

describe("UT-CONSOLE-381-101: list wire mapping", () => {
  it("maps a conformant first page to ready with provenance, window echo and the effective-limit echo", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    const result = await makeRead(fetchImpl).readHistory();
    expect(fetchImpl).toHaveBeenCalledWith(EXECUTION_HISTORY_LIST_PATH, expect.objectContaining({ method: "GET" }));
    expect(result.status).toBe("ready");
    expect(result.rows).toHaveLength(1);
    expect(result.rows?.[0]).toMatchObject({
      id: "we-abc-123",
      namespace: "kubernaut-system",
      clusterId: "cluster-a",
      correlationId: "rr-1",
      phase: "Completed",
      duration: "5m0s",
      completeness: "complete",
      missingFields: ["current_spec_hash: requires live assessment"],
      workflow: { workflowId: "wf-hash-1", workflowName: "crashloop-rollback-v1", actionType: "RollbackDeployment", version: "1.0.0" },
      target: { resource: "Deployment/apps/api-server", clusterId: "cluster-a" },
      phaseHistory: [{ phase: "Pending" }, { phase: "Completed", previousPhase: "Pending" }],
    });
    expect(result.provenance).toEqual({ source: "workflow-execution-history", observedAt });
    expect(result.window).toMatchObject({ tier1Window: "24h", tier2Window: "2160h", effectiveWindow: "2160h", applied: true, eventsTruncated: false, identityLoss: false });
    expect(result.limit).toBe(50);
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeUndefined();
  });

  it("accepts an envelope with NO freshness block (a reconstruction is not an observed-now read)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
  });

  it("a cross-const body (the live executions source) fails closed — the dimensions never merge", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ source: "workflow-execution" })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("unavailable");
    expect(result.rows).toBeUndefined();
  });

  it("carries the opaque DS cursor and conservative has_more without a total", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 50, has_more: true, next_cursor: "AbC_123-" } })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBe("AbC_123-");
    const continuation = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 50, has_more: false } })))).readHistory({ cursor: "AbC_123-" });
    expect(continuation.status).toBe("ready");
    expect(continuation.hasMore).toBe(false);
    expect(continuation.nextCursor).toBeUndefined();
  });

  it("a conservative has_more without a next_cursor keeps the served rows with the more-may-exist note", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 50, has_more: true } })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
    expect(result.rows).toHaveLength(1);
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBeUndefined();
  });

  it("a page answering a cursor with the same cursor fails closed (loop rejection)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 50, has_more: true, next_cursor: "tok-1" } })));
    const result = await makeRead(fetchImpl).readHistory({ cursor: "tok-1" });
    expect(result.status).toBe("unavailable");
    expect(result.rows).toBeUndefined();
  });

  it.each([
    ["401 missing authentication", 401],
    ["403 history-list capability SAR denial", 403],
  ])("list %s maps to forbidden with data withheld (AC-6; the live capability never opens this route)", async (_label, status) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, { state: "forbidden", message: `HTTP ${status}` }));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("forbidden");
    expect(result.rows).toBeUndefined();
    expect(result.message).toBe(`HTTP ${status}`);
  });

  it("an ok body whose parse rejects (non-timeout) is the honest invalid response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ status: 200, ok: true, json: () => Promise.reject(new Error("truncated")) });
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("The reconstructed execution-history read returned an invalid response.");
  });

  it("maps a 200 state-only projection (unavailable/forbidden/not_found) with data withheld (AC-6)", async () => {
    for (const [state, expected] of [["unavailable", "unavailable"], ["forbidden", "forbidden"], ["not_found", "missing"]] as const) {
      const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state, message: `server ${state}`, executions: undefined, window: undefined, paging: undefined })));
      const result = await makeRead(fetchImpl).readHistory();
      expect(result.status).toBe(expected);
      expect(result.rows).toBeUndefined();
      expect(result.message).toBe(`server ${state}`);
    }
  });

  it("an unhandled status keeps the honest HTTP-labelled unavailable with the server message when present", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(500, { state: "unavailable", message: "broken" }));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("broken");
    const bare = await makeRead(vi.fn().mockResolvedValue(jsonResponse(500, "no envelope"))).readHistory();
    expect(bare.status).toBe("unavailable");
    expect(bare.message).toBe("The reconstructed execution-history read returned HTTP 500.");
  });

  it.each([
    ["wrong source const", { source: "workflow-execution" }],
    ["missing observed_at", { observed_at: undefined }],
    ["malformed observed_at", { observed_at: "Dec 14 2026" }],
    ["impossible calendar date in observed_at", { observed_at: "2026-13-40T12:00:00Z" }],
    ["missing executions array", { executions: undefined }],
    ["missing window block", { window: undefined }],
    ["missing paging block", { paging: undefined }],
    ["partial state paired with complete completeness", { state: "partial", completeness: "complete" }],
    ["empty state paired with partial completeness", { state: "empty", executions: [], completeness: "partial" }],
    ["empty page claiming more pages exist", { state: "empty", executions: [], paging: { limit: 50, has_more: true } }],
    ["empty label contradicting a non-empty payload", { state: "empty" }],
    ["windowed empty page under an events_truncated cap (cannot confirm empty)", { state: "empty", executions: [], window: windowBlock({ events_truncated: true }) }],
    ["limit echo below the pinned range", { paging: { limit: 0, has_more: false } }],
    ["limit echo above the pinned range", { paging: { limit: 201, has_more: false } }],
    ["non-integer limit echo", { paging: { limit: 2.5, has_more: false } }],
    ["has_more not boolean", { paging: { limit: 50, has_more: "yes" } }],
    ["empty next_cursor", { paging: { limit: 50, has_more: true, next_cursor: "" } }],
    ["next_cursor violating the pinned DS token pattern", { paging: { limit: 50, has_more: true, next_cursor: "bogus:token" } }],
    ["window missing a required bound", { window: { ...windowBlock(), effective_window: undefined } }],
    ["window events_truncated not boolean", { window: windowBlock({ events_truncated: "yes" }) }],
    ["window identity_loss not boolean", { window: windowBlock({ identity_loss: 1 }) }],
    ["window applied not boolean", { window: windowBlock({ applied: "true" }) }],
    ["windowed page claiming no window was applied", { window: windowBlock({ applied: false }) }],
    ["malformed window since bound", { window: windowBlock({ since: "yesterday" }) }],
    ["row id that cannot address a detail route (dot segment)", { executions: [historyRow({ id: "." })] }],
    ["row id '..'", { executions: [historyRow({ id: ".." })] }],
    ["row id beyond the pinned 253-char bound", { executions: [historyRow({ id: `a${"a".repeat(253)}` })] }],
    ["row id violating the execution-name grammar", { executions: [historyRow({ id: "NOT A VALID ID" })] }],
    ["missing row completeness", { executions: [historyRow({ completeness: undefined })] }],
    ["non-enum row completeness", { executions: [historyRow({ completeness: "total" })] }],
    ["row error contradicting a complete row", { executions: [historyRow({ error: { code: "contradictory-events", detail: "chain" } })] }],
    ["partial row without markers or error", { executions: [historyRow({ completeness: "partial", missing_fields: undefined })] }],
    ["non-enum phase", { executions: [historyRow({ phase: "Exploded" })] }],
    ["non-enum phase_history step", { executions: [historyRow({ phase_history: [{ phase: "Exploded" }] })] }],
    ["phase_history step missing phase", { executions: [historyRow({ phase_history: [{ previous_phase: "Pending" }] })] }],
    ["malformed optional date", { executions: [historyRow({ started_at: "yesterday" })] }],
    ["namespace beyond the pinned 63-char bound", { executions: [historyRow({ namespace: "n".repeat(64) })] }],
    ["non-string namespace", { executions: [historyRow({ namespace: 7 })] }],
    ["correlation_id beyond the pinned bound", { executions: [historyRow({ correlation_id: "c".repeat(254) })] }],
    ["workflow ref with a non-string member", { executions: [historyRow({ workflow: { workflow_id: 7, workflow_name: "w", action_type: "a", version: "1" } })] }],
    ["target missing resource", { executions: [historyRow({ target: {} })] }],
    ["target with an empty resource", { executions: [historyRow({ target: { resource: "" } })] }],
    ["failure with a non-enum reason", { executions: [historyRow({ failure: { reason: "Exploded", was_execution_failure: true } })] }],
    ["failure with a non-boolean was_execution_failure", { executions: [historyRow({ failure: { reason: "TaskFailed", was_execution_failure: "yes" } })] }],
    ["row error with a non-enum code", { executions: [historyRow({ completeness: "partial", error: { code: "bogus", detail: "d" } })] }],
    ["row error missing detail", { executions: [historyRow({ completeness: "partial", error: { code: "contradictory-events" } })] }],
    ["a partial row on a complete page (envelope completeness must degrade)", { executions: [historyRow({ completeness: "partial", missing_fields: ["x: y"] })] }],
  ])("fails closed on %s", async (_label, overrides) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope(overrides)));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("unavailable");
    expect(result.rows).toBeUndefined();
  });

  it("accepts a skipped-row page: envelope completeness partial with all-complete served rows (unidentifiable rows are unobservable)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "success", completeness: "partial" })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("partial");
    expect(result.rows).toHaveLength(1);
  });

  it("maps a state partial page with a partial row to partial", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "partial", completeness: "partial", executions: [historyRow({ completeness: "partial", phase: undefined, phase_history: undefined, error: { code: "contradictory-events", detail: "chain" } })] })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("partial");
    expect(result.rows?.[0]?.error).toEqual({ code: "contradictory-events", detail: "chain" });
  });
});

describe("UT-CONSOLE-381-102: window honesty (AU-11) and empty semantics", () => {
  it("events_truncated echoes through and never renders the page as a complete population", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ window: windowBlock({ events_truncated: true }) })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
    expect(result.window?.eventsTruncated).toBe(true);
  });

  it("identity_loss echoes through verbatim", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ window: windowBlock({ identity_loss: true }) })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
    expect(result.window?.identityLoss).toBe(true);
  });

  it("maps a confirmed-empty correlation-mode page to the honest empty state (applied=false, no since/until)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      state: "empty",
      executions: [],
      window: windowBlock({ applied: false, since: undefined, until: undefined }),
    })));
    const result = await makeRead(fetchImpl).readHistory({ correlationId: "rr-none-99" });
    expect(result.status).toBe("empty");
    expect(result.rows).toEqual([]);
    expect(result.hasMore).toBe(false);
    expect(result.window?.applied).toBe(false);
  });

  it("a correlation-mode answer claiming an applied window fails closed (mode contradiction)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ window: windowBlock({ applied: true }) })));
    const result = await makeRead(fetchImpl).readHistory({ correlationId: "rr-1" });
    expect(result.status).toBe("unavailable");
  });

  it("a windowed (unfiltered) empty page with no identifiable or skipped rows and no cap maps to empty", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "empty", executions: [] })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("empty");
  });

  it("an empty state answering a cursor is page drift, never a re-confirmed empty — fail closed", async () => {
    // Default applied window: the request carries no correlation filter, so
    // the cursor is the SOLE reason this empty response is rejected (the
    // test fails iff the cursor guard is removed).
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "empty", executions: [] })));
    const result = await makeRead(fetchImpl).readHistory({ cursor: "tok-1" });
    expect(result.status).toBe("unavailable");
  });
});

describe("UT-CONSOLE-381-103: SI-10 query-parameter presence semantics", () => {
  it("sends the correlationId filter only when supplied and non-empty (exact filter, never broadened)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ window: windowBlock({ applied: false, since: undefined, until: undefined }) })));
    await makeRead(fetchImpl).readHistory({ correlationId: "rr-1" });
    expect(fetchImpl).toHaveBeenCalledWith(`${EXECUTION_HISTORY_LIST_PATH}?correlationId=rr-1`, expect.anything());
  });

  it("an absent filter stays absent — no empty key is ever sent", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    await makeRead(fetchImpl).readHistory();
    expect(fetchImpl).toHaveBeenCalledWith(EXECUTION_HISTORY_LIST_PATH, expect.anything());
  });

  it("a whitespace-only correlationId is dropped at the adapter, never forwarded supplied-but-empty", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    await makeRead(fetchImpl).readHistory({ correlationId: "   " });
    expect(fetchImpl).toHaveBeenCalledWith(EXECUTION_HISTORY_LIST_PATH, expect.anything());
  });

  it("an invalid correlationId fails closed at the adapter gate — rejected, never broadened to the windowed list", async () => {
    const fetchImpl = vi.fn();
    const result = await makeRead(fetchImpl).readHistory({ correlationId: "NOT A VALID ID" });
    expect(result.status).toBe("unavailable");
    expect(result.rows).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("forwards the window bounds, clusterId, limit and cursor as supplied (typed params, no silent rewriting)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    await makeRead(fetchImpl).readHistory({ tier1Window: "12h", tier2Window: "720h", clusterId: "cluster-a", limit: 100, cursor: "tok-1" });
    const url = fetchImpl.mock.calls[0][0] as string;
    expect(url).toContain("tier1Window=12h");
    expect(url).toContain("tier2Window=720h");
    expect(url).toContain("clusterId=cluster-a");
    expect(url).toContain("limit=100");
    expect(url).toContain("cursor=tok-1");
  });

  it("a malformed cursor fails closed at the adapter gate without issuing a read (malformed -> 400 SI-10)", async () => {
    const fetchImpl = vi.fn();
    const result = await makeRead(fetchImpl).readHistory({ cursor: "bogus:token" });
    expect(result.status).toBe("unavailable");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a cursor beyond the pinned 16384 bound fails closed at the adapter gate", async () => {
    const fetchImpl = vi.fn();
    const result = await makeRead(fetchImpl).readHistory({ cursor: "a".repeat(16385) });
    expect(result.status).toBe("unavailable");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("UT-CONSOLE-381-104: detail wire mapping and exact-identity binding", () => {
  it("maps a conformant detail to ready with the exact requested reconstruction and verification dimensions", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope()));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(fetchImpl).toHaveBeenCalledWith(`${EXECUTION_HISTORY_LIST_PATH}/we-abc-123`, expect.objectContaining({ method: "GET" }));
    expect(result.status).toBe("ready");
    expect(result.record).toMatchObject({
      id: "we-abc-123",
      duration: "5m0s",
      verification: {
        lifecycle: { phase: "Completed", assessmentReason: "Full" },
        application: { overallPhase: "Completed", outcome: "Remediated" },
        assessment: {
          assessmentReason: "Full",
          components: {
            health: { assessed: true, score: 1 },
            alert: { assessed: true, score: 0.8 },
            metrics: { assessed: false },
            hash: { preRemediationSpecHash: "aaa", postRemediationSpecHash: "bbb", hashMatch: true },
          },
        },
        signal: { assessed: true, score: 0.8, name: "alert-1", alertResolved: true, activeCount: 0 },
        recovery: { assessed: true, score: 1 },
      },
    });
    expect((result.record?.verification && "effectiveness" in result.record.verification) ? result.record.verification.effectiveness : undefined).toBeUndefined();
    expect(result.provenance).toEqual({ source: "workflow-execution-history", observedAt });
  });

  it("carries the envelope-level missing_fields verbatim (explicit absence markers render, never hidden)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ missing_fields: ["effectiveness: DS reconstruction row carries no row-qualified effectiveness score"] })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("ready");
    expect(result.missingFields).toEqual(["effectiveness: DS reconstruction row carries no row-qualified effectiveness score"]);
  });

  it("a padded or malformed reference is malformed AS DECODED — missing without issuing a read (#338-class gate)", async () => {
    const fetchImpl = vi.fn();
    for (const reference of [" we-abc-123", "NOT A VALID ID", ".", ".."]) {
      const result = await makeRead(fetchImpl).readHistoryExecution(reference);
      expect(result.status).toBe("missing");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a valid body echoing another id is the honest missing — never a substitution", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ execution_id: "we-other-1", execution: historyRow({ id: "we-other-1", verification: verificationBlock() }) })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("missing");
    expect(result.record).toBeUndefined();
  });

  it("a shape-valid row whose id contradicts the envelope echo fails closed (identity binding is on both)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ execution: historyRow({ id: "we-other-1", verification: verificationBlock() }) })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("unavailable");
  });

  it("forwards the qualified row address scope params as supplied — supplied-but-empty included (server rejects 400, SI-10)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(400, { state: "not_found", message: "bad scope" }));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123", { correlationId: "", clusterId: "cluster-a", namespace: "kubernaut-system" });
    const url = fetchImpl.mock.calls[0][0] as string;
    expect(url).toContain("clusterId=cluster-a");
    expect(url).toContain("namespace=kubernaut-system");
    expect(url).toContain("correlationId=");
    // 400 is refused INPUT (RA2): unavailable, never presented as confirmed
    // absence.
    expect(result.status).toBe("unavailable");
  });

  it.each([
    ["400 malformed reference or row address maps to unavailable (rejected input, never confirmed absence)", 400],
    ["404 confirmed absence maps to missing (no fallback)", 404],
    ["401 maps to forbidden with data withheld", 401],
    ["403 history-get capability denial maps to forbidden with data withheld", 403],
    ["503 incomplete scan / source failure maps to unavailable (absence not provable)", 503],
  ])("%s", async (_label, status) => {
    const body = { state: status === 403 || status === 503 ? "forbidden" : "not_found", message: `HTTP ${status}` };
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, body));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe(status === 401 || status === 403 ? "forbidden" : status === 400 || status === 503 ? "unavailable" : "missing");
    expect(result.message).toBe(`HTTP ${status}`);
    expect(result.record).toBeUndefined();
  });

  it.each([
    ["missing execution block", { execution: undefined }],
    ["non-record execution block", { execution: 42 }],
    ["non-string echoed id", { execution_id: 7 }],
    ["state partial paired with complete completeness (#2757 invariant)", { state: "partial", completeness: "complete" }],
    ["completeness partial paired with state success (#2757 invariant)", { completeness: "partial" }],
    ["non-enum lifecycle phase", { execution: historyRow({ verification: verificationBlock({ lifecycle: { phase: "Exploded" } }) }) }],
    ["assessment missing the required components block", { execution: historyRow({ verification: verificationBlock({ assessment: { assessment_reason: "Full" } }) }) }],
    ["a component pair carrying a score without assessed", { execution: historyRow({ verification: verificationBlock({ assessment: { assessment_reason: "Full", components: { health: { score: 1 } } } }) }) }],
    ["a component score outside the published 0-1 range", { execution: historyRow({ verification: verificationBlock({ assessment: { assessment_reason: "Full", components: { health: { assessed: true, score: 1.5 } } } }) }) }],
    ["a signal score without an assessed pair", { execution: historyRow({ verification: verificationBlock({ signal: { score: 0.8 } }) }) }],
    ["non-enum application outcome", { execution: historyRow({ verification: verificationBlock({ application: { outcome: "Bogus" } }) }) }],
    ["non-integer signal active_count", { execution: historyRow({ verification: verificationBlock({ signal: { assessed: true, score: 1, active_count: 1.5 } }) }) }],
  ])("fails closed on %s", async (_label, overrides) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope(overrides)));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("unavailable");
    expect(result.record).toBeUndefined();
  });

  it("a detail row carrying a contradictory-chain error degrades to state partial (derived dimensions withheld, never best-effort)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({
      state: "partial",
      completeness: "partial",
      execution: historyRow({ completeness: "partial", phase: undefined, phase_history: undefined, duration: undefined, error: { code: "contradictory-events", detail: "chain" }, verification: verificationBlock() }),
    })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("partial");
    expect(result.record?.error).toEqual({ code: "contradictory-events", detail: "chain" });
  });

  it("a detail row with only recorded verification components maps them and omits absent ones entirely (never fabricated assessed:false)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({
      execution: historyRow({ verification: verificationBlock({ assessment: { assessment_reason: "Partial", components: { metrics: { assessed: true, score: 0.5 } } }, signal: { name: "alert-1", alert_resolved: false } }) }),
    })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("ready");
    expect(Object.keys(result.record?.verification?.assessment?.components ?? {})).toEqual(["metrics"]);
    // A signal dimension without an alert pair carries no assessed field.
    expect(result.record?.verification?.signal).toEqual({ name: "alert-1", alertResolved: false });
  });

  it("maps an ATTACHED row-qualified effectiveness score verbatim (#2842 wire; withheld scores still ride the marker)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({
      execution: historyRow({ verification: verificationBlock({ effectiveness: { score: 0.9, assessment_status: "scored", computed_at: observedAt } }) }),
      // A DS row WITH a score carries no effectiveness absence marker.
      missing_fields: [],
    })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("ready");
    expect(result.record?.verification?.effectiveness).toEqual({ score: 0.9, assessmentStatus: "scored", computedAt: observedAt });
    // An explicit null score is recorded "no component scores", never
    // fabricated into a number.
    const nullScore = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({
      execution: historyRow({ verification: verificationBlock({ effectiveness: { score: null } }) }),
      missing_fields: [],
    })))).readHistoryExecution("we-abc-123");
    expect(nullScore.status).toBe("ready");
    expect(nullScore.record?.verification?.effectiveness).toEqual({ score: null });
    // A withheld score keeps the per-case marker on the envelope.
    const withheld = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({
      missing_fields: ["effectiveness: DS reconstruction row carries no row-qualified effectiveness score"],
    })))).readHistoryExecution("we-abc-123");
    expect(withheld.status).toBe("ready");
    expect(withheld.record?.verification?.effectiveness).toBeUndefined();
    expect(withheld.missingFields).toEqual(["effectiveness: DS reconstruction row carries no row-qualified effectiveness score"]);
  });

  it("fails closed on malformed effectiveness payloads (never clamped, never fabricated)", async () => {
    for (const effectiveness of [
      42,
      { score: "0.9" },
      { score: 1.5 },
      { score: -0.1 },
      { score: 0.9, assessment_status: 7 },
      { score: 0.9, computed_at: "yesterday" },
      {},
    ]) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({
        execution: historyRow({ verification: verificationBlock({ effectiveness }) }),
      })))).readHistoryExecution("we-abc-123");
      expect(result.status).toBe("unavailable");
      expect(result.record).toBeUndefined();
    }
  });
});

describe("UT-CONSOLE-381-105: deadline honesty (whole-call budget, Symbol sentinel)", () => {
  it("a stalled token resolves as the honest timeout within the budget, without fetching", async () => {
    const fetchImpl = vi.fn();
    const result = await createExecutionHistoryRead({
      fetchImpl: fetchImpl as typeof fetch,
      timeoutMs: 40,
      getToken: () => new Promise<string>(() => {}),
    }).readHistory();
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("The reconstructed execution-history read timed out.");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a stalled transport (signal-ignoring dependency) resolves as the honest timeout", async () => {
    const fetchImpl = vi.fn(() => new Promise(() => {}));
    const result = await makeRead(fetchImpl, { timeoutMs: 40 }).readHistory();
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("The reconstructed execution-history read timed out.");
  });

  it("a stalled success-body parse resolves as the honest timeout (headers arrived, body stalls)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ status: 200, ok: true, json: () => new Promise(() => {}) });
    const result = await makeRead(fetchImpl, { timeoutMs: 40 }).readHistory();
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("The reconstructed execution-history read timed out.");
  });

  it("one budget spans token acquisition and the read — settles only at the original deadline", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(() => new Promise(() => {}));
      const pending = createExecutionHistoryRead({
        fetchImpl: fetchImpl as typeof fetch,
        timeoutMs: 100,
        getToken: () => new Promise<string>((resolve) => setTimeout(() => resolve("late-token"), 80)),
      }).readHistory();
      let settledAt: number | undefined;
      pending.then(() => { settledAt = Date.now(); }).catch(() => { settledAt = Date.now(); });
      await vi.advanceTimersByTimeAsync(80);
      expect(fetchImpl).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(19);
      expect(settledAt).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("The reconstructed execution-history read timed out.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("the distinct auth-failure messages surface on the detail read too (shared send path pinned per route)", async () => {
    const fetchImpl = vi.fn();
    const detail = await createExecutionHistoryRead({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 2000, getToken: () => Promise.reject(new AuthenticationUnavailableError("idp down")) }).readHistoryExecution("we-abc-123");
    expect(detail.status).toBe("unavailable");
    expect(detail.message).toBe("Authentication is temporarily unavailable.");
    const forbidden = await createExecutionHistoryRead({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 2000, getToken: () => Promise.reject(new Error("no session")) }).readHistoryExecution("we-abc-123");
    expect(forbidden.status).toBe("forbidden");
    expect(forbidden.message).toBe("Authentication is required for the reconstructed execution-history read.");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("the Symbol sentinel cannot collide with a body value — a literal 'timeout' body is an invalid response, not a timeout", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, "timeout"));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("The reconstructed execution-history read returned an invalid response.");
  });
});

describe("UT-CONSOLE-381-106: service wiring", () => {
  it("the service exposes the adapter's reads referentially stable", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    const service = createExecutionHistoryReadService({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 2000 });
    expect(service.readHistory).toBeTypeOf("function");
    expect(service.readHistoryExecution).toBeTypeOf("function");
    const result = await service.readHistory();
    expect(result.status).toBe("ready");
  });
});

describe("UT-CONSOLE-381-107: optional-dimension wire arms (coverage of the verbatim-carry branches)", () => {
  it("accepts a minimal complete row (only id + completeness guaranteed) and maps absent dimensions to absent", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      executions: [{ id: "we-min-1", completeness: "complete" }],
    })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
    expect(result.rows?.[0]).toEqual({ id: "we-min-1", completeness: "complete" });
  });

  it("accepts a windowed window that omits the optional since/until bounds", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      window: windowBlock({ since: undefined, until: undefined }),
    })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
    expect(result.window?.since).toBeUndefined();
    expect(result.window?.until).toBeUndefined();
  });

  it("accepts a windowed window echoing only the lower bound", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      window: windowBlock({ until: undefined }),
    })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
    expect(result.window?.since).toBeDefined();
    expect(result.window?.until).toBeUndefined();
  });

  it("accepts a windowed window echoing only the upper bound", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      window: windowBlock({ since: undefined }),
    })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
    expect(result.window?.until).toBeDefined();
    expect(result.window?.since).toBeUndefined();
  });

  it("maps a stale history page to the honest stale state", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "stale" })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("stale");
    expect(result.rows).toHaveLength(1);
  });

  it("carries optional failure members verbatim when recorded, and absent ones stay absent", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({
      execution: historyRow({ failure: { reason: "TaskFailed", failed_task: "rollback", failed_step: "step-2" } }),
    })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("ready");
    expect(result.record?.failure).toEqual({ reason: "TaskFailed", failedTask: "rollback", failedStep: "step-2" });
  });

  it("accepts a verification block whose every dimension is absent (dimensions carried on missing_fields instead)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({
      execution: historyRow({ verification: {} }),
      missing_fields: [],
    })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("ready");
    expect(result.record?.verification).toEqual({});
    expect(result.missingFields).toEqual([]);
  });

  it("accepts boundary values: a 253-char correlationId, limit 1 and 200, short DS cursors", async () => {
    const long = "a".repeat(200);
    const correlationId = `rr-${long}`;
    expect(correlationId.length).toBeLessThanOrEqual(253);
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ executions: [historyRow({ correlation_id: correlationId })], window: windowBlock({ applied: false, since: undefined, until: undefined }), paging: { limit: 1, has_more: true, next_cursor: "t".repeat(16) } })));
    const result = await makeRead(fetchImpl).readHistory({ correlationId, limit: 200, cursor: "s".repeat(16) });
    expect(result.status).toBe("ready");
    expect(result.limit).toBe(1);
  });

  it("maps a stale detail read to the honest stale state and carries its message", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ state: "stale", message: "degraded" })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("stale");
    expect(result.message).toBe("degraded");
  });
});

describe("UT-CONSOLE-381-108: present-but-empty optional members carry verbatim and are dropped, never fabricated", () => {
  it("preserves present empty-string members verbatim (an empty cluster id is the recorded local hub)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      observed_at: "2028-02-29T00:00:00Z",
      executions: [historyRow({
        namespace: "",
        cluster_id: "",
        correlation_id: "",
        workflow: { workflow_id: "", workflow_name: "", action_type: "", version: "" },
        target: { resource: "Deployment/apps/api-server", cluster_id: "" },
        failure: { reason: "TaskFailed", failed_task: "", failed_step: "", was_execution_failure: true },
      })],
    })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
    expect(result.rows?.[0]).toMatchObject({ id: "we-abc-123", completeness: "complete" });
    expect(result.rows?.[0]?.namespace).toBe("");
    expect(result.rows?.[0]?.correlationId).toBe("");
    expect(result.rows?.[0]?.workflow).toEqual({});
    // An explicitly recorded empty cluster id means the local hub cluster
    // and is preserved verbatim at BOTH the row level and the target (the
    // live family's contract meaning); workflow members that are
    // present-but-empty read as not recorded.
    expect(result.rows?.[0]?.clusterId).toBe("");
    expect(result.rows?.[0]?.target).toEqual({ resource: "Deployment/apps/api-server", clusterId: "" });
    expect(result.rows?.[0]?.failure).toEqual({ reason: "TaskFailed", wasExecutionFailure: true });
    expect(result.provenance?.observedAt).toBe("2028-02-29T00:00:00Z");
  });

  it("drops present empty-string members across the detail verification dimensions", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({
      execution: historyRow({
        namespace: "",
        cluster_id: "",
        duration: undefined,
        verification: {
          lifecycle: { phase: "Completed", completed_at: undefined, validity_deadline: undefined },
          application: { overall_phase: "" },
          assessment: { components: { hash: { pre_remediation_spec_hash: "", post_remediation_spec_hash: "", hash_match: undefined } } },
          signal: { name: "", alert_resolved: undefined, active_count: undefined },
          recovery: { assessed: true },
        },
      }),
    })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("ready");
    expect(result.record?.verification?.lifecycle).toEqual({ phase: "Completed" });
    expect(result.record?.verification?.application).toEqual({});
    expect(result.record?.verification?.assessment?.components.hash).toEqual({});
    expect(result.record?.verification?.signal).toEqual({});
    expect(result.record?.verification?.recovery).toEqual({ assessed: true });
  });

  it("carries a phase history whose steps omit previous_phase and timestamp", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({
      execution: historyRow({ phase_history: [{ phase: "Running" }] }),
    })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("ready");
    expect(result.record?.phaseHistory).toEqual([{ phase: "Running" }]);
  });
});

describe("UT-CONSOLE-381-109: window-mode bound validation probes", () => {
  it("correlation mode rejects a present until bound (and both bounds)", async () => {
    const untilOnly = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ window: windowBlock({ applied: false, since: undefined }) })))).readHistory({ correlationId: "rr-1" });
    expect(untilOnly.status).toBe("unavailable");
    const both = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ window: windowBlock({ applied: false }) })))).readHistory({ correlationId: "rr-1" });
    expect(both.status).toBe("unavailable");
  });

  it("windowed bounds in reverse order are rejected; equal bounds are accepted", async () => {
    const reversed = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ window: windowBlock({ since: observedAt, until: "2026-11-15T12:00:00Z" }) })))).readHistory();
    expect(reversed.status).toBe("unavailable");
    const equal = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ window: windowBlock({ since: observedAt, until: observedAt }) })))).readHistory();
    expect(equal.status).toBe("ready");
  });
});

describe("UT-CONSOLE-381-110: failure, error-row and continuation probes", () => {
  it("accepts a failure block carrying only the recorded flag (no inferred classification)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({
      execution: historyRow({ failure: { was_execution_failure: false } }),
    })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("ready");
    expect(result.record?.failure).toEqual({ wasExecutionFailure: false });
  });

  it("rejects an error row carrying a phase trajectory without a phase", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      executions: [historyRow({ completeness: "partial", phase: undefined, phase_history: [{ phase: "Running" }], error: { code: "contradictory-events", detail: "chain" } })],
    })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("unavailable");
  });

  it("rejects an off-scope clusterId row on a continuation page and off-scope rows under both filters", async () => {
    const offCluster = historyRow({ id: "we-other-1", cluster_id: "cluster-b" });
    const continuation = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ executions: [offCluster] })))).readHistory({ clusterId: "cluster-a", cursor: "tok-1" });
    expect(continuation.status).toBe("unavailable");
    const both = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ executions: [historyRow({ correlation_id: "rr-2" })] })))).readHistory({ correlationId: "rr-1", clusterId: "cluster-a" });
    expect(both.status).toBe("unavailable");
  });

  it("binds the first page to the supplied correlationId filter too", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ executions: [historyRow({ correlation_id: "rr-2" })] })));
    const result = await makeRead(fetchImpl).readHistory({ correlationId: "rr-1" });
    expect(result.status).toBe("unavailable");
    expect(result.rows).toBeUndefined();
  });

  it("rejects an over-long or empty next_cursor; offers a 16384-char token", async () => {
    const long = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 50, has_more: true, next_cursor: "a".repeat(16385) } })))).readHistory();
    expect(long.status).toBe("unavailable");
    const empty = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 50, has_more: true, next_cursor: "" } })))).readHistory();
    expect(empty.status).toBe("unavailable");
    const exact = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 50, has_more: true, next_cursor: "a".repeat(16384) } })))).readHistory();
    expect(exact.status).toBe("ready");
    expect(exact.nextCursor).toBe("a".repeat(16384));
  });
});

describe("UT-CONSOLE-381-111: empty-state and detail-envelope contradiction probes", () => {
  it("rejects confirmed-empty under identity_loss in BOTH modes and truncation in correlation mode", async () => {
    const windowedLoss = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "empty", executions: [], window: windowBlock({ identity_loss: true }) })))).readHistory();
    expect(windowedLoss.status).toBe("unavailable");
    const correlationLoss = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "empty", executions: [], window: windowBlock({ applied: false, since: undefined, until: undefined, identity_loss: true }) })))).readHistory({ correlationId: "rr-1" });
    expect(correlationLoss.status).toBe("unavailable");
    const correlationTruncated = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "empty", executions: [], window: windowBlock({ applied: false, since: undefined, until: undefined, events_truncated: true }) })))).readHistory({ correlationId: "rr-1" });
    expect(correlationTruncated.status).toBe("unavailable");
  });

  it("rejects a confirmed-empty answer carrying a continuation token with has_more false", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "empty", executions: [], paging: { limit: 50, has_more: false, next_cursor: "tok-9" } })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("unavailable");
  });

  it("rejects a complete detail envelope carrying a partial row WITHOUT an error (markers only)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({
      execution: historyRow({ completeness: "partial", missing_fields: ["workflow.action_type: no audit event carries it"] }),
    })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("unavailable");
  });

  it("accepts a partial envelope carrying a complete row (the envelope may have missing dimensions of its own)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ state: "partial", completeness: "partial", missing_fields: ["effectiveness: DS reconstruction row carries no row-qualified effectiveness score"] })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("partial");
    expect(result.record?.completeness).toBe("complete");
  });
});

describe("UT-CONSOLE-381-112: full qualified-address binding probes", () => {
  it("a correlationId mismatch is the honest missing — never a substitution", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ execution: historyRow({ correlation_id: "rr-2" }) })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123", { correlationId: "rr-1" });
    expect(result.status).toBe("missing");
    expect(result.record).toBeUndefined();
  });

  it("a clusterId mismatch and a namespace scope on a marker row are the honest missing", async () => {
    const cluster = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ execution: historyRow({ cluster_id: "cluster-b" }) })))).readHistoryExecution("we-abc-123", { clusterId: "cluster-a" });
    expect(cluster.status).toBe("missing");
    const marker = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ execution: historyRow({ namespace: undefined }) })))).readHistoryExecution("we-abc-123", { namespace: "kubernaut-system" });
    expect(marker.status).toBe("missing");
  });

  it("a fully matching qualified address resolves ready", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope()));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123", { correlationId: "rr-1", clusterId: "cluster-a", namespace: "kubernaut-system" });
    expect(result.status).toBe("ready");
    expect(result.record?.id).toBe("we-abc-123");
  });
});

describe("UT-CONSOLE-381-113: deadline classification and abort probes", () => {
  it("a token rejection landing after the budget is the honest timeout, not forbidden", async () => {
    vi.useFakeTimers();
    try {
      const pending = createExecutionHistoryRead({
        fetchImpl: vi.fn() as unknown as typeof fetch,
        timeoutMs: 100,
        getToken: () => new Promise<string>((_, reject) => setTimeout(() => reject(new Error("late session loss")), 120)),
      }).readHistory();
      await vi.advanceTimersByTimeAsync(120);
      const result = await pending;
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("The reconstructed execution-history read timed out.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a transport rejection landing after the budget is the honest timeout, not HTTP 0", async () => {
    vi.useFakeTimers();
    try {
      const pending = createExecutionHistoryRead({
        fetchImpl: (() => new Promise((_resolve, reject) => setTimeout(() => reject(new Error("late transport loss")), 120))) as unknown as typeof fetch,
        timeoutMs: 100,
      }).readHistory();
      await vi.advanceTimersByTimeAsync(120);
      const result = await pending;
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("The reconstructed execution-history read timed out.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("in-budget rejections keep their existing classifications (503 unavailable / 401 forbidden / HTTP 0)", async () => {
    const unavailable = await createExecutionHistoryRead({ fetchImpl: vi.fn() as unknown as typeof fetch, timeoutMs: 2000, getToken: () => Promise.reject(new AuthenticationUnavailableError("idp down")) }).readHistory();
    expect(unavailable.status).toBe("unavailable");
    expect(unavailable.message).toBe("Authentication is temporarily unavailable.");
    const forbidden = await createExecutionHistoryRead({ fetchImpl: vi.fn() as unknown as typeof fetch, timeoutMs: 2000, getToken: () => Promise.reject(new Error("no session")) }).readHistory();
    expect(forbidden.status).toBe("forbidden");
    expect(forbidden.message).toBe("Authentication is required for the reconstructed execution-history read.");
    const transport = await createExecutionHistoryRead({ fetchImpl: (() => Promise.reject(new Error("network down"))) as unknown as typeof fetch, timeoutMs: 2000 }).readHistory();
    expect(transport.status).toBe("unavailable");
    expect(transport.message).toBe("The reconstructed execution-history read returned HTTP 0.");
  });

  it("every timeout outcome has aborted the transport (signal.aborted true); an in-budget read has not", async () => {
    let captured: AbortSignal | null | undefined;
    const fetchImpl = ((_url: string, init?: RequestInit) => {
      captured = init?.signal ?? null;
      return new Promise<Response>((resolve) => setTimeout(() => resolve(jsonResponse(200, listEnvelope()) as unknown as Response), 80));
    }) as unknown as typeof fetch;
    const result = await createExecutionHistoryRead({ fetchImpl, timeoutMs: 40 }).readHistory();
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("The reconstructed execution-history read timed out.");
    expect(captured?.aborted).toBe(true);
    let capturedFast: AbortSignal | null | undefined;
    const fetchFast = ((_url: string, init?: RequestInit) => {
      capturedFast = init?.signal ?? null;
      return Promise.resolve(jsonResponse(200, listEnvelope()) as unknown as Response);
    }) as unknown as typeof fetch;
    const fast = await createExecutionHistoryRead({ fetchImpl: fetchFast, timeoutMs: 2000 }).readHistory();
    expect(fast.status).toBe("ready");
    expect(capturedFast?.aborted).toBe(false);
  });
});

describe("UT-CONSOLE-381-114: round-2 probe gaps (window modes, error rows, envelope pairing)", () => {
  it("correlation mode rejects a present since bound alone (the left disjunct of the bound gate)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ window: windowBlock({ applied: false, until: undefined }) })));
    const result = await makeRead(fetchImpl).readHistory({ correlationId: "rr-1" });
    expect(result.status).toBe("unavailable");
  });

  it("rejects a PARTIAL error row carrying a phase without a trajectory (the phase guard isolated from the completeness guard)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      executions: [historyRow({ completeness: "partial", phase: "Failed", phase_history: undefined, error: { code: "contradictory-events", detail: "chain" } })],
    })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("unavailable");
  });

  it("rejects a complete detail envelope carrying a partial row WITH a contradictory-events error", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({
      execution: historyRow({ completeness: "partial", phase: undefined, phase_history: undefined, error: { code: "contradictory-events", detail: "chain" } }),
    })));
    const result = await makeRead(fetchImpl).readHistoryExecution("we-abc-123");
    expect(result.status).toBe("unavailable");
  });

  it("rejects a supplied EMPTY list clusterId filter at the gate (pinned minLength 1) without issuing a request", async () => {
    // The pinned LIST clusterId has minLength 1: a supplied-empty filter
    // is malformed input, never sent on the wire. (The DETAIL route's
    // scope fields are forwarded exactly as supplied per the #313 seam
    // rule — pinned separately; and the row-level `cluster_id: ""`
    // response value meaning the local hub stays preserved: UT-381-116,
    // UT-381-117, UT-381-108.)
    const fetchImpl = vi.fn();
    const result = await makeRead(fetchImpl).readHistory({ clusterId: "" });
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("The cluster filter is malformed.");
    expect(fetchImpl).not.toHaveBeenCalled();
    // An omitted filter stays valid and still issues the unfiltered read.
    const omitted = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()))).readHistory({});
    expect(omitted.status).toBe("ready");
  });
});

describe("UT-CONSOLE-381-115: request-side bound gates and empty-message passthrough", () => {
  it("rejects a requested limit outside the ratified 1..200 range at the gate (mirroring the echo check)", async () => {
    const fetchImpl = vi.fn();
    for (const limit of [0, 201, 2.5]) {
      const result = await makeRead(fetchImpl).readHistory({ limit });
      expect(result.status).toBe("unavailable");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a clusterId filter beyond the pinned 253-char bound at the gate", async () => {
    const fetchImpl = vi.fn();
    const result = await makeRead(fetchImpl).readHistory({ clusterId: "c".repeat(254) });
    expect(result.status).toBe("unavailable");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("carries the server's confirmed-empty message with the honest empty state", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "empty", executions: [], message: "No audit events in the window." })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("empty");
    expect(result.message).toBe("No audit events in the window.");
  });
});

describe("UT-CONSOLE-381-116: CodeRabbit round-2 probes (adapter)", () => {
  it("preserves an explicitly recorded empty cluster id (the local hub cluster), keeps an omitted one absent", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      executions: [
        historyRow({ target: { resource: "Deployment/apps/api-server", cluster_id: "" } }),
        historyRow({ id: "we-absent-1", target: { resource: "Deployment/apps/other" } }),
      ],
    })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
    expect(result.rows?.[0]?.target).toEqual({ resource: "Deployment/apps/api-server", clusterId: "" });
    expect(result.rows?.[1]?.target).toEqual({ resource: "Deployment/apps/other" });
  });

  it("rejects hour 24 (and other impossible time-of-day components) before Date.parse", async () => {
    for (const observed of ["2026-12-14T24:00:00Z", "2026-12-14T12:60:00Z", "2026-12-14T12:00:60Z"]) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ observed_at: observed })))).readHistory();
      expect(result.status).toBe("unavailable");
    }
    // A valid leap-second-free timestamp still passes.
    const valid = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ observed_at: "2026-12-14T23:59:59Z" })))).readHistory();
    expect(valid.status).toBe("ready");
  });

  it("rejects reversed window bounds at SUB-MILLISECOND precision and preserves the original bound strings", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      window: windowBlock({ since: "2026-12-14T12:00:00.000002Z", until: "2026-12-14T12:00:00.000001Z" }),
    })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("unavailable");
    // Equal instants expressed with different offsets stay accepted, and
    // the bound strings ride through verbatim.
    const equal = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      window: windowBlock({ since: "2026-12-14T12:00:00.000001Z", until: "2026-12-14T13:00:00.000001+01:00" }),
    })))).readHistory();
    expect(equal.status).toBe("ready");
    expect(equal.window?.since).toBe("2026-12-14T12:00:00.000001Z");
    expect(equal.window?.until).toBe("2026-12-14T13:00:00.000001+01:00");
  });

  it("rejects a detail envelope claiming state empty (list-only semantic), with or without a record", async () => {
    const withRecord = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ state: "empty" })))).readHistoryExecution("we-abc-123");
    expect(withRecord.status).toBe("unavailable");
    const withoutRecord = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ state: "empty", execution: undefined })))).readHistoryExecution("we-abc-123");
    expect(withoutRecord.status).toBe("unavailable");
  });

  it("maps a detail 400 to unavailable (rejected input, never confirmed absence); 404 stays missing", async () => {
    const rejected = await makeRead(vi.fn().mockResolvedValue(jsonResponse(400, { title: "Bad Request", status: 400 }))).readHistoryExecution("we-abc-123", { namespace: "ns.example" });
    expect(rejected.status).toBe("unavailable");
    const absent = await makeRead(vi.fn().mockResolvedValue(jsonResponse(404, { state: "not_found", message: "confirmed absence" }))).readHistoryExecution("we-abc-123");
    expect(absent.status).toBe("missing");
  });
});

describe("UT-CONSOLE-381-117: round-4 fresh-eyes follow-ups (absence proof, cluster identity)", () => {
  it("maps a detail 404 to missing ONLY when the body is a well-formed not_found envelope; an unrecognized 404 is unavailable (absence not confirmed)", async () => {
    const confirmed = await makeRead(vi.fn().mockResolvedValue(jsonResponse(404, { state: "not_found", message: "confirmed absence" }))).readHistoryExecution("we-abc-123");
    expect(confirmed.status).toBe("missing");
    expect(confirmed.message).toBe("confirmed absence");
    const proxyHtml = await makeRead(vi.fn().mockResolvedValue(jsonResponse(404, "<html>404 from an older proxy</html>"))).readHistoryExecution("we-abc-123");
    expect(proxyHtml.status).toBe("unavailable");
    expect(proxyHtml.message).toMatch(/unrecognized 404/);
    const wrongState = await makeRead(vi.fn().mockResolvedValue(jsonResponse(404, { state: "success" }))).readHistoryExecution("we-abc-123");
    expect(wrongState.status).toBe("unavailable");
    // The pinned schema requires a STRING message: a bare state (or a
    // non-string message) is not proof of absence — unavailable.
    const noMessage = await makeRead(vi.fn().mockResolvedValue(jsonResponse(404, { state: "not_found" }))).readHistoryExecution("we-abc-123");
    expect(noMessage.status).toBe("unavailable");
    expect(noMessage.message).toMatch(/unrecognized 404/);
    const nonStringMessage = await makeRead(vi.fn().mockResolvedValue(jsonResponse(404, { state: "not_found", message: 42 }))).readHistoryExecution("we-abc-123");
    expect(nonStringMessage.status).toBe("unavailable");
  });

  it("names a detail 400 as refused input in its message (deterministic, not an outage)", async () => {
    const withMessage = await makeRead(vi.fn().mockResolvedValue(jsonResponse(400, { state: "not_found", message: "namespace is not a DNS label" }))).readHistoryExecution("we-abc-123", { namespace: "ns.example" });
    expect(withMessage.status).toBe("unavailable");
    expect(withMessage.message).toBe("namespace is not a DNS label");
    const bare = await makeRead(vi.fn().mockResolvedValue(jsonResponse(400, "no envelope"))).readHistoryExecution("we-abc-123", { namespace: "ns.example" });
    expect(bare.status).toBe("unavailable");
    expect(bare.message).toMatch(/rejected the reference or row address as malformed/);
  });

  it("preserves a row-level recorded empty cluster id (local hub) distinct from an absent one", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      executions: [
        historyRow({ cluster_id: "" }),
        historyRow({ id: "we-absent-2", cluster_id: undefined }),
      ],
    })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
    expect(result.rows?.[0]?.clusterId).toBe("");
    expect(result.rows?.[1]?.clusterId).toBeUndefined();
    // (The LIST clusterId REQUEST filter is gated separately at
    // minLength 1 — UT-381-114; the row-level response value above is
    // the local-hub record and stays preserved.)
  });
});

describe("UT-CONSOLE-381-118: nanosecond precision and fraction-spelling equality", () => {
  it("rejects reversed bounds at NANOSECOND precision (the bot's regression case)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      window: windowBlock({ since: "2026-12-14T12:00:00.000000002Z", until: "2026-12-14T12:00:00.000000001Z" }),
    })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("unavailable");
    // The mirrored order is accepted (a valid window).
    const valid = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      window: windowBlock({ since: "2026-12-14T12:00:00.000000001Z", until: "2026-12-14T12:00:00.000000002Z" }),
    })))).readHistory();
    expect(valid.status).toBe("ready");
  });

  it("accepts equal instants whose fractions differ only in trailing zeros (.1Z == .10Z)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      window: windowBlock({ since: "2026-12-14T12:00:00.1Z", until: "2026-12-14T13:00:00.10+01:00" }),
    })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
    // The original strings echo verbatim (never normalized).
    expect(result.window?.since).toBe("2026-12-14T12:00:00.1Z");
    expect(result.window?.until).toBe("2026-12-14T13:00:00.10+01:00");
  });

  it("compares fraction digits in LINEAR time (a 20,001-digit fraction never backtracks) and treats a missing fraction as zero", async () => {
    // A backtracking /0+$/ trim over a long zero run measured 444 ms at
    // this size in the bot's isolated probe; the pad-only compare is
    // linear, so a regression here shows up as a sharp per-comparison
    // slowdown at this size (the probe pins correctness and linear
    // behavior, not a hard timeout).
    const fractionA = `${"0".repeat(20000)}1`;
    const fractionB = `${"0".repeat(20000)}2`;
    const bigA = `2026-12-14T12:00:00.${fractionA}Z`;
    const bigB = `2026-12-14T12:00:00.${fractionB}Z`;
    const reversed = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ window: windowBlock({ since: bigB, until: bigA }) })))).readHistory();
    expect(reversed.status).toBe("unavailable");
    const valid = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ window: windowBlock({ since: bigA, until: bigB }) })))).readHistory();
    expect(valid.status).toBe("ready");
    // Boundary: a MISSING fraction pads as zero — equal to ".0".
    const noFraction = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ window: windowBlock({ since: "2026-12-14T12:00:00Z", until: "2026-12-14T12:00:00.0Z" }) })))).readHistory();
    expect(noFraction.status).toBe("ready");
  });
});

describe("UT-CONSOLE-381-119: nanosecond equality across offsets", () => {
  it("accepts EQUAL instants at nanosecond precision expressed with different offsets", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      window: windowBlock({ since: "2026-12-14T12:00:00.000000002Z", until: "2026-12-14T13:00:00.000000002+01:00" }),
    })));
    const result = await makeRead(fetchImpl).readHistory();
    expect(result.status).toBe("ready");
    expect(result.window?.since).toBe("2026-12-14T12:00:00.000000002Z");
    expect(result.window?.until).toBe("2026-12-14T13:00:00.000000002+01:00");
  });
});


// #429: the history family folds its private isValidRfc3339 onto the #402
// canonical isValidRFC3339Timestamp. Its private copy already carried the
// clock-field checks (pinned by UT-CONSOLE-381-116), so this fold is
// parity-only; these cells pin the acceptance/rejection classes the
// canonical adds or shares, so both siblings enforce the same family
// contract. Control objectives: SI-10, FedRAMP AU-2/AU-3, ASVS V5.1.
describe("UT-CONSOLE-429-HIS-101: the #402 canonical RFC3339 fold — parity pins at the envelope seam", () => {
  it("rejects comma fractions and out-of-range offsets (canonical's explicit offset range-check arms)", async () => {
    for (const observed of [
      "2026-12-14T12:00:00,123Z",
      "2026-12-14T12:00:00+24:00",
      "2026-12-14T12:00:00+99:99",
      "2026-12-14T12:00:00+00:60",
    ]) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ observed_at: observed })))).readHistory();
      expect(result.status).toBe("unavailable");
    }
  });

  it("keeps accepting the family's permissive forms at the envelope seam", async () => {
    for (const observed of ["2026-12-14 12:00:00Z", "2026-12-14t12:00:00Z", "2026-12-14 12:00:00z", "2028-02-29T12:00:00Z"]) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ observed_at: observed })))).readHistory();
      expect(result.status).toBe("ready");
      expect(result.provenance?.observedAt).toBe(observed);
    }
  });
});

// #424: deadline-race losing-promise hygiene. Control objectives: FedRAMP
// AU-2/AU-3 honest-state surfacing, AC-12 session hygiene on late
// asynchronous work, ASVS V4/V5.1 fail-closed error handling. When the
// deadline wins a race, the losing work promise keeps running; if it later
// REJECTS, the rejection must be absorbed by a noop catch — never surface
// as an unhandled promise rejection after the read settled (#424 defect 1).
// HONEST CELL STATUS (#424 plan §3 probe receipt): Promise.race itself
// attaches handlers to every participant, so these cells PIN the
// no-unhandled-rejection invariant rather than discriminating the noop
// catch — the catch is canonical-form belt-and-braces; they stay green
// with the catch removed, the invariant they pin does not.
describe("UT-CONSOLE-424-004: late-loser race hygiene (deadline wins, the loser rejects later)", () => {
  it("positive control: the unhandledRejection spy wiring is exercised — a deliberate unhandled rejection IS captured", async () => {
    // Without this arm the not.toHaveBeenCalled() assertions below are
    // unfalsifiable (a spy that never fires proves nothing about the
    // wiring). The deliberate rejection is absorbed by the process
    // listener before vitest's own handler sees it (probed).
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      Promise.reject(new Error("deliberate positive control"));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toHaveBeenCalledTimes(1);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a late-rejecting token provider after a deadline win stays the honest timeout, never an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      let rejectToken: (reason?: unknown) => void = () => {};
      const getToken = () => new Promise<string>((_, reject) => { rejectToken = reject; });
      const fetchImpl = vi.fn();
      const result = await makeRead(fetchImpl, { timeoutMs: 5, getToken }).readHistory();
      expect(result.status).toBe("unavailable");
      expect(result.message).toContain("timed out");
      expect(fetchImpl).not.toHaveBeenCalled();
      rejectToken(new Error("idp finally failed"));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a late-rejecting transport after a deadline win stays the honest timeout, never an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      let rejectTransport: (reason?: unknown) => void = () => {};
      const fetchImpl = vi.fn(() => new Promise((_resolve, reject) => { rejectTransport = reject; }));
      const result = await makeRead(fetchImpl, { timeoutMs: 5 }).readHistory();
      expect(result.status).toBe("unavailable");
      expect(result.message).toContain("timed out");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      rejectTransport(new Error("network finally gone"));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a late-rejecting success body after a deadline win stays the honest timeout, never an unhandled rejection", async () => {
    // CodeRabbit timing correction (round 2): send()'s elapsed-time check
    // can preempt json() under a real 5ms budget when the process is
    // descheduled mid-chain — fake timers (setTimeout/clearTimeout/Date,
    // keeping setImmediate real for the unhandledRejection flush) make the
    // ordering deterministic under any load.
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let rejectBody: (reason?: unknown) => void = () => {};
      const json = vi.fn(() => new Promise((_resolve, reject) => { rejectBody = reject; }));
      const response = { status: 200, ok: true, json } as unknown as Response;
      const fetchImpl = vi.fn(() => Promise.resolve(response));
      const pending = makeRead(fetchImpl, { timeoutMs: 100 }).readHistory();
      await vi.advanceTimersByTimeAsync(0);
      expect(json).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;
      expect(result.status).toBe("unavailable");
      expect(result.message).toContain("timed out");
      rejectBody(new Error("body stream finally errored"));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", unhandled);
    }
  });
});
