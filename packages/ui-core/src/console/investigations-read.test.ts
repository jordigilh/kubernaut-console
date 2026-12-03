// Business-level tests for the #171 recorded-investigation read adapter.
//
// Control objectives (presentation adjuncts; the backend enforces the real
// boundary): fail-securely on every error and malformed body (OWASP ASVS
// V4.1/V14.4-adjacent), least-visibility mapping — a denied or missing read
// withholds all data and counts (FedRAMP AC-6/SOC2 CC6.1) — and no fabricated
// data: an unrecognized server phase renders verbatim, a structurally invalid
// row is excluded and named, and no alert scope or lifecycle join is inferred.

import { describe, expect, it, vi } from "vitest";
import { createInvestigationsRead } from "./investigations-read";
import type { InvestigationsLiveCall } from "./investigations-read";
import type { McpResult } from "../lib/mcp-client";

function toolResult(payload: unknown): McpResult {
  return { result: { content: [{ type: "text", text: JSON.stringify(payload) }] } };
}

function wireError(code: number, message: string): McpResult {
  return { error: { code, message } };
}

const rows = [
  { id: "rr-1", namespace: "kubernaut-system", name: "rr-1", phase: "Investigating", kind: "Deployment", target: "api-server" },
  { id: "rr-2", namespace: "kubernaut-system", name: "rr-2", phase: "", kind: "", target: "" },
  { id: "rr-3", namespace: "kubernaut-system", name: "rr-3", phase: "SomeFuturePhase", kind: null, target: null },
];

function makeRead(overrides: { call?: InvestigationsLiveCall; onAuthLost?: () => void; timeoutMs?: number } = {}) {
  const call = overrides.call ?? vi.fn().mockResolvedValue(toolResult({ remediations: rows, count: rows.length }));
  const read = createInvestigationsRead({ call, onAuthLost: overrides.onAuthLost, timeoutMs: overrides.timeoutMs });
  return { read, call };
}

describe("UT-CONSOLE-171-001: list wire mapping", () => {
  it("maps a conformant list to ready with provenance and verbatim phases", async () => {
    const { read } = makeRead();
    const result = await read.readList();
    expect(result.status).toBe("ready");
    expect(result.rows).toHaveLength(3);
    expect(result.rows?.[0]).toEqual({ id: "rr-1", namespace: "kubernaut-system", phase: "Investigating", targetKind: "Deployment", targetName: "api-server" });
    // An empty phase is preserved verbatim (not-yet-reconciled), never coerced.
    expect(result.rows?.[1]?.phase).toBe("");
    // An unrecognized-but-string phase renders verbatim as server data.
    expect(result.rows?.[2]?.phase).toBe("SomeFuturePhase");
    expect(result.rows?.[2]?.targetKind).toBeNull();
    expect(result.provenance?.source).toContain("kubernaut_list_remediations");
    expect(typeof result.provenance?.observedAt).toBe("string");
  });

  it("maps an empty list to the honest empty state, not a failure", async () => {
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(toolResult({ remediations: [], count: 0 })) });
    const result = await read.readList();
    expect(result.status).toBe("empty");
    expect(result.rows).toEqual([]);
  });

  it("excludes structurally malformed rows and names the loss as partial", async () => {
    const mixed = [
      { id: "rr-1", namespace: "ns", phase: "Investigating", kind: "Deployment", target: "api" },
      { id: "", namespace: "ns", phase: "Investigating" },
      { id: 7, namespace: "ns", phase: "Investigating" },
      { id: "rr-4", namespace: "ns", phase: 42 },
      "not-a-row",
    ];
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(toolResult({ remediations: mixed, count: 5 })) });
    const result = await read.readList();
    expect(result.status).toBe("partial");
    expect(result.rows?.map((row) => row.id)).toEqual(["rr-1"]);
    expect(result.message).toContain("4 cases were excluded");
    // The loaded count is the rendered rows; the wire count is not displayed.
    expect(result.rows).toHaveLength(1);
  });

  it("maps a minimal row with absent optional fields without coercion", async () => {
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(toolResult({ remediations: [{ id: "rr-min", phase: "Done" }], count: 1 })) });
    const result = await read.readList();
    expect(result.status).toBe("ready");
    expect(result.rows?.[0]).toEqual({ id: "rr-min", namespace: null, phase: "Done", targetKind: null, targetName: null });
  });

  it("maps empty-string optional fields to explicit nulls, never blank values", async () => {
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(toolResult({ remediations: [{ id: "rr-blank", namespace: "", phase: "", kind: "", target: "" }], count: 1 })) });
    const result = await read.readList();
    expect(result.status).toBe("ready");
    expect(result.rows?.[0]).toEqual({ id: "rr-blank", namespace: null, phase: "", targetKind: null, targetName: null });
  });

  it("maps an empty-string phase and an absent phase key to the explicit not-yet-recorded value", async () => {
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(toolResult({ remediations: [{ id: "rr-absent", namespace: "ns", phase: undefined }, { id: "rr-blank", namespace: "ns", phase: "" }], count: 2 })) });
    const result = await read.readList();
    expect(result.status).toBe("ready");
    expect(result.rows).toHaveLength(2);
    expect(result.rows?.[0]?.phase).toBe("");
    expect(result.rows?.[1]?.phase).toBe("");
  });

  it("still excludes a present non-string phase as structurally malformed", async () => {
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(toolResult({ remediations: [{ id: "rr-null-phase", namespace: "ns", phase: null }], count: 1 })) });
    const result = await read.readList();
    expect(result.status).toBe("partial");
    expect(result.message).toContain("1 case was excluded");
  });

  it("names a single excluded row in the singular", async () => {
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(toolResult({ remediations: [{ phase: "Investigating" }], count: 1 })) });
    const result = await read.readList();
    expect(result.status).toBe("partial");
    expect(result.message).toContain("1 case was excluded");
  });

  it("treats an error result without a typed code as an invalid response", async () => {
    const { read } = makeRead({ call: vi.fn().mockResolvedValue({ error: { message: "shapeless" } } as unknown as McpResult) });
    const result = await read.readList();
    expect(result.status).toBe("unavailable");
  });

  it("fails closed on a malformed envelope", async () => {
    for (const body of [toolResult({ count: 2 }), toolResult({ remediations: "no" }), { result: 42 }, { result: { content: [{ type: "text", text: "not json" }] } }]) {
      const { read } = makeRead({ call: vi.fn().mockResolvedValue(body) });
      const result = await read.readList();
      expect(result.status).toBe("unavailable");
      expect(result.rows).toBeUndefined();
    }
  });

  it("fails closed on null or non-object content entries instead of rejecting", async () => {
    for (const content of [[null], ["text"], [{ type: "text" }], [null, { type: "text", text: JSON.stringify({ remediations: [], count: 0 }) }]]) {
      const { read } = makeRead({ call: vi.fn().mockResolvedValue({ result: { content } }) });
      const result = await read.readList();
      // A null entry is skipped; a later valid entry may still supply the
      // payload, but the read never rejects.
      expect(["unavailable", "empty"]).toContain(result.status);
    }
  });

  it("fails closed when the transport throws", async () => {
    const { read } = makeRead({ call: vi.fn().mockRejectedValue(new Error("boom")) });
    const result = await read.readList();
    expect(result.status).toBe("unavailable");
  });

  it("maps a hung transport to unavailable via the deadline", async () => {
    const { read } = makeRead({ call: vi.fn().mockImplementation(() => new Promise<McpResult>(() => undefined)), timeoutMs: 5 });
    const result = await read.readList();
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain("timed out");
  });

  it("contains a transport that rejects after the deadline", async () => {
    const late = new Promise<McpResult>((_, reject) => setTimeout(() => reject(new Error("late boom")), 20));
    const { read } = makeRead({ call: vi.fn().mockReturnValue(late), timeoutMs: 5 });
    const result = await read.readList();
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain("timed out");
    // Give the late rejection time to land inside the contained catch.
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
});

describe("UT-CONSOLE-171-002: case wire mapping", () => {
  it("reads the exact requested case and passes the exact rr_id", async () => {
    const call = vi.fn().mockResolvedValue(toolResult({ id: "rr-1", namespace: "kubernaut-system", name: "rr-1", phase: "Investigating", kind: "Deployment", target: "api-server" }));
    const read = createInvestigationsRead({ call });
    const result = await read.readCase("rr-1");
    expect(call).toHaveBeenCalledWith("kubernaut_get_remediation", { rr_id: "rr-1" });
    expect(result.status).toBe("ready");
    expect(result.record?.id).toBe("rr-1");
    expect(result.record?.phase).toBe("Investigating");
  });

  it("trims the requested id and fails a blank request closed as missing without a call", async () => {
    const call = vi.fn();
    const read = createInvestigationsRead({ call });
    const result = await read.readCase("   ");
    expect(call).not.toHaveBeenCalled();
    expect(result.status).toBe("missing");
  });

  it("never falls back to another record when the body carries a different id", async () => {
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(toolResult({ id: "rr-other", namespace: "ns", name: "rr-other", phase: "Investigating" })) });
    const result = await read.readCase("rr-1");
    expect(result.status).toBe("missing");
    expect(result.record).toBeUndefined();
  });

  it("fails closed on a malformed case body", async () => {
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(toolResult({ id: "rr-1", phase: 42 })) });
    const result = await read.readCase("rr-1");
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain("invalid response");
    const unparseable = makeRead({ call: vi.fn().mockResolvedValue({ result: { content: [{ type: "text", text: "not json" }] } }) });
    const unParsed = await unparseable.read.readCase("rr-1");
    expect(unParsed.status).toBe("unavailable");
  });

  it("maps a hung case read to unavailable via the deadline", async () => {
    const { read } = makeRead({ call: vi.fn().mockImplementation(() => new Promise<McpResult>(() => undefined)), timeoutMs: 5 });
    const result = await read.readCase("rr-1");
    expect(result.status).toBe("unavailable");
    expect(result.message).toContain("timed out");
  });
});

describe("UT-CONSOLE-171-003: typed error classification (no data on denial)", () => {
  it("maps permission denied to forbidden with no rows or record", async () => {
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(wireError(-32000, "permission denied: role lacks access to kubernaut_list_remediations")) });
    const list = await read.readList();
    expect(list.status).toBe("forbidden");
    expect(list.rows).toBeUndefined();
    const record = await read.readCase("rr-1");
    expect(record.status).toBe("forbidden");
    expect(record.record).toBeUndefined();
  });

  it("maps the verified upstream 401 signal to forbidden and observes auth loss once per read", async () => {
    const onAuthLost = vi.fn();
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(wireError(401, "HTTP 401: Unauthorized")), onAuthLost });
    const list = await read.readList();
    expect(list.status).toBe("forbidden");
    expect(list.message).toContain("Authentication is required");
    expect(onAuthLost).toHaveBeenCalledTimes(1);
  });

  it("keeps -32002 as console-side parity for the same classification", async () => {
    const onAuthLost = vi.fn();
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(wireError(-32002, "authentication required")), onAuthLost });
    const list = await read.readList();
    expect(list.status).toBe("forbidden");
    expect(onAuthLost).toHaveBeenCalledTimes(1);
  });

  it("maps the verified not-found marker to missing with no data", async () => {
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(wireError(-32000, "not found: the requested resource does not exist")) });
    const result = await read.readCase("rr-gone");
    expect(result.status).toBe("missing");
    expect(result.record).toBeUndefined();
  });

  it("maps console-internal fence markers to unavailable without a ninth state", async () => {
    for (const message of ["MCP client invalidated", "MCP session superseded", "MCP authorization unavailable", "Invalid or uncorrelated MCP response", "MCP response exceeds the configured size limit"]) {
      const { read } = makeRead({ call: vi.fn().mockResolvedValue(wireError(-1, message)) });
      const list = await read.readList();
      expect(list.status).toBe("unavailable");
      expect(list.rows).toBeUndefined();
    }
  });

  it("maps every other error to unavailable with its message", async () => {
    const { read } = makeRead({ call: vi.fn().mockResolvedValue(wireError(-32000, "kubernetes cluster is not available — contact your administrator")) });
    const list = await read.readList();
    expect(list.status).toBe("unavailable");
    expect(list.message).toContain("kubernetes cluster is not available");
  });
});
