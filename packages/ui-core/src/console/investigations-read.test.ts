// Business-level tests for the #171 recorded-investigation REST adapter
// (kubernaut#2763 contract).
//
// Control objectives (presentation adjuncts; the backend enforces the real
// boundary): fail-securely on every error and malformed body (OWASP ASVS
// V4.1/V14.4-adjacent), least-visibility mapping — a denied or missing read
// withholds all data and counts (FedRAMP AC-6/SOC2 CC6.1) — and no fabricated
// data: the list is a loaded page with a conservative has_more and no total,
// the case record binds to the exact requested id, and unverified/missing
// workspace outcomes withhold all session data.

import { describe, expect, it, vi } from "vitest";
import { createInvestigationsRead, INVESTIGATIONS_CASES_PATH, isTerminalRemediationPhase } from "./investigations-read";

function jsonResponse(status: number, body: unknown) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

const observedAt = "2026-12-04T12:00:00Z";

const listEnvelope = (overrides: Record<string, unknown> = {}) => ({
  state: "success",
  source: "remediation-request",
  observed_at: observedAt,
  completeness: "complete",
  cases: [
    { id: "rr-1", name: "rr-1", namespace: "kubernaut-system", phase: "Analyzing", target: "Deployment/api-server", alert: { signal_name: "HighErrorRate", severity: "warning", signal_type: "prometheus" }, started_at: observedAt },
    { id: "rr-2", name: "rr-2", namespace: "kubernaut-system", alert: { signal_name: "DiskPressure" } },
  ],
  paging: { limit: 50, has_more: false },
  ...overrides,
});

const caseRecord = (overrides: Record<string, unknown> = {}) => ({
  id: "rr-1",
  namespace: "kubernaut-system",
  name: "rr-1",
  spec: {
    target: { kind: "Deployment", name: "api-server", namespace: "kubernaut-system" },
    cluster_id: "cluster-a",
    alert: { signal_name: "HighErrorRate", severity: "warning", signal_type: "prometheus", signal_source: "alertmanager", signal_labels: { team: "platform" }, firing_time: observedAt },
  },
  lifecycle: {
    overall_phase: "Analyzing",
    phase_progress: { processing_start_time: observedAt },
    conditions: [{ type: "Progressing", status: "True", reason: "Active", last_transition_time: observedAt }],
    completion_status: {},
  },
  attribution: {
    operator_audit: { last_modified_by: "operator-a", last_modified_at: observedAt },
    audit_recorded: { acting_users: ["operator-a", "operator-b"], truncated: false },
    not_recorded: [],
  },
  ...overrides,
});

const caseEnvelope = (overrides: Record<string, unknown> = {}) => ({
  state: "success",
  source: "remediation-request",
  observed_at: observedAt,
  freshness: { state: "fresh", as_of: observedAt },
  completeness: "complete",
  case: caseRecord(),
  ...overrides,
});

const workspaceEnvelope = (overrides: Record<string, unknown> = {}) => ({
  state: "success",
  source: "remediation-request",
  observed_at: observedAt,
  rr_id: "rr-1",
  verification: { outcome: "verified", method: "owner-reference-gvk-name-uid" },
  workspace: { session_name: "is-rr-1", phase: "Active", created_at: observedAt },
  ...overrides,
});

function makeRead(fetchImpl: unknown) {
  return createInvestigationsRead({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 2000 });
}

describe("UT-CONSOLE-171-101: list wire mapping", () => {
  it("maps a conformant first page to ready with provenance and alert summaries", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    const result = await makeRead(fetchImpl).readList();
    expect(fetchImpl).toHaveBeenCalledWith(INVESTIGATIONS_CASES_PATH, expect.objectContaining({ method: "GET" }));
    expect(result.status).toBe("ready");
    expect(result.rows).toHaveLength(2);
    expect(result.rows?.[0]).toMatchObject({ id: "rr-1", phase: "Analyzing", target: "Deployment/api-server" });
    expect(result.rows?.[0]?.alert).toEqual({ signalName: "HighErrorRate", severity: "warning", signalType: "prometheus" });
    // An absent phase stays absent (the not-yet-reconciled marker), never coerced.
    expect(result.rows?.[1]?.phase).toBeUndefined();
    expect(result.provenance).toEqual({ source: "remediation-request", observedAt });
    expect(result.hasMore).toBe(false);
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
  });

  it("passes the cursor through encoded, never synthesized", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    await makeRead(fetchImpl).readList({ cursor: "v1:7" });
    expect(fetchImpl).toHaveBeenCalledWith(`${INVESTIGATIONS_CASES_PATH}?cursor=v1%3A7`, expect.anything());
  });

  it("maps an empty first page to the honest empty state", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "empty", cases: [], paging: { limit: 50, has_more: false } })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("empty");
    expect(result.rows).toEqual([]);
    expect(result.hasMore).toBe(false);
  });

  it("maps the degraded DS enrichment to partial with data", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "partial", completeness: "partial", message: "attribution enrichment degraded" })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("partial");
    expect(result.rows).toHaveLength(2);
    expect(result.message).toContain("degraded");
  });

  it("fails closed on malformed envelopes and rows", async () => {
    const invalid = [
      listEnvelope({ state: "partial", completeness: "complete" }),
      listEnvelope({ state: "success", completeness: "partial" }),
      listEnvelope({ state: "empty", cases: [{ id: "rr-1", alert: { signal_name: "x" } }], paging: { limit: 50, has_more: false } }),
      listEnvelope({ source: "something-else" }),
      listEnvelope({ observed_at: "not-a-date" }),
      listEnvelope({ cases: "no" }),
      listEnvelope({ paging: { limit: 50 } }),
      listEnvelope({ paging: { limit: 50, has_more: "yes" } }),
      listEnvelope({ cases: [{ id: "", alert: { signal_name: "x" } }] }),
      listEnvelope({ cases: [{ id: "rr-1" }] }),
      listEnvelope({ cases: [{ id: "rr-1", alert: { signal_name: "x" }, started_at: "not-a-date" }] }),
    ];
    for (const body of invalid) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, body))).readList();
      expect(result.status).toBe("unavailable");
      expect(result.rows).toBeUndefined();
    }
  });

  it("accepts a minimal case record with every optional field absent", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({
      case: {
        id: "rr-1",
        name: "rr-1",
        namespace: "",
        spec: { target: {}, alert: { signal_name: "Minimal" } },
        lifecycle: { phase_progress: {}, conditions: [], completion_status: {} },
        attribution: { operator_audit: null, not_recorded: ["operator_audit", "audit_recorded"] },
      },
    })));
    const result = await makeRead(fetchImpl).readCase("rr-1");
    expect(result.status).toBe("ready");
    expect(result.record).toMatchObject({ id: "rr-1", alert: { signalName: "Minimal" }, target: {}, conditions: [], notRecorded: ["operator_audit", "audit_recorded"] });
    expect(result.record?.namespace).toBeUndefined();
    expect(result.record?.operatorAudit).toBeUndefined();
    expect(result.record?.auditRecorded).toBeUndefined();
  });

  it("accepts list rows with optional fields present and absent", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      cases: [
        { id: "rr-full", name: "rr-full", namespace: "ns", phase: "Completed", target: "Pod/x", alert: { signal_name: "A", severity: "critical", signal_type: "prom" }, started_at: observedAt, completed_at: observedAt },
        { id: "rr-min", name: "rr-min", namespace: "", alert: { signal_name: "B" } },
      ],
      paging: { limit: 2, has_more: true },
    })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("ready");
    expect(result.rows?.[0]).toMatchObject({ id: "rr-full", phase: "Completed", completedAt: observedAt });
    expect(result.rows?.[1]).toMatchObject({ id: "rr-min" });
    // has_more without next_cursor is legal (conservative unknown).
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBeUndefined();
  });

  it("maps the stale state to the data-bearing stale read", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "stale" })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("stale");
    expect(result.rows).toHaveLength(2);
    const staleCase = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ state: "stale" })))).readCase("rr-1");
    expect(staleCase.status).toBe("stale");
    expect(staleCase.record?.id).toBe("rr-1");
  });

  it("fails closed on each malformed-record guard variant", async () => {
    const variants: unknown[] = [
      caseEnvelope({ case: { id: "rr-1", spec: { target: {}, alert: { signal_name: "x" } }, attribution: { operator_audit: null, not_recorded: [] } } }),
      caseEnvelope({ case: caseRecord({ lifecycle: { phase_progress: {}, conditions: {}, completion_status: {} } }) }),
      caseEnvelope({ case: caseRecord({ lifecycle: { phase_progress: {}, conditions: [{ type: "t" }], completion_status: {} } }) }),
      caseEnvelope({ case: caseRecord({ lifecycle: { phase_progress: { processing_start_time: 7 }, conditions: [], completion_status: {} } }) }),
      caseEnvelope({ case: caseRecord({ attribution: { operator_audit: 7, not_recorded: [] } }) }),
      caseEnvelope({ case: caseRecord({ attribution: { operator_audit: null, audit_recorded: { acting_users: [], truncated: "yes" }, not_recorded: [] } }) }),
      caseEnvelope({ case: caseRecord({ attribution: { operator_audit: null, audit_recorded: { acting_users: [7], truncated: false }, not_recorded: [] } }) }),
      caseEnvelope({ case: caseRecord({ attribution: { operator_audit: null, not_recorded: [7] } }) }),
      caseEnvelope({ case: caseRecord({ spec: { ...caseRecord().spec, target: "Deployment/api" } }) }),
      caseEnvelope({ case: caseRecord({ spec: { ...caseRecord().spec, alert: { signal_name: "x", signal_labels: "no" } } }) }),
      caseEnvelope({ case: caseRecord({ spec: { ...caseRecord().spec, alert: { signal_name: "x", signal_labels: { team: 7 } } } }) }),
      caseEnvelope({ case: caseRecord({ attribution: { operator_audit: { last_modified_by: "a", last_modified_at: "not-a-date" }, not_recorded: [] } }) }),
    ];
    for (const body of variants) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, body))).readCase("rr-1");
      expect(result.status).toBe("unavailable");
      expect(result.record).toBeUndefined();
    }
  });

  it("rejects present non-enum phases and missing required row fields", async () => {
    const row = (overrides: Record<string, unknown> = {}) => ({ id: "rr-1", name: "rr-1", namespace: "ns", phase: "Analyzing", alert: { signal_name: "x" }, ...overrides });
    const invalid = [
      listEnvelope({ cases: [row({ phase: "Investigating" })] }),
      listEnvelope({ cases: [{ id: "rr-1", name: "rr-1", alert: { signal_name: "x" } }] }),
      listEnvelope({ cases: [{ id: "rr-1", namespace: "ns", alert: { signal_name: "x" } }] }),
      listEnvelope({ paging: { limit: 0, has_more: false } }),
      listEnvelope({ paging: { limit: 201, has_more: false } }),
    ];
    for (const body of invalid) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, body))).readList();
      expect(result.status).toBe("unavailable");
    }
    const badPhase = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ case: caseRecord({ lifecycle: { ...caseRecord().lifecycle, overall_phase: "Investigating" } }) })))).readCase("rr-1");
    expect(badPhase.status).toBe("unavailable");
  });

  it("rejects over-long and malformed case references client-side", async () => {
    const fetchImpl = vi.fn();
    const long = "a".repeat(254);
    const result = await makeRead(fetchImpl).readCase(long);
    expect(result.status).toBe("missing");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces the server's safe error message on non-OK responses", async () => {
    const forbidden = await makeRead(vi.fn().mockResolvedValue(jsonResponse(403, { state: "forbidden", message: "Capability not granted." }))).readList();
    expect(forbidden.status).toBe("forbidden");
    expect(forbidden.message).toBe("Capability not granted.");
    const unavailable = await makeRead(vi.fn().mockResolvedValue(jsonResponse(503, { state: "unavailable", message: "Not wired." }))).readList();
    expect(unavailable.message).toBe("Not wired.");
  });

  it("requires the verification method on the workspace envelope", async () => {
    const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, workspaceEnvelope({ verification: { outcome: "verified" } })))).readWorkspace("rr-1");
    expect(result.status).toBe("unavailable");
  });

  it("maps a 200 body carrying a non-success state to that state with data withheld", async () => {
    for (const [state, expected] of [["unavailable", "unavailable"], ["forbidden", "forbidden"], ["not_found", "missing"]] as const) {
      const listResult = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state, cases: undefined, paging: undefined })))).readList();
      expect(listResult.status).toBe(expected);
      expect(listResult.rows).toBeUndefined();
      const caseResult = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ state, case: undefined, freshness: undefined })))).readCase("rr-1");
      expect(caseResult.status).toBe(expected);
      expect(caseResult.record).toBeUndefined();
      const workspaceResult = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, workspaceEnvelope({ state, verification: undefined, workspace: undefined, rr_id: undefined })))).readWorkspace("rr-1");
      expect(workspaceResult.status).toBe(expected);
      expect(workspaceResult.workspace).toBeUndefined();
    }
  });

  it("rejects an invalid cursor pattern and covers the alert-scope optional fields", async () => {
    const badCursor = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 50, has_more: true, next_cursor: "garbage" } })))).readList();
    expect(badCursor.status).toBe("unavailable");
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({
      case: caseRecord({ spec: { ...caseRecord().spec, alert: { signal_name: "x", signal_source: "alertmanager", signal_fingerprint: "abc123" } } }),
    })));
    const result = await makeRead(fetchImpl).readCase("rr-1");
    expect(result.status).toBe("ready");
    expect(result.record?.alert.signalSource).toBe("alertmanager");
    expect(result.record?.alert.signalFingerprint).toBe("abc123");
  });

  it("accepts operator attribution without the DS enrichment and vice versa", async () => {
    const withoutDs = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({
      case: caseRecord({ attribution: { operator_audit: { last_modified_by: "a" }, not_recorded: ["audit_recorded"] } }),
    })))).readCase("rr-1");
    expect(withoutDs.status).toBe("ready");
    expect(withoutDs.record?.operatorAudit?.lastModifiedBy).toBe("a");
    expect(withoutDs.record?.operatorAudit?.lastModifiedAt).toBeUndefined();
    expect(withoutDs.record?.auditRecorded).toBeUndefined();
    const withoutOperator = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({
      case: caseRecord({ attribution: { operator_audit: null, audit_recorded: { acting_users: [], truncated: true }, not_recorded: ["operator_audit"] } }),
    })))).readCase("rr-1");
    expect(withoutOperator.status).toBe("ready");
    expect(withoutOperator.record?.auditRecorded).toEqual({ initiator: undefined, actingUsers: [], truncated: true });
  });

  it("fails closed on degenerate bodies and a token provider that never settles", async () => {
    const degenerate: unknown[] = [
      "not json at all",
      { state: "success" },
      listEnvelope({ cases: ["not-a-row"] }),
      listEnvelope({ cases: [{ id: "rr-1", name: "rr-1", namespace: "ns", alert: "not-an-object" }] }),
    ];
    for (const body of degenerate) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, body))).readList();
      expect(result.status).toBe("unavailable");
    }
    const neverToken = createInvestigationsRead({ fetchImpl: vi.fn(), getToken: () => new Promise<string>(() => undefined), timeoutMs: 5 });
    const timedOut = await neverToken.readList();
    expect(timedOut.status).toBe("unavailable");
    expect(timedOut.message).toContain("timed out");
  });

  it("rejects detail records missing the schema-required name or namespace", async () => {
    for (const omit of [["name"], ["namespace"]] as readonly (readonly string[])[]) {
      const body = caseEnvelope({ case: Object.fromEntries(Object.entries(caseRecord()).filter(([key]) => !omit.includes(key as string))) });
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, body))).readCase("rr-1");
      expect(result.status).toBe("unavailable");
      expect(result.record).toBeUndefined();
    }
    // A present-but-empty overall_phase is a non-enum value, not a coerced
    // not-yet-recorded marker.
    const emptyPhase = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ case: caseRecord({ lifecycle: { ...caseRecord().lifecycle, overall_phase: "" } }) })))).readCase("rr-1");
    expect(emptyPhase.status).toBe("unavailable");
  });

  it("accepts the target-only empty signal name and rejects missing or non-string ones", async () => {
    const row = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ cases: [{ id: "rr-target-only", name: "rr-target-only", namespace: "ns", alert: { signal_name: "" } }] })))).readList();
    expect(row.status).toBe("ready");
    expect(row.rows?.[0]?.alert.signalName).toBe("");
    const detail = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ case: caseRecord({ spec: { ...caseRecord().spec, alert: { signal_name: "" } } }) })))).readCase("rr-1");
    expect(detail.status).toBe("ready");
    expect(detail.record?.alert.signalName).toBe("");
    for (const alert of [undefined, 7]) {
      const badRow = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ cases: [{ id: "rr-x", name: "rr-x", namespace: "ns", alert: { signal_name: alert } }] })))).readList();
      expect(badRow.status).toBe("unavailable");
    }
  });

  it("accepts an absent not_recorded array and requires the operator_audit key", async () => {
    const absent = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({
      case: caseRecord({ attribution: { operator_audit: null } }),
    })))).readCase("rr-1");
    expect(absent.status).toBe("ready");
    expect(absent.record?.notRecorded).toEqual([]);
    for (const attribution of [{ operator_audit: null, not_recorded: null }, { operator_audit: null, not_recorded: [7] }, { not_recorded: [] }]) {
      const bad = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ case: caseRecord({ attribution }) })))).readCase("rr-1");
      expect(bad.status).toBe("unavailable");
    }
  });

  it("validates completion_status fields against the documented types", async () => {
    const empty = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ case: caseRecord({ lifecycle: { ...caseRecord().lifecycle, completion_status: {} } }) })))).readCase("rr-1");
    expect(empty.status).toBe("ready");
    const typed = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ case: caseRecord({ lifecycle: { ...caseRecord().lifecycle, completion_status: { outcome: "Failed", requires_manual_review: true } } }) })))).readCase("rr-1");
    expect(typed.status).toBe("ready");
    expect(typed.record?.completionStatus).toEqual({ outcome: "Failed", requires_manual_review: true });
    for (const completionStatus of [{ requires_manual_review: "false" }, { unknown_field: "x" }, { outcome: 7 }]) {
      const bad = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ case: caseRecord({ lifecycle: { ...caseRecord().lifecycle, completion_status: completionStatus } }) })))).readCase("rr-1");
      expect(bad.status).toBe("unavailable");
    }
  });

  it("rejects a continuation that returns the cursor it received", async () => {
    const looping = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 50, has_more: true, next_cursor: "v1:3" } })))).readList({ cursor: "v1:3" });
    expect(looping.status).toBe("unavailable");
    expect(looping.rows).toBeUndefined();
    const advancing = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ paging: { limit: 50, has_more: true, next_cursor: "v1:7" } })))).readList({ cursor: "v1:3" });
    expect(advancing.status).toBe("ready");
  });

  it("rejects bare dot segments as malformed case references", async () => {
    const fetchImpl = vi.fn();
    for (const id of [".", ".."]) {
      const result = await makeRead(fetchImpl).readCase(id);
      expect(result.status).toBe("missing");
      const workspace = await makeRead(fetchImpl).readWorkspace(id);
      expect(workspace.status).toBe("missing");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    // Dotted ids that are not bare dot segments stay valid.
    const dotted = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ case: caseRecord({ id: "rr.alpha", name: "rr.alpha" }) })))).readCase("rr.alpha");
    expect(dotted.status).toBe("ready");
  });

  it("maps typed HTTP failures to their honest states with no data", async () => {
    for (const [status, expected] of [[401, "forbidden"], [403, "forbidden"], [404, "unavailable"], [400, "unavailable"], [503, "unavailable"], [500, "unavailable"]] as const) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(status, { state: "forbidden", message: "x" }))).readList();
      expect(result.status).toBe(expected);
      expect(result.rows).toBeUndefined();
    }
  });

  it("fails closed when the transport throws or times out", async () => {
    const thrown = await makeRead(vi.fn().mockRejectedValue(new Error("boom"))).readList();
    expect(thrown.status).toBe("unavailable");
    const hung = createInvestigationsRead({ fetchImpl: vi.fn().mockImplementation(() => new Promise<Response>(() => undefined)) as unknown as typeof fetch, timeoutMs: 5 });
    const timedOut = await hung.readList();
    expect(timedOut.status).toBe("unavailable");
    expect(timedOut.message).toContain("timed out");
  });
});

describe("UT-CONSOLE-171-102: case wire mapping", () => {
  it("reads the exact requested case with alert scope, lifecycle and attribution", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope()));
    const result = await makeRead(fetchImpl).readCase("rr-1");
    expect(fetchImpl).toHaveBeenCalledWith(`${INVESTIGATIONS_CASES_PATH}/rr-1`, expect.anything());
    expect(result.status).toBe("ready");
    expect(result.record?.id).toBe("rr-1");
    expect(result.record?.alert).toMatchObject({ signalName: "HighErrorRate", severity: "warning", signalLabels: { team: "platform" } });
    expect(result.record?.target).toEqual({ kind: "Deployment", name: "api-server", namespace: "kubernaut-system" });
    expect(result.record?.phaseProgress).toEqual({ processing_start_time: observedAt });
    expect(result.record?.conditions[0]).toMatchObject({ type: "Progressing", status: "True" });
    expect(result.record?.operatorAudit).toEqual({ lastModifiedBy: "operator-a", lastModifiedAt: observedAt });
    expect(result.record?.auditRecorded).toEqual({ initiator: undefined, actingUsers: ["operator-a", "operator-b"], truncated: false });
  });

  it("renders the explicit not-recorded markers the server emits", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({
      case: caseRecord({ attribution: { operator_audit: null, not_recorded: ["operator_audit", "audit_recorded"] } }),
    })));
    const result = await makeRead(fetchImpl).readCase("rr-1");
    expect(result.status).toBe("ready");
    expect(result.record?.operatorAudit).toBeUndefined();
    expect(result.record?.auditRecorded).toBeUndefined();
    expect(result.record?.notRecorded).toEqual(["operator_audit", "audit_recorded"]);
  });

  it("never falls back to another record when the echoed id differs", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ case: caseRecord({ id: "rr-other" }) })));
    const result = await makeRead(fetchImpl).readCase("rr-1");
    expect(result.status).toBe("missing");
    expect(result.record).toBeUndefined();
  });

  it("rejects malformed references without a request", async () => {
    const fetchImpl = vi.fn();
    for (const id of ["", "   ", "UPPER", "rr/1", "../etc"]) {
      const result = await makeRead(fetchImpl).readCase(id);
      expect(result.status).toBe("missing");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps the degraded enrichment pair to partial and rejects broken pairs", async () => {
    const partial = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ state: "partial", completeness: "partial", message: "degraded" })))).readCase("rr-1");
    expect(partial.status).toBe("partial");
    expect(partial.record?.id).toBe("rr-1");
    const broken = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ state: "partial", completeness: "complete" })))).readCase("rr-1");
    expect(broken.status).toBe("unavailable");
  });

  it("fails closed on malformed records but keeps identity mismatch as missing", async () => {
    const invalid = [
      caseEnvelope({ case: { id: "rr-1" } }),
      caseEnvelope({ case: caseRecord({ lifecycle: { ...caseRecord().lifecycle, overall_phase: "NotAPhase" } }) }),
      caseEnvelope({ case: caseRecord({ attribution: { not_recorded: "x" } }) }),
      caseEnvelope({ case: caseRecord({ spec: { ...caseRecord().spec, alert: { severity: "x" } } }) }),
      caseEnvelope({ case: caseRecord({ spec: { ...caseRecord().spec, firing_time: "not-a-date" } }) }),
    ];
    for (const body of invalid) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, body))).readCase("rr-1");
      expect(result.status).toBe("unavailable");
      expect(result.record).toBeUndefined();
    }
    // A well-formed record carrying a different id is missing, not invalid.
    const mismatch = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ case: { id: "rr-other" } })))).readCase("rr-1");
    expect(mismatch.status).toBe("missing");
  });

  it("maps 404 and 400 on detail to missing, 401/403 to forbidden", async () => {
    for (const [status, expected] of [[404, "missing"], [400, "missing"], [401, "forbidden"], [403, "forbidden"]] as const) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(status, { state: "not_found", message: "x" }))).readCase("rr-1");
      expect(result.status).toBe(expected);
      expect(result.record).toBeUndefined();
    }
  });
});

describe("UT-CONSOLE-171-103: workspace wire mapping", () => {
  it("maps a verified relationship with the session record and rr_id echo", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, workspaceEnvelope()));
    const result = await makeRead(fetchImpl).readWorkspace("rr-1");
    expect(fetchImpl).toHaveBeenCalledWith(`${INVESTIGATIONS_CASES_PATH}/rr-1/workspace`, expect.anything());
    expect(result.status).toBe("ready");
    expect(result.outcome).toBe("verified");
    expect(result.workspace).toEqual({ sessionName: "is-rr-1", phase: "Active", createdAt: observedAt });
  });

  it("withholds all session data on unverified and missing outcomes", async () => {
    for (const outcome of ["unverified", "missing"] as const) {
      const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, workspaceEnvelope({ verification: { outcome, method: "owner-reference-gvk-name-uid" }, workspace: undefined })));
      const result = await makeRead(fetchImpl).readWorkspace("rr-1");
      expect(result.status).toBe("ready");
      expect(result.outcome).toBe(outcome);
      expect(result.workspace).toBeUndefined();
    }
  });

  it("fails closed when a withheld outcome carries workspace data (AC-6)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, workspaceEnvelope({ verification: { outcome: "unverified", method: "x" } })));
    const result = await makeRead(fetchImpl).readWorkspace("rr-1");
    expect(result.status).toBe("unavailable");
    expect(result.workspace).toBeUndefined();
  });

  it("fails closed when the rr_id echo does not match the request", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, workspaceEnvelope({ rr_id: "rr-other" })));
    const result = await makeRead(fetchImpl).readWorkspace("rr-1");
    expect(result.status).toBe("missing");
    expect(result.workspace).toBeUndefined();
  });

  it("accepts workspace variants: partial state, verified without optional fields", async () => {
    const partial = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, workspaceEnvelope({ state: "partial" })))).readWorkspace("rr-1");
    expect(partial.status).toBe("partial");
    expect(partial.outcome).toBe("verified");
    const minimal = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, workspaceEnvelope({ workspace: { session_name: "is-x" } })))).readWorkspace("rr-1");
    expect(minimal.status).toBe("ready");
    expect(minimal.workspace).toEqual({ sessionName: "is-x", phase: undefined, createdAt: undefined });
  });

  it("fails closed on malformed envelopes and maps typed HTTP errors", async () => {
    const invalid = [
      workspaceEnvelope({ verification: { outcome: "maybe" } }),
      workspaceEnvelope({ workspace: { phase: "Active" } }),
      workspaceEnvelope({ rr_id: 7 }),
      { state: "success", source: "remediation-request", observed_at: observedAt, rr_id: "rr-1", verification: { outcome: "verified", method: "x" }, workspace: { session_name: "" } },
    ];
    for (const body of invalid) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, body))).readWorkspace("rr-1");
      expect(result.status).toBe("unavailable");
      expect(result.workspace).toBeUndefined();
    }
    for (const [status, expected] of [[404, "missing"], [403, "forbidden"], [401, "forbidden"]] as const) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(status, { state: "not_found" }))).readWorkspace("rr-1");
      expect(result.status).toBe(expected);
    }
  });
});

describe("UT-CONSOLE-171-104: host auth seam", () => {
  it("injects the Bearer token from the host provider", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    await createInvestigationsRead({ fetchImpl, getToken: async () => "token-1", timeoutMs: 2000 }).readList();
    expect(fetchImpl).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer token-1" }) }));
  });

  it("maps a rejecting token provider to forbidden inside the fail-closed boundary", async () => {
    const result = await createInvestigationsRead({ fetchImpl: vi.fn(), getToken: () => Promise.reject(new Error("no")), timeoutMs: 2000 }).readList();
    expect(result.status).toBe("forbidden");
  });

  it("composes the host wiring factory over the same reads", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    const service = { readList: createInvestigationsRead({ fetchImpl, timeoutMs: 2000 }).readList };
    expect((await service.readList()).status).toBe("ready");
  });
});

// #199 — UT-CONSOLE-199-INV: branch arms the #171 suite leaves unexercised.
// Each test names a control objective: fail-closed input validation on every
// wire shape (ASVS V5 — a malformed payload is rejected as unavailable, never
// rendered partially), evidence honesty (SOC2 AU — fields the server supplied
// map through exactly; the envelope state vocabulary and observation times
// are validated before any data is trusted), and honest degradation prose
// (the message reflects exactly what the transport said).
describe("UT-CONSOLE-199-INV: envelope, evidence and degradation arms", () => {
  it("#199 rejects a record body without a usable state before trusting any field", async () => {
    // A record carrying no state, and one carrying a state outside the
    // ConsoleReadState vocabulary, both fail closed before cases are read.
    const noState = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, {
      source: "remediation-request",
      observed_at: observedAt,
      completeness: "complete",
      cases: [],
      paging: { limit: 50, has_more: false },
    }))).readList();
    expect(noState.status).toBe("unavailable");
    expect(noState.rows).toBeUndefined();
    const bogusState = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ state: "bogus" })))).readList();
    expect(bogusState.status).toBe("unavailable");
    expect(bogusState.rows).toBeUndefined();
  });

  it("#199 fails closed when an empty label contradicts a page of valid rows", async () => {
    // ASVS V5: an "empty" state over a well-formed non-empty page is an
    // ambiguous body; trusting the label over the records would under-report.
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      state: "empty",
      cases: [{ id: "rr-1", name: "rr-1", namespace: "ns", alert: { signal_name: "x" } }],
    })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("unavailable");
    expect(result.rows).toBeUndefined();
  });

  it("#199 invalidates a list row whose completed_at is present but malformed", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      cases: [{ id: "rr-1", name: "rr-1", namespace: "ns", alert: { signal_name: "x" }, started_at: observedAt, completed_at: "not-a-date" }],
    })));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("unavailable");
    expect(result.rows).toBeUndefined();
  });

  it("#199 fails closed when a case record lacks a schema-required section", async () => {
    // SOC2 AU: a case missing spec, lifecycle detail or attribution is not
    // evidence — it renders unavailable, never as a partial record.
    const lifecycle = caseRecord().lifecycle;
    const attribution = caseRecord().attribution;
    const bodies: unknown[] = [
      caseEnvelope({ case: { id: "rr-1", name: "rr-1", namespace: "ns", lifecycle, attribution } }),
      caseEnvelope({ case: caseRecord({ spec: { target: {}, alert: "not-an-object" } }) }),
      caseEnvelope({ case: caseRecord({ lifecycle: undefined }) }),
      caseEnvelope({ case: caseRecord({ lifecycle: { conditions: [], completion_status: {} } }) }),
      caseEnvelope({ case: caseRecord({ lifecycle: { ...lifecycle, completion_status: undefined } }) }),
      caseEnvelope({ case: caseRecord({ attribution: undefined }) }),
    ];
    for (const body of bodies) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, body))).readCase("rr-1");
      expect(result.status).toBe("unavailable");
      expect(result.record).toBeUndefined();
    }
  });

  it("#199 invalidates a case whose lifecycle completed_at is present but malformed", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({
      case: caseRecord({ lifecycle: { ...caseRecord().lifecycle, started_at: observedAt, completed_at: "not-a-date" } }),
    })));
    const result = await makeRead(fetchImpl).readCase("rr-1");
    expect(result.status).toBe("unavailable");
    expect(result.record).toBeUndefined();
  });

  it("#199 maps every supplied optional evidence field exactly as the server sent it", async () => {
    // SOC2 AU evidence honesty: the full timeline (firing, receipt, start,
    // completion, target apiVersion) renders when the server supplies it.
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({
      case: caseRecord({
        spec: {
          ...caseRecord().spec,
          target: { kind: "Deployment", name: "api-server", namespace: "kubernaut-system", api_version: "apps/v1" },
          firing_time: observedAt,
          received_time: observedAt,
        },
        lifecycle: { ...caseRecord().lifecycle, started_at: observedAt, completed_at: observedAt },
      }),
    })));
    const result = await makeRead(fetchImpl).readCase("rr-1");
    expect(result.status).toBe("ready");
    expect(result.record?.target.apiVersion).toBe("apps/v1");
    expect(result.record?.firingTime).toBe(observedAt);
    expect(result.record?.receivedTime).toBe(observedAt);
    expect(result.record?.startedAt).toBe(observedAt);
    expect(result.record?.completedAt).toBe(observedAt);
  });

  it("#199 rejects a case body that is not a record or echoes a non-string id", async () => {
    for (const body of [caseEnvelope({ case: "not-a-record" }), caseEnvelope({ case: { id: 7 } })]) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, body))).readCase("rr-1");
      expect(result.status).toBe("unavailable");
      expect(result.record).toBeUndefined();
    }
  });

  it("#199 rejects a completeness label that contradicts the envelope state on a case read", async () => {
    const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({ state: "stale", completeness: "partial" })))).readCase("rr-1");
    expect(result.status).toBe("unavailable");
    expect(result.record).toBeUndefined();
  });

  it("#199 rejects detail envelopes whose source or observation time is dishonest", async () => {
    const foreignSource = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, {
      state: "success", observed_at: observedAt, completeness: "complete", case: caseRecord(),
    }))).readCase("rr-1");
    expect(foreignSource.status).toBe("unavailable");
    const badObservedAt = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, workspaceEnvelope({ observed_at: "not-a-date" })))).readWorkspace("rr-1");
    expect(badObservedAt.status).toBe("unavailable");
  });

  it("#199 surfaces the honest HTTP prose on unhandled case and workspace statuses", async () => {
    const serverMessageCase = await makeRead(vi.fn().mockResolvedValue(jsonResponse(503, { state: "unavailable", message: "Remediation API offline." }))).readCase("rr-1");
    expect(serverMessageCase.status).toBe("unavailable");
    expect(serverMessageCase.message).toBe("Remediation API offline.");
    const serverMessageWorkspace = await makeRead(vi.fn().mockResolvedValue(jsonResponse(503, { state: "unavailable", message: "Remediation API offline." }))).readWorkspace("rr-1");
    expect(serverMessageWorkspace.status).toBe("unavailable");
    expect(serverMessageWorkspace.message).toBe("Remediation API offline.");
    const fallbackCase = await makeRead(vi.fn().mockResolvedValue(jsonResponse(500, {}))).readCase("rr-1");
    expect(fallbackCase.status).toBe("unavailable");
    expect(fallbackCase.message).toBe("The recorded-case read returned HTTP 500.");
    const fallbackWorkspace = await makeRead(vi.fn().mockResolvedValue(jsonResponse(500, {}))).readWorkspace("rr-1");
    expect(fallbackWorkspace.status).toBe("unavailable");
    expect(fallbackWorkspace.message).toBe("The workspace-relationship read returned HTTP 500.");
  });

  it("#199 treats a hung case or workspace transport as an honest timeout", async () => {
    const hung = createInvestigationsRead({ fetchImpl: vi.fn().mockImplementation(() => new Promise<Response>(() => undefined)) as unknown as typeof fetch, timeoutMs: 5 });
    const caseTimeout = await hung.readCase("rr-1");
    expect(caseTimeout.status).toBe("unavailable");
    expect(caseTimeout.message).toContain("timed out");
    const workspaceTimeout = await hung.readWorkspace("rr-1");
    expect(workspaceTimeout.status).toBe("unavailable");
    expect(workspaceTimeout.message).toContain("timed out");
  });

  it("#199 rejects an out-of-vocabulary verification outcome even with a valid method", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, workspaceEnvelope({ verification: { outcome: "maybe", method: "owner-reference-gvk-name-uid" } })));
    const result = await makeRead(fetchImpl).readWorkspace("rr-1");
    expect(result.status).toBe("unavailable");
    expect(result.workspace).toBeUndefined();
  });

  it("#199 keeps the honest stale degradation on a verified workspace read", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, workspaceEnvelope({ state: "stale" })));
    const result = await makeRead(fetchImpl).readWorkspace("rr-1");
    expect(result.status).toBe("stale");
    expect(result.outcome).toBe("verified");
    expect(result.workspace?.sessionName).toBe("is-rr-1");
  });

  it("#199 falls back to the host's global fetch when none is injected", async () => {
    const globalFetch = vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope()));
    vi.stubGlobal("fetch", globalFetch);
    try {
      const result = await createInvestigationsRead({ timeoutMs: 2000 }).readList();
      expect(result.status).toBe("ready");
      expect(globalFetch).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("#199 fails closed when the body stalls past the deadline or the abort rejects the transport", async () => {
    const stalledBody = createInvestigationsRead({
      fetchImpl: vi.fn().mockResolvedValue({ status: 200, ok: true, json: () => new Promise(() => undefined) }) as unknown as typeof fetch,
      timeoutMs: 5,
    });
    const stalled = await stalledBody.readList();
    expect(stalled.status).toBe("unavailable");
    expect(stalled.message).toContain("timed out");

    const abortRejecting = createInvestigationsRead({
      fetchImpl: vi.fn().mockImplementation((_path: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
        (init.signal as AbortSignal).addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch,
      timeoutMs: 5,
    });
    const aborted = await abortRejecting.readList();
    expect(aborted.status).toBe("unavailable");
    expect(aborted.message).toContain("timed out");
  });
});

// #439 — UT-CONSOLE-439-INV: the investigations family folds its shape-only
// RFC3339_PATTERN onto the canonical isValidRFC3339Timestamp. Control
// objectives: validated provenance timestamps (FedRAMP AU-2/AU-3), input
// validation at the adapter gate (SI-10, OWASP ASVS V5.1), and fail-closed
// withholding on every rejection class (AC-6). Probed 2026-12-23
// (Node 26/V8): the shape-only pattern ACCEPTED hour 24, minute/second 60,
// out-of-range offsets and impossible calendars; the canonical rejects them.
describe("UT-CONSOLE-439-INV: every timestamp seam folds onto the canonical RFC3339 predicate", () => {
  const rejectedByFold = [
    "2026-12-14T24:00:00Z", // hour 24 — parse FINITE, rolled pre-fold
    "2026-12-14T24:00:00.5Z",
    "2026-12-14T10:60:00Z", // minute 60
    "2026-12-14T10:00:60Z", // second 60 (ordinary minute)
    "2026-12-14T10:00:61Z", // second 61
    "1990-12-31T23:59:60Z", // leap second
    "2026-12-14T10:00:00+25:00", // out-of-range offset
    "2026-12-14T10:00:00+99:99", // offset both-fields out of range
    "2026-12-14T10:00:00+24:00",
    "2026-12-14T10:00:00-24:00",
    "2026-12-14T10:00:00+00:60",
    "2026-02-30T00:00:00Z", // impossible calendar — parse FINITE, rolled pre-fold
    "2026-13-01T00:00:00Z",
    "2027-02-29T00:00:00Z", // non-leap Feb 29 — parse FINITE, rolled pre-fold
  ];

  it("envelope: rejects the shape-valid-but-unreal observed_at values (fail closed)", async () => {
    for (const observed_at of rejectedByFold) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ observed_at })))).readList();
      expect(result.status).toBe("unavailable");
      expect(result.rows).toBeUndefined();
    }
  });

  it("row gates: a present-but-unreal optional date invalidates the row (single validOptionalDate helper covers started_at/completed_at, operator_audit.last_modified_at, firing/received_time, lifecycle dates)", async () => {
    // AU-2/AU-3: a timeline field the canonical predicate rejects is not
    // evidence; the row fails closed, never renders partially.
    for (const bad of rejectedByFold) {
      const listBad = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
        cases: [{ id: "rr-1", name: "rr-1", namespace: "ns", alert: { signal_name: "x" }, started_at: bad }],
      })))).readList();
      expect(listBad.status).toBe("unavailable");
      expect(listBad.rows).toBeUndefined();
    }
    // The attribution and spec timeline seams share the same helper:
    const auditBad = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({
      case: caseRecord({ attribution: { ...caseRecord().attribution, operator_audit: { last_modified_by: "o", last_modified_at: "2026-12-14T24:00:00Z" } } }),
    })))).readCase("rr-1");
    expect(auditBad.status).toBe("unavailable");
    const firingBad = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({
      case: caseRecord({ spec: { ...caseRecord().spec, firing_time: "2026-12-14T10:00:60Z", received_time: "1990-12-31T23:59:60Z" } }),
    })))).readCase("rr-1");
    expect(firingBad.status).toBe("unavailable");
  });

  it("case lifecycle: unreal phase_progress time values invalidate the record", async () => {
    for (const bad of ["2026-12-14T24:00:00Z", "2026-02-30T00:00:00Z", "2026-12-14T10:00:00+25:00"]) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({
        case: caseRecord({ lifecycle: { ...caseRecord().lifecycle, phase_progress: { processing_start_time: bad } } }),
      })))).readCase("rr-1");
      expect(result.status).toBe("unavailable");
      expect(result.record).toBeUndefined();
    }
  });

  it("keeps accepting the permissive-but-real forms at every seam (family disposition, rfc3339.ts header)", async () => {
    const accepted = ["2026-12-14T10:00:00Z", "2026-12-14T10:00:00-00:00", "0000-01-01T00:00:00Z", "2028-02-29T00:00:00Z", "2026-12-05 12:00:00Z", "2026-12-05t23:59:59z"];
    for (const observed_at of accepted) {
      const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ observed_at })))).readList();
      expect(result.status).toBe("ready");
    }
    // The same forms stay valid as row timeline values.
    const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({
      cases: [{ id: "rr-1", name: "rr-1", namespace: "ns", alert: { signal_name: "x" }, started_at: "2026-12-05 12:00:00Z", completed_at: "2026-12-05t23:59:59z" }],
    })))).readList();
    expect(result.status).toBe("ready");
    // CodeRabbit #450 review (nitpick): the title claims EVERY seam — probe
    // the remaining case-record and workspace seams too (each routes through
    // the same asOptionalDate fold).
    const caseResult = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, caseEnvelope({
      case: caseRecord({
        lifecycle: {
          ...caseRecord().lifecycle,
          phase_progress: { processing_start_time: "2026-12-05 12:00:00Z" },
          conditions: [{ type: "Progressing", status: "True", reason: "Active", last_transition_time: "2026-12-05t23:59:59z" }],
        },
      }),
    })))).readCase("rr-1");
    expect(caseResult.status).toBe("ready");
    expect(caseResult.record).toBeDefined();
    const workspaceResult = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, workspaceEnvelope({
      workspace: { session_name: "is-rr-1", phase: "Active", created_at: "2026-12-05 12:00:00Z" },
    })))).readWorkspace("rr-1");
    expect(workspaceResult.status).toBe("ready");
  });

  it("still rejects the comma fraction (family-wide decision, rfc3339.ts header)", async () => {
    const result = await makeRead(vi.fn().mockResolvedValue(jsonResponse(200, listEnvelope({ observed_at: "2026-12-14T10:00:00,123Z" })))).readList();
    expect(result.status).toBe("unavailable");
  });
});

// #389 strand 1: the SERVER-vocabulary terminal predicate (plan §3.4a).
// Control objectives: AC-12 (a terminal case never auto-opens an
// investigation), AU-2/AU-3 (terminality attribution matches the server
// record).
describe("isTerminalRemediationPhase (#389 — server vocabulary, distinct from the chat-session vocabulary)", () => {
  it("marks every finished phase terminal — including the two isTerminalPhase misses (TimedOut, Skipped)", () => {
    for (const phase of ["Completed", "Failed", "TimedOut", "Skipped", "Cancelled"]) {
      expect(isTerminalRemediationPhase(phase)).toBe(true);
    }
  });

  it("keeps in-flight and cancelling phases NON-terminal; `Cancelling` is not `Cancelled`", () => {
    for (const phase of ["Pending", "Processing", "Analyzing", "AwaitingApproval", "Executing", "Verifying", "Blocked", "Cancelling"]) {
      expect(isTerminalRemediationPhase(phase)).toBe(false);
    }
  });

  it("absent phase is NOT terminal (the phase-unknown rule — the backend answers an open attempt honestly)", () => {
    expect(isTerminalRemediationPhase(undefined)).toBe(false);
    expect(isTerminalRemediationPhase(null)).toBe(false);
  });

  it("trims the workspace read's unvalidated free-text phase; chat-session vocabulary never leaks in as terminal", () => {
    expect(isTerminalRemediationPhase("  Completed  ")).toBe(true);
    expect(isTerminalRemediationPhase(" TimedOut ")).toBe(true);
    // The chat-session vocabulary (isTerminalPhase's) must not accidentally
    // qualify: `timed_out` and `complete` are NOT server phases.
    expect(isTerminalRemediationPhase("timed_out")).toBe(false);
    expect(isTerminalRemediationPhase("complete")).toBe(false);
    expect(isTerminalRemediationPhase("completed")).toBe(false);
  });
});

// #424: deadline-race losing-promise hygiene + the string-sentinel
// misclassification. Control objectives: FedRAMP AU-2/AU-3 honest-state
// surfacing, AC-12 session hygiene on late asynchronous work, ASVS
// V4/V5.1 fail-closed error handling. When the deadline wins a race, the
// losing work promise keeps running; if it later REJECTS, the rejection
// must be absorbed by a noop catch — never surface as an unhandled promise
// rejection after the read settled (#424 defect 1). The deadline sentinel
// is a unique symbol, never a string — a 200 body that IS the string
// "timeout" is an invalid response, not a deadline win (#424 defect 2).
// HONEST CELL STATUS (#424 plan §3 probe receipt): Promise.race itself
// attaches handlers to every participant, so the three late-loser cells
// PIN the no-unhandled-rejection invariant rather than discriminating the
// noop catch; the string-sentinel cell is the one genuinely RED pre-fix.
describe("UT-CONSOLE-424-005: late-loser race hygiene and the symbol sentinel (deadline wins, the loser rejects later)", () => {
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
      const result = await createInvestigationsRead({ fetchImpl: fetchImpl as typeof fetch, getToken, timeoutMs: 5 }).readList();
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("The recorded-investigations read timed out.");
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
      const result = await createInvestigationsRead({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 5 }).readList();
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("The recorded-investigations read timed out.");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      rejectTransport(new Error("network finally gone"));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a late-rejecting success body after a deadline win stays the honest timeout, never an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      let rejectBody: (reason?: unknown) => void = () => {};
      const json = vi.fn(() => new Promise((_resolve, reject) => { rejectBody = reject; }));
      const response = { status: 200, ok: true, json } as unknown as Response;
      const fetchImpl = vi.fn(() => Promise.resolve(response));
      const result = await createInvestigationsRead({ fetchImpl: fetchImpl as typeof fetch, timeoutMs: 5 }).readList();
      expect(result.status).toBe("unavailable");
      expect(result.message).toBe("The recorded-investigations read timed out.");
      expect(json).toHaveBeenCalledTimes(1);
      rejectBody(new Error("body stream finally errored"));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a 200 body that IS the string \"timeout\" is an invalid response, never a deadline win (symbol sentinel, not string)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, "timeout"));
    const result = await makeRead(fetchImpl).readList();
    expect(result.status).toBe("unavailable");
    expect(result.message).toBe("The recorded-investigations read returned an invalid response.");
  });
});
