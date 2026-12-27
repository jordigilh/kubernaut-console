// Business-level tests for the #319 executions read adapter (kubernaut
// executions REST contract, first candidate of the post-#315 adapter
// unfreeze).
//
// Control objectives (presentation adjuncts; the backend enforces the real
// boundary): fail-securely on every error and malformed body (OWASP ASVS
// V4.1/V14.4-adjacent), least-visibility mapping — a denied or missing read
// withholds all data and counts (FedRAMP AC-6/SOC2 CC6.1), query-parameter
// presence semantics with no silent emptying or broadening (SI-10 / ratified
// D2), honest error-body message surfacing (AU-3 correlation), no fabricated
// data — the list is a loaded page with a conservative has_more and no
// total, detail and verification records bind to the exact requested id,
// and the whole-call deadline resolves honestly across token, transport and
// body parse (deadline honesty, Symbol sentinel).

import { describe, expect, it, vi } from "vitest";
import { createExecutionsRead, EXECUTIONS_LIST_PATH } from "./executions-read";
import { AuthenticationUnavailableError } from "../providers/auth";

function jsonResponse(status: number, body: unknown) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

const observedAt = "2026-12-11T12:00:00Z";

const listEnvelope = (overrides: Record<string, unknown> = {}) => ({
  state: "success",
  source: "workflow-execution",
  observed_at: observedAt,
  freshness: { state: "fresh", as_of: observedAt },
  completeness: "complete",
  executions: [
    {
      id: "we-abc-123",
      namespace: "kubernaut-system",
      workflow: { workflow_id: "wf-hash-1", workflow_name: "crashloop-rollback-v1", action_type: "RollbackDeployment", version: "1.0.0" },
      target: { resource: "Deployment/apps/api-server", cluster_id: "" },
      phase: "Completed",
      correlation_id: "rr-1",
      created_at: observedAt,
      started_at: observedAt,
      completed_at: observedAt,
    },
    {
      id: "we-def-456",
      namespace: "kubernaut-system",
      workflow: { workflow_id: "wf-hash-2", workflow_name: "restart-pod", action_type: "RestartPod", version: "1.2.0" },
      target: { resource: "Pod/apps/web-0" },
    },
  ],
  paging: { limit: 100, has_more: false },
  ...overrides,
});

const executionRecord = (overrides: Record<string, unknown> = {}) => ({
  id: "we-abc-123",
  namespace: "kubernaut-system",
  workflow: { workflow_id: "wf-hash-1", workflow_name: "crashloop-rollback-v1", action_type: "RollbackDeployment", version: "1.0.0" },
  target: { resource: "Deployment/apps/api-server", cluster_id: "" },
  phase: "Failed",
  correlation_id: "rr-1",
  ...overrides,
});

const detailEnvelope = (overrides: Record<string, unknown> = {}) => ({
  state: "success",
  source: "workflow-execution",
  observed_at: observedAt,
  freshness: { state: "fresh", as_of: observedAt },
  completeness: "complete",
  execution: executionRecord(),
  ...overrides,
});

const verificationEnvelope = (overrides: Record<string, unknown> = {}) => ({
  state: "success",
  source: "workflow-execution",
  observed_at: observedAt,
  completeness: "complete",
  execution_id: "we-abc-123",
  verification: {
    execution_id: "we-abc-123",
    correlation_id: "rr-1",
    lifecycle: { phase: "Completed", assessment_reason: "Full", completed_at: observedAt },
    application: { overall_phase: "Completed", outcome: "Remediated" },
    assessment: {
      assessment_reason: "Full",
      components: {
        health: { assessed: true, score: 1 },
        hash: { computed: true, post_remediation_spec_hash: "aaa", current_spec_hash: "aaa" },
        alert: { assessed: true, score: 1 },
        metrics: { assessed: true, score: 0.8 },
      },
    },
    effectiveness: { score: 0.9, assessment_status: "scored", computed_at: observedAt },
    signal: { assessed: true, score: 1 },
    recovery: { assessed: true, score: 1 },
  },
  ...overrides,
});

function makeRead(fetchImpl: unknown, options: Record<string, unknown> = {}) {
  return createExecutionsRead({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 2000, ...options });
}

describe("UT-CONSOLE-319-101: list wire mapping", () => {
  it("maps a conformant first page to ready with provenance and the effective-limit echo", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    const result = await makeRead(fetchImpl).readList();
    expect(fetchImpl).toHaveBeenCalledWith(EXECUTIONS_LIST_PATH, expect.objectContaining({ method: "GET" }));
    expect(result.status).toBe("ready");
    expect(result.rows).toHaveLength(2);
    expect(result.rows?.[0]).toMatchObject({
      id: "we-abc-123",
      phase: "Completed",
      correlationId: "rr-1",
      workflow: { workflowId: "wf-hash-1", workflowName: "crashloop-rollback-v1", actionType: "RollbackDeployment", version: "1.0.0" },
      target: { resource: "Deployment/apps/api-server", clusterId: "" },
    });
    // An absent phase stays absent (the not-yet-recorded marker), never coerced.
    expect(result.rows?.[1]?.phase).toBeUndefined();
    expect(result.provenance).toEqual({ source: "workflow-execution", observedAt });
    expect(result.hasMore).toBe(false);
    expect(result.limit).toBe(100);
    expect(result.nextCursor).toBeUndefined();
  });

  it("carries the conservative has_more and the opaque cursor without a total", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 2, has_more: true, next_cursor: "v1:3" } })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("ready");
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBe("v1:3");
    const continuation = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 2, has_more: false } })))).readList({ cursor: "v1:3" });
    expect(continuation.status).toBe("ready");
    expect(continuation.hasMore).toBe(false);
    expect(continuation.nextCursor).toBeUndefined();
  });

  it("passes the cursor through encoded, never synthesized", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    await makeRead(fetchImpl).readList({ cursor: "v1:7" });
    expect(fetchImpl).toHaveBeenCalledWith(`${EXECUTIONS_LIST_PATH}?cursor=v1%3A7`, expect.anything());
  });

  it("rejects a page answering a cursor with the same cursor (loop rejection, fail closed)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 2, has_more: true, next_cursor: "v1:3" } })));
    const result = await makeRead(fetchImpl).readList({ cursor: "v1:3" });
    expect(result.status).toBe("unavailable");
    expect(result.rows).toBeUndefined();
  });

  it("maps a confirmed-empty first page to the honest empty state", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "empty", executions: [], paging: { limit: 100, has_more: false } })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("empty");
    expect(result.rows).toEqual([]);
    expect(result.hasMore).toBe(false);
  });

  it("maps a stale data-bearing page to the honest stale state (stale stays in the wire vocabulary)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "stale" })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("stale");
    expect(result.rows).toHaveLength(2);
  });

  it("a row outside the requested workflow scope fails the filtered page closed (first and continuation pages)", async () => {
    // The pinned contract scopes the filtered population to exact matches;
    // a well-shaped out-of-scope row is a contract violation, never
    // rendered under "Scoped to workflow id ...".
    const offScope = { ...listEnvelope().executions[0], workflow: { workflow_id: "wf-hash-other", workflow_name: "w", action_type: "a", version: "1" } };
    const first = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ executions: [offScope] })))).readList({ workflowId: "wf-hash-1" });
    expect(first.status).toBe("unavailable");
    expect(first.rows).toBeUndefined();
    // Same violation on a continuation page (filter re-issued with cursor).
    const continuation = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ executions: [offScope], paging: { limit: 100, has_more: false } })))).readList({ workflowId: "wf-hash-1", cursor: "v1:2" });
    expect(continuation.status).toBe("unavailable");
    // The unfiltered path is unchanged: any recorded workflow id serves.
    const unfiltered = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ executions: [offScope] })))).readList();
    expect(unfiltered.status).toBe("ready");
  });

  it("maps a partial data-bearing page (state partial, completeness partial) to partial", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "partial", completeness: "partial" })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("partial");
    expect(result.rows).toHaveLength(2);
  });

  it("accepts the contract's unfiltered success+partial page (unprojectable history) as an incomplete read, never a confirmed empty", async () => {
    // Pinned operation doc: without a filter, when no record can be
    // projected, the response is state success with completeness partial —
    // an incomplete read, not a confirmed-empty result.
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "success", completeness: "partial", executions: [], paging: { limit: 100, has_more: false } })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("partial");
    expect(result.rows).toEqual([]);
    expect(result.hasMore).toBe(false);
  });

  it("rejects a backward continuation token (v1:10 answered with v1:2) — continuations must advance", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 2, has_more: true, next_cursor: "v1:2" } })));
    const result = await makeRead(fetchImpl).readList({ cursor: "v1:10" });
    expect(result.status).toBe("unavailable");
    expect(result.rows).toBeUndefined();
  });

  it("accepts a real leap day in a leap year (2028-02-29) and the last day of February in a non-leap year", async () => {
    const leap = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ observed_at: "2028-02-29T00:00:00Z", freshness: { state: "fresh", as_of: "2028-02-29T00:00:00Z" } })))).readList();
    expect(leap.status).toBe("ready");
    expect(leap.provenance?.observedAt).toBe("2028-02-29T00:00:00Z");
    const nonLeap = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ observed_at: "2026-02-28T23:59:59Z", freshness: { state: "fresh", as_of: "2026-02-28T23:59:59Z" } })))).readList();
    expect(nonLeap.status).toBe("ready");
  });

  it("a conservative has_more without a cursor keeps the served rows with the more-may-exist note and no continuation (no token is synthesized)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 100, has_more: true } })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("ready");
    expect(result.rows).toHaveLength(2);
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBeUndefined();
  });

  it.each([
    ["401 missing authentication", 401],
    ["403 capability SAR denial", 403],
  ])("list %s maps to forbidden with data withheld (AC-6)", async (_label, status) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, { state: "forbidden", message: `HTTP ${status}` }));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("forbidden");
    expect(result.rows).toBeUndefined();
    expect(result.message).toBe(`HTTP ${status}`);
  });

  it("an ok body whose parse rejects (non-timeout) is the honest invalid response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ status: 200, ok: true, json: () => Promise.reject(new Error("truncated")) });
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("The execution-history read returned an invalid response.");
  });

  it("an empty label contradicting a non-empty payload fails closed, never trusting the label", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "empty" })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("unavailable");
    expect(result.rows).toBeUndefined();
  });

  it("maps an unfiltered partial page (records that cannot project) to partial, not empty", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ completeness: "partial", state: "partial" })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("partial");
  });

  it("maps a 200 state-only projection (unavailable/forbidden/not_found) with data withheld (AC-6)", async () => {
    for (const [state, expected] of [["unavailable", "unavailable"], ["forbidden", "forbidden"], ["not_found", "missing"]] as const) {
      const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state, message: `server ${state}`, paging: undefined, executions: undefined })));
      const result = await makeRead(fetchImpl).readList();
      expect(result.status).toBe(expected);
      expect(result.rows).toBeUndefined();
      expect(result.message).toBe(`server ${state}`);
    }
  });

  it.each([
    ["wrong source const", { source: "remediation-request" }],
    ["missing observed_at", { observed_at: undefined }],
    ["malformed observed_at", { observed_at: "Dec 11 2026" }],
    ["impossible calendar date in observed_at", { observed_at: "2026-13-40T12:00:00Z" }],
    // Hardening pins (spec-compliant engines already reject these via
    // Date.parse; the explicit month/day bounds are defense-in-depth for
    // determinism and legacy engines — these pin the behavior, they do
    // not demonstrate a fix).
    ["impossible day-of-month in observed_at (Feb 30)", { observed_at: "2026-02-30T12:00:00Z" }],
    ["impossible day-of-month in observed_at (Apr 31)", { observed_at: "2026-04-31T00:00:00Z" }],
    ["leap-day in a NON-leap year", { observed_at: "2026-02-29T00:00:00Z" }],
    ["impossible time-of-day in freshness as_of", { freshness: { state: "fresh", as_of: "2026-12-11T25:00:00Z" } }],
    ["missing freshness block", { freshness: undefined }],
    ["bad freshness state", { freshness: { state: "unknown", as_of: observedAt } }],
    ["bad freshness as_of", { freshness: { state: "fresh", as_of: "not-a-date" } }],
    ["empty page claiming more pages exist", { state: "empty", executions: [], paging: { limit: 100, has_more: true, next_cursor: "v1:3" } }],
    ["empty page paired with partial completeness", { state: "empty", executions: [], completeness: "partial", paging: { limit: 100, has_more: false } }],
    ["partial state paired with complete completeness", { state: "partial", completeness: "complete" }],
    ["missing executions array", { executions: undefined }],
    ["missing paging block", { paging: undefined }],
    ["row id that cannot address a detail route (dot segment)", { executions: [{ id: ".", namespace: "n", workflow: { workflow_id: "w", workflow_name: "w", action_type: "a", version: "1" }, target: { resource: "R" } }] }],
    ["limit echo below the ratified range", { paging: { limit: 0, has_more: false } }],
    ["limit echo above the ratified range", { paging: { limit: 501, has_more: false } }],
    ["non-integer limit echo", { paging: { limit: 2.5, has_more: false } }],
    ["has_more not boolean", { paging: { limit: 100, has_more: "yes" } }],
    ["empty next_cursor", { paging: { limit: 100, has_more: true, next_cursor: "" } }],
    ["next_cursor violating the pinned v1 pattern", { paging: { limit: 100, has_more: true, next_cursor: "bogus" } }],
    ["next_cursor at the excluded v1:0 form", { paging: { limit: 100, has_more: true, next_cursor: "v1:0" } }],
    ["empty page claiming more pages exist", { state: "empty", executions: [], paging: { limit: 100, has_more: true, next_cursor: "v1:3" } }],
    ["row id beyond the pinned 253-char bound", { executions: [{ id: "a".repeat(254), namespace: "n", workflow: { workflow_id: "w", workflow_name: "w", action_type: "a", version: "1" }, target: { resource: "R" } }] }],
    ["empty workflow_id (pinned minLength 1)", { executions: [{ id: "we-x", namespace: "n", workflow: { workflow_id: "", workflow_name: "w", action_type: "a", version: "1" }, target: { resource: "R" } }] }],
    ["namespace beyond the pinned 63-char bound", { executions: [{ id: "we-x", namespace: "n".repeat(64), workflow: { workflow_id: "w", workflow_name: "w", action_type: "a", version: "1" }, target: { resource: "R" } }] }],
    ["correlation_id beyond the pinned bound", { executions: [{ id: "we-x", namespace: "n", correlation_id: "c".repeat(254), workflow: { workflow_id: "w", workflow_name: "w", action_type: "a", version: "1" }, target: { resource: "R" } }] }],
    ["malformed row id", { executions: [{ id: "", namespace: "n", workflow: { workflow_id: "w", workflow_name: "w", action_type: "a", version: "1" }, target: { resource: "R" } }] }],
    ["non-enum phase", { executions: [{ id: "we-x", namespace: "n", workflow: { workflow_id: "w", workflow_name: "w", action_type: "a", version: "1" }, target: { resource: "R" }, phase: "Exploded" }] }],
    ["malformed optional date", { executions: [{ id: "we-x", namespace: "n", workflow: { workflow_id: "w", workflow_name: "w", action_type: "a", version: "1" }, target: { resource: "R" }, started_at: "yesterday" }] }],
    ["missing workflow ref", { executions: [{ id: "we-x", namespace: "n", target: { resource: "R" } }] }],
    ["missing target resource", { executions: [{ id: "we-x", namespace: "n", workflow: { workflow_id: "w", workflow_name: "w", action_type: "a", version: "1" }, target: {} }] }],
  ])("fails closed on %s", async (_label, overrides) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope(overrides)));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("unavailable");
    expect(result.rows).toBeUndefined();
  });
});

describe("UT-CONSOLE-319-102: SI-10 query-parameter presence semantics (ratified D2)", () => {
  it("sends the workflowId filter only when supplied and non-empty (exact filter, never broadened)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    await makeRead(fetchImpl).readList({ workflowId: "wf-hash-1" });
    expect(fetchImpl).toHaveBeenCalledWith(`${EXECUTIONS_LIST_PATH}?workflowId=wf-hash-1`, expect.anything());
  });

  it("an absent filter stays absent — no empty key is ever sent", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    await makeRead(fetchImpl).readList();
    expect(fetchImpl).toHaveBeenCalledWith(EXECUTIONS_LIST_PATH, expect.anything());
  });

  it("a whitespace-only filter is dropped at the adapter, never forwarded supplied-but-empty (a server 400 per D2)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    await makeRead(fetchImpl).readList({ workflowId: "   " });
    expect(fetchImpl).toHaveBeenCalledWith(EXECUTIONS_LIST_PATH, expect.anything());
  });
});

describe("UT-CONSOLE-319-103: detail wire mapping and exact-identity binding", () => {
  it("a padded reference is malformed AS DECODED — never trimmed into a request for a different execution", async () => {
    // /executions/%20we-abc-123 decodes to " we-abc-123"; the OAS path
    // pattern permits no whitespace, so the reference itself is malformed
    // and reports missing without issuing a read. (Deliberate divergence
    // from investigations-read, which still trims rr_id.)
    const fetchImpl = vi.fn();
    const trimmed = await makeRead(fetchImpl).readExecution(" we-abc-123");
    expect(trimmed.status).toBe("missing");
    const verification = await makeRead(fetchImpl).readVerification(" we-abc-123 ");
    expect(verification.status).toBe("missing");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps a conformant detail to ready with the exact requested record", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ execution: executionRecord({ duration: "5m0s", failure: { reason: "TaskFailed", failed_task: "rollback", failed_step: "step-2", was_execution_failure: true } }) })));
    const result = await makeRead(fetchImpl).readExecution("we-abc-123");
    expect(fetchImpl).toHaveBeenCalledWith(`${EXECUTIONS_LIST_PATH}/we-abc-123`, expect.objectContaining({ method: "GET" }));
    expect(result.status).toBe("ready");
    expect(result.record).toMatchObject({
      id: "we-abc-123",
      duration: "5m0s",
      failure: { reason: "TaskFailed", failedTask: "rollback", failedStep: "step-2", wasExecutionFailure: true },
    });
    expect(result.provenance).toEqual({ source: "workflow-execution", observedAt });
  });

  it("a valid body carrying another id is the honest missing — never a substitution", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ execution: executionRecord({ id: "we-other-1" }) })));
    const result = await makeRead(fetchImpl).readExecution("we-abc-123");
    expect(result.status).toBe("missing");
    expect(result.record).toBeUndefined();
  });

  it("a malformed reference fails closed as missing without issuing a read", async () => {
    const fetchImpl = vi.fn();
    const result = await makeRead(fetchImpl).readExecution("NOT A VALID ID");
    expect(result.status).toBe("missing");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["400 malformed reference maps to missing", 400, "missing"],
    ["404 unknown reference maps to missing (no fallback)", 404, "missing"],
    ["401 maps to forbidden with data withheld", 401, "forbidden"],
    ["403 capability denial maps to forbidden with data withheld", 403, "forbidden"],
    ["503 fail-closed unavailability", 503, "unavailable"],
  ])("%s", async (_label, status, expected) => {
    const body = { state: status === 403 || status === 503 ? "forbidden" : "not_found", message: `HTTP ${status}` };
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, body));
    const result = await makeRead(fetchImpl).readExecution("we-abc-123");
    expect(result.status).toBe(expected);
    // AU-3: the server's safe message surfaces with the honest state.
    expect(result.message).toBe(`HTTP ${status}`);
    expect(result.record).toBeUndefined();
  });

  it.each([
    ["missing execution block", { execution: undefined }],
    ["non-record execution block", { execution: 42 }],
    ["non-string echoed id (malformed shape, unavailable — not a missing record)", { execution: { ...executionRecord(), id: 7 } }],
    ["absent echoed id", { execution: { namespace: "n", workflow: { workflow_id: "w", workflow_name: "w", action_type: "a", version: "1" }, target: { resource: "R" } } }],
    ["shape-INVALID record with a different id is unavailable, never missing", { execution: executionRecord({ id: "we-other-1", target: { resource: " " } }) }],
    ["completeness contradiction", { completeness: "partial" }],
    ["missing freshness", { freshness: undefined }],
    ["malformed failure reason", { execution: executionRecord({ failure: { reason: "Exploded", was_execution_failure: true } }) }],
    ["failure missing was_execution_failure", { execution: executionRecord({ failure: { reason: "TaskFailed" } }) }],
    ["non-string failed_task in a declared optional string field", { execution: executionRecord({ failure: { reason: "TaskFailed", failed_task: 7, was_execution_failure: true } }) }],
  ])("fails closed on a %s", async (_label, overrides) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope(overrides)));
    const result = await makeRead(fetchImpl).readExecution("we-abc-123");
    expect(result.status).toBe("unavailable");
    expect(result.record).toBeUndefined();
  });
});

describe("UT-CONSOLE-319-104: verification wire mapping and identity binding", () => {
  it("absent optional hash fields stay absent — the schema requires only `computed` (no throw, valid read)", async () => {
    // Hardening pin: the strictOptionalString rewrite once read .length on
    // undefined for a schema-legal `hash: { computed: ... }` body and
    // failed the whole verification read with a TypeError. Both boundary
    // bodies must map to valid reads.
    for (const computed of [true, false]) {
      const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, verificationEnvelope({ verification: { ...verificationEnvelope().verification, assessment: { components: { ...verificationEnvelope().verification.assessment.components, hash: { computed } } } } })));
      const result = await makeRead(fetchImpl).readVerification("we-abc-123");
      expect(result.status).toBe("ready");
      expect(result.verification?.assessment.components.hash).toEqual({ computed });
    }
  });

  it("maps a conformant verification read to ready with the separately qualified projection", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, verificationEnvelope()));
    const result = await makeRead(fetchImpl).readVerification("we-abc-123");
    expect(fetchImpl).toHaveBeenCalledWith(`${EXECUTIONS_LIST_PATH}/we-abc-123/verification`, expect.objectContaining({ method: "GET" }));
    expect(result.status).toBe("ready");
    expect(result.verification).toMatchObject({
      executionId: "we-abc-123",
      correlationId: "rr-1",
      lifecycle: { phase: "Completed", assessmentReason: "Full" },
      application: { outcome: "Remediated" },
      effectiveness: { score: 0.9 },
      signal: { assessed: true, score: 1 },
      recovery: { assessed: true, score: 1 },
    });
    expect(result.provenance).toEqual({ source: "workflow-execution", observedAt });
  });

  it("maps a DS-degraded partial verification (state partial, completeness partial) to partial with data served", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, verificationEnvelope({ state: "partial", completeness: "partial" })));
    const result = await makeRead(fetchImpl).readVerification("we-abc-123");
    expect(result.status).toBe("partial");
    expect(result.verification?.executionId).toBe("we-abc-123");
  });

  it("projects sanitized signal and remediation targets verbatim when supplied", async () => {
    const record = { ...verificationEnvelope().verification, signal_target: { kind: "Deployment", name: "api", namespace: "apps", api_version: "apps/v1" }, remediation_target: { name: "bare" } };
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, verificationEnvelope({ verification: record })));
    const result = await makeRead(fetchImpl).readVerification("we-abc-123");
    expect(result.status).toBe("ready");
    expect(result.verification?.signalTarget).toEqual({ kind: "Deployment", name: "api", namespace: "apps", apiVersion: "apps/v1" });
    expect(result.verification?.remediationTarget).toEqual({ name: "bare" });
  });

  it("a detail without optional failed-task failed-step arms fails closed when they are non-strings; absent arms stay absent", async () => {
    const minimal = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ execution: executionRecord({ failure: { reason: "Unknown", was_execution_failure: false } }) })))).readExecution("we-abc-123");
    expect(minimal.status).toBe("ready");
    expect(minimal.record?.failure).toEqual({ reason: "Unknown", wasExecutionFailure: false });
    const remoteCluster = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ execution: executionRecord({ target: { resource: "R", cluster_id: "spoke-1" } }) })))).readExecution("we-abc-123");
    expect(remoteCluster.record?.target.clusterId).toBe("spoke-1");
  });

  it("maps a stale detail to stale (data-bearing, not hidden)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ state: "stale" })));
    const result = await makeRead(fetchImpl).readExecution("we-abc-123");
    expect(result.status).toBe("stale");
    expect(result.record?.id).toBe("we-abc-123");
  });

  it("carries missing_fields markers explicitly (nil-DS effectiveness), never hiding them", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, verificationEnvelope({ missing_fields: ["effectiveness"], verification: { ...verificationEnvelope().verification, effectiveness: undefined } })));
    const result = await makeRead(fetchImpl).readVerification("we-abc-123");
    expect(result.status).toBe("ready");
    expect(result.missingFields).toEqual(["effectiveness"]);
    expect(result.verification?.effectiveness).toBeUndefined();
  });

  it("an envelope echoing another execution id is the honest missing — never another record's verification (AC-6)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, verificationEnvelope({ execution_id: "we-other-1" })));
    const result = await makeRead(fetchImpl).readVerification("we-abc-123");
    expect(result.status).toBe("missing");
    expect(result.verification).toBeUndefined();
  });

  it.each([
    ["404 unresolvable chain maps to missing (no fallback to another record)", 404, "missing"],
    ["400 malformed reference maps to missing", 400, "missing"],
    ["403 capability denial maps to forbidden with data withheld", 403, "forbidden"],
    ["401 maps to forbidden", 401, "forbidden"],
    ["503 maps to unavailable", 503, "unavailable"],
  ])("%s", async (_label, status, expected) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, { state: "not_found", message: `HTTP ${status}` }));
    const result = await makeRead(fetchImpl).readVerification("we-abc-123");
    expect(result.status).toBe(expected);
    expect(result.verification).toBeUndefined();
  });

  it.each([
    ["missing verification record", { verification: undefined }],
    ["record identity mismatch with envelope (binding to the record, not the envelope)", { verification: { ...verificationEnvelope().verification, execution_id: "we-other-1" } }],
    ["non-enum lifecycle phase", { verification: { ...verificationEnvelope().verification, lifecycle: { phase: "Exploded" } } }],
    ["component score outside the 0-1 range (never clamped)", { verification: { ...verificationEnvelope().verification, signal: { assessed: true, score: 4 } } }],
    ["component score paired with assessed:false (contract violation)", { verification: { ...verificationEnvelope().verification, signal: { assessed: false, score: 0.7 } } }],
    ["component score missing the required assessed flag", { verification: { ...verificationEnvelope().verification, signal: {} } }],
    ["correlation_id beyond the pinned bound", { verification: { ...verificationEnvelope().verification, correlation_id: "c".repeat(254) } }],
    ["effectiveness score outside the published range", { verification: { ...verificationEnvelope().verification, effectiveness: { score: 42 } } }],
    ["hash component missing computed", { verification: { ...verificationEnvelope().verification, assessment: { components: { ...verificationEnvelope().verification.assessment.components, hash: {} } } } }],
    ["non-enum application outcome", { verification: { ...verificationEnvelope().verification, application: { outcome: "Magical" } } }],
    ["non-enum lifecycle assessment_reason", { verification: { ...verificationEnvelope().verification, lifecycle: { phase: "Completed", assessment_reason: "Sometimes" } } }],
    ["non-enum assessment-level assessment_reason", { verification: { ...verificationEnvelope().verification, assessment: { ...verificationEnvelope().verification.assessment, assessment_reason: "Sometimes" } } }],
    ["non-string signal_target kind (declared optional string)", { verification: { ...verificationEnvelope().verification, signal_target: { kind: 7 } } }],
    ["non-string remediation_target namespace (declared optional string)", { verification: { ...verificationEnvelope().verification, remediation_target: { namespace: 7 } } }],
    ["non-string hash post-remediation value (declared optional string)", { verification: { ...verificationEnvelope().verification, assessment: { components: { ...verificationEnvelope().verification.assessment.components, hash: { computed: true, post_remediation_spec_hash: 7 } } } } }],
    ["non-string missing_fields marker", { missing_fields: ["ok", 7] }],
    ["completeness contradiction", { completeness: "partial" }],
  ])("fails closed on a %s", async (_label, overrides) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, verificationEnvelope(overrides)));
    const result = await makeRead(fetchImpl).readVerification("we-abc-123");
    expect(result.status).toBe("unavailable");
    expect(result.verification).toBeUndefined();
  });

  it("a contract-legal empty application.overall_phase reads as not recorded, like every sibling optional string", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, verificationEnvelope({ verification: { ...verificationEnvelope().verification, application: { overall_phase: "", outcome: "Remediated" } } })));
    const result = await makeRead(fetchImpl).readVerification("we-abc-123");
    expect(result.status).toBe("ready");
    expect(result.verification?.application.overallPhase).toBeUndefined();
    expect(result.verification?.application.outcome).toBe("Remediated");
  });

  it("keeps an explicit null DS score (no component scores) distinct from absence", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, verificationEnvelope({ verification: { ...verificationEnvelope().verification, effectiveness: { score: null } } })));
    const result = await makeRead(fetchImpl).readVerification("we-abc-123");
    expect(result.status).toBe("ready");
    expect(result.verification?.effectiveness).toEqual({ score: null });
  });
});

describe("UT-CONSOLE-319-105: host auth seam and AU-3 surfacing", () => {
  it("adds the Bearer token header when the provider supplies one, and omits it when empty", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    await createExecutionsRead({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 2000, getToken: () => "tok-1" }).readList();
    expect(fetchImpl).toHaveBeenCalledWith(EXECUTIONS_LIST_PATH, expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer tok-1" }) }));
    await createExecutionsRead({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 2000, getToken: () => "" }).readList();
    const headers = (fetchImpl.mock.calls[1][1] as { headers: Record<string, string> }).headers;
    expect("Authorization" in headers).toBe(false);
  });

  it("a rejecting token provider never escapes as an unhandled rejection, and reads as its own distinct denial message", async () => {
    const fetchImpl = vi.fn();
    const result = await createExecutionsRead({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 2000, getToken: () => Promise.reject(new Error("no session")) }).readList();
    expect(result.status).toBe("forbidden");
    expect(result.message).toBe("Authentication is required for the executions read.");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("UT-CONSOLE-319-106: deadline honesty (whole-call budget, Symbol sentinel)", () => {
  it("a stalled token resolves as the honest timeout within the budget, without fetching", async () => {
    const fetchImpl = vi.fn();
    const result = await createExecutionsRead({
      fetchImpl: fetchImpl as typeof fetch,
      timeoutMs: 40,
      getToken: () => new Promise<string>(() => {}),
    }).readList();
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("The execution-history read timed out.");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a stalled transport (signal-ignoring dependency) resolves as the honest timeout", async () => {
    const fetchImpl = vi.fn(() => new Promise(() => {}));
    const result = await makeRead(fetchImpl, { timeoutMs: 40 }).readList();
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("The execution-history read timed out.");
  });

  it("a stalled success-body parse resolves as the honest timeout (headers arrived, body stalls)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ status: 200, ok: true, json: () => new Promise(() => {}) });
    const result = await makeRead(fetchImpl, { timeoutMs: 40 }).readList();
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("The execution-history read timed out.");
  });

  it("one budget spans token acquisition and the read — the read is still PENDING at 99ms and settles only at the original 100ms deadline", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(() => new Promise(() => {}));
      const pending = createExecutionsRead({
        fetchImpl: fetchImpl as typeof fetch,
        timeoutMs: 100,
        // The token resolves inside the budget (80ms); a buggy fresh
        // transport deadline would live to 180ms.
        getToken: () => new Promise<string>((resolve) => setTimeout(() => resolve("late-token"), 80)),
      }).readList();
      // Settlement is OBSERVED, not awaited: the assertion at 99ms fails
      // immediately if any implementation settles the read early (or
      // starts a fresh deadline), and the 100ms assertion proves the
      // single whole-call budget fired.
      let settledAt: number | undefined;
      pending.then(() => { settledAt = Date.now(); }).catch(() => { settledAt = Date.now(); });
      await vi.advanceTimersByTimeAsync(80);
      expect(fetchImpl).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(19);
      expect(settledAt).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("The execution-history read timed out.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("the distinct auth-failure messages surface on the detail and verification reads too (shared send path pinned per route)", async () => {
    const fetchImpl = vi.fn();
    const detail = await createExecutionsRead({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 2000, getToken: () => Promise.reject(new AuthenticationUnavailableError("idp down")) }).readExecution("we-abc-123");
    expect(detail.status).toBe("unavailable");
    expect(detail.message).toBe("Authentication is temporarily unavailable.");
    const verification = await createExecutionsRead({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 2000, getToken: () => Promise.reject(new Error("no session")) }).readVerification("we-abc-123");
    expect(verification.status).toBe("forbidden");
    expect(verification.message).toBe("Authentication is required for the executions read.");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a typed temporary token-provider failure (AuthenticationUnavailableError) maps to unavailable, issues no request, and names the local auth dependency — never a fabricated server status", async () => {
    const fetchImpl = vi.fn();
    const result = await createExecutionsRead({
      fetchImpl: fetchImpl as typeof fetch,
      timeoutMs: 2000,
      getToken: () => Promise.reject(new AuthenticationUnavailableError("idp briefly unreachable")),
    }).readList();
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("Authentication is temporarily unavailable.");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("the Symbol sentinel cannot collide with a body value — a literal 'timeout' body is an invalid response, not a timeout", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, "timeout"));
    const list = await makeRead(fetchImpl).readList();
    expect(list.status).toBe("unavailable");
    expect(list.message).toBe("The execution-history read returned an invalid response.");
  });

  it("an empty state answering a cursor is page drift (state success per the contract), never a re-confirmed empty — fail closed", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "empty", executions: [], paging: { limit: 2, has_more: false } })));
    const result = await makeRead(fetchImpl).readList({ cursor: "v1:3" });
    expect(result.status).toBe("unavailable");
    expect(result.rows).toBeUndefined();
  });

  it("a contract-legal empty correlation_id on the verification record is accepted verbatim", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, verificationEnvelope({ verification: { ...verificationEnvelope().verification, correlation_id: "" } })));
    const result = await makeRead(fetchImpl).readVerification("we-abc-123");
    expect(result.status).toBe("ready");
    expect(result.verification?.correlationId).toBe("");
  });

  it("an unhandled status (5xx-class transport answers) keeps the honest HTTP-labelled unavailable with server message when present", async () => {
    const read = makeRead(vi.fn().mockResolvedValue(jsonResponse(500, { state: "unavailable", message: "broken" })));
    expect((await read.readList()).message).toBe("broken");
    expect((await read.readList()).status).toBe("unavailable");
    const bare = makeRead(vi.fn().mockResolvedValue(jsonResponse(500, "no envelope")));
    const detail = await bare.readExecution("we-abc-123");
    expect(detail.status).toBe("unavailable");
    expect(detail.message).toBe("The execution read returned HTTP 500.");
    const verification = await makeRead(vi.fn().mockResolvedValue(jsonResponse(500, "no envelope"))).readVerification("we-abc-123");
    expect(verification.status).toBe("unavailable");
    expect(verification.message).toBe("The verification read returned HTTP 500.");
  });

  it.each([
    ["present non-string cluster_id", { executions: [{ id: "we-x", namespace: "n", workflow: { workflow_id: "w", workflow_name: "w", action_type: "a", version: "1" }, target: { resource: "R", cluster_id: 7 } }] }],
    ["empty-string target resource", { executions: [{ id: "we-x", namespace: "n", workflow: { workflow_id: "w", workflow_name: "w", action_type: "a", version: "1" }, target: { resource: " " } }] }],
    ["missing namespace", { executions: [{ id: "we-x", workflow: { workflow_id: "w", workflow_name: "w", action_type: "a", version: "1" }, target: { resource: "R" } }] }],
    ["wrong source const", { source: "remediation-request" }],
  ])("fails closed on a %s", async (_label, overrides) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope(overrides)));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("unavailable");
    expect(result.rows).toBeUndefined();
  });

  it("a detail duration that is an empty string fails closed, and a filter+cursor continuation composes both query keys", async () => {
    const bad = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ execution: executionRecord({ duration: "" }) })))).readExecution("we-abc-123");
    expect(bad.status).toBe("unavailable");
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    await makeRead(fetchImpl).readList({ workflowId: "wf-hash-1", cursor: "v1:2" });
    const url = fetchImpl.mock.calls[0][0] as string;
    expect(url).toContain("workflowId=wf-hash-1");
    expect(url).toContain("cursor=v1%3A2");
  });

  it("a verification missing_fields empty array and a present computed_at pass through verbatim", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, verificationEnvelope({ missing_fields: [], verification: { ...verificationEnvelope().verification, lifecycle: { phase: "Completed", validity_deadline: observedAt } } })));
    const result = await makeRead(fetchImpl).readVerification("we-abc-123");
    expect(result.status).toBe("ready");
    expect(result.missingFields).toEqual([]);
    expect(result.verification?.lifecycle.validityDeadline).toBe(observedAt);
  });
});


// #429: the executions family folds its private isValidRfc3339 onto the
// #402 canonical isValidRFC3339Timestamp (packages/ui-core/src/lib/rfc3339.ts).
// The private copy carried month/day/leap checks but NO clock-field checks,
// so V8's lenient Date.parse (finite for 24:00:00, rolling it to the next
// midnight — probed 2026-12-23) let impossible clock readings through as
// provenance. The canonical rejects them — the fold's one acceptance flip.
// Control objectives: SI-10 (input validation at the adapter gate),
// FedRAMP AU-2/AU-3 (provenance timestamps are validated, never fabricated
// from an impossible clock reading), OWASP ASVS V5.1.
describe("UT-CONSOLE-429-EXE-101: the #402 canonical RFC3339 fold — clock-field strictness and family parity", () => {
  it("rejects hour-24 timestamps (the fold's one acceptance flip) at the envelope, freshness and row seams", async () => {
    for (const observed of ["2026-12-14T24:00:00Z", "2026-12-14 24:00:00z", "2026-12-14T24:00:00.5Z"]) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ observed_at: observed })))).readList();
      expect(result.status).toBe("unavailable");
    }
    const freshness = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ freshness: { state: "fresh", as_of: "2026-12-14T24:00:00Z" } })))).readList();
    expect(freshness.status).toBe("unavailable");
    const detail = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, detailEnvelope({ execution: executionRecord({ completed_at: "2026-12-14T24:00:00Z" }) })))).readExecution("we-abc-123");
    expect(detail.status).toBe("unavailable");
    const verification = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, verificationEnvelope({ verification: { execution_id: "we-abc-123", correlation_id: "rr-1", lifecycle: { phase: "Completed", completed_at: "2026-12-14T24:00:00Z" }, application: {}, assessment: { components: { health: { assessed: true }, hash: { computed: false }, alert: { assessed: true }, metrics: { assessed: true } } }, signal: { assessed: true }, recovery: { assessed: true } } })))).readVerification("we-abc-123");
    expect(verification.status).toBe("unavailable");
  });

  it("keeps the family's parity rejections: impossible calendar, minute/second overflow, leap seconds, comma fractions, out-of-range offsets", async () => {
    for (const observed of [
      "2026-02-30T12:00:00Z", // normalizing impossibility
      "2026-13-01T12:00:00Z", // month overflow
      "2026-12-14T12:60:00Z", // minute overflow
      "2026-12-14T12:00:60Z", // second overflow / leap second
      "2026-12-31T23:59:60Z", // the leap-second form itself
      "2026-12-14T12:00:00,123Z", // comma fraction (RFC3339 §5.6 form — family-wide rejection)
      "2026-12-14T12:00:00+25:00", // offset-hour overflow
      "2026-12-14T12:00:00+24:00", // offset boundary (V8 parse-rejects; canonical rejects explicitly)
      "2026-12-14T12:00:00+00:60", // offset-minute overflow
    ]) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ observed_at: observed })))).readList();
      expect(result.status).toBe("unavailable");
    }
  });

  it("keeps the family's parity acceptances: permissive forms and real calendar values", async () => {
    for (const observed of [
      "2026-12-14 12:00:00Z", // space separator (the family's permissive form)
      "2026-12-14t12:00:00Z", // lowercase t
      "2026-12-14 12:00:00z", // both permissive forms together
      "2026-12-14T12:00:00.000000001Z", // nanosecond fraction
      "2028-02-29T12:00:00Z", // real leap day
      "2026-12-14T13:00:00+01:00", // numeric offset
    ]) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ observed_at: observed })))).readList();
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
describe("UT-CONSOLE-424-003: late-loser race hygiene (deadline wins, the loser rejects later)", () => {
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
      const result = await makeRead(fetchImpl, { timeoutMs: 5, getToken }).readList();
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("The execution-history read timed out.");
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
      const result = await makeRead(fetchImpl, { timeoutMs: 5 }).readList();
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("The execution-history read timed out.");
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
      const pending = makeRead(fetchImpl, { timeoutMs: 100 }).readList();
      // The body stage starts before any timer fires (fetch resolves over
      // microtasks): json() runs deterministically.
      await vi.advanceTimersByTimeAsync(0);
      expect(json).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("The execution-history read timed out.");
      rejectBody(new Error("body stream finally errored"));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", unhandled);
    }
  });
});
