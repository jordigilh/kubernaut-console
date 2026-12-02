import { describe, expect, it, vi } from "vitest";
import { createHttpWorkflowsReadAdapter, type WorkflowRecord } from "./workflows-read";

const record: WorkflowRecord = {
  id: "0f1e2d3c-1111-2222-3333-444455556666",
  version: "2.3.1",
  name: "Expand persistent volume claim",
  description: "Resize the bound claim",
  applicability: "StatefulSet with bound PVC",
  actionType: { name: "ExpandPersistentVolumeClaim", description: "Resize the bound claim" },
  status: "Active",
  createdAt: "2026-01-01T00:00:00Z",
  registeredAt: "2026-01-02T00:00:00Z",
};

function adapterWith(status: number, body: unknown) {
  const fetchImpl = vi.fn(async () => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch;
  return { read: createHttpWorkflowsReadAdapter({ fetchImpl }), fetchImpl };
}

describe("UT-CONSOLE-113-020: HTTP adapter maps the #2751 contract honestly", () => {
  it("reads the list envelope (items, observedAt, completeness) and sanitizes records", async () => {
    const { read } = adapterWith(200, { state: "ready", observedAt: "2026-12-01T12:00:00Z", completeness: "complete", items: [record] });
    const result = await read.list();
    expect(result).toEqual({
      status: "ready",
      provenance: { source: "Kubernaut workflow catalog read", observedAt: "2026-12-01T12:00:00Z", completeness: "complete" },
      records: [record],
    });
  });

  it("omits provenance fields the server did not supply, never invents them", async () => {
    const { read } = adapterWith(200, { state: "ready", items: [record] });
    const result = await read.list();
    if (result.status !== "ready") throw new Error("expected ready");
    // Honest provenance: absent observedAt/completeness stay absent.
    expect(result.provenance).toEqual({ source: "Kubernaut workflow catalog read" });
    const malformed = await adapterWith(200, { state: "ready", observedAt: 42, completeness: {}, items: [record] }).read.list();
    if (malformed.status !== "ready") throw new Error("expected ready");
    expect(malformed.provenance).toEqual({ source: "Kubernaut workflow catalog read" });
  });

  it("marks a server-declared partial page as partial and an empty page as empty", async () => {
    const partial = await adapterWith(200, { state: "partial", observedAt: "t", items: [record] }).read.list();
    expect(partial.status).toBe("partial");
    // The wire carries partial completeness in provenance.completeness, never
    // in state (kubernaut#2752).
    const partialByCompleteness = await adapterWith(200, { state: "ready", observedAt: "t", completeness: "partial", items: [record] }).read.list();
    expect(partialByCompleteness.status).toBe("partial");
    if (partialByCompleteness.status === "partial") expect(partialByCompleteness.provenance.completeness).toBe("partial");
    const empty = await adapterWith(200, { state: "ready", observedAt: "t", items: [] }).read.list();
    expect(empty.status).toBe("empty");
    expect(empty.records).toEqual([]);
  });

  it("reads the detail envelope and echoes only the exact requested id+version", async () => {
    const { read } = adapterWith(200, { state: "ready", observedAt: "2026-12-01T12:00:00Z", workflow: record });
    const ok = await read.get(record.id, "2.3.1");
    expect(ok.status).toBe("ready");
    if (ok.status === "ready") expect(ok.record).toEqual(record);
    // A response for a different version than requested is missing, never substituted.
    const mismatched = await read.get(record.id, "9.9.9");
    expect(mismatched).toMatchObject({ status: "missing" });
  });

  it.each([
    [401, "forbidden", "forbidden"], [403, "forbidden", "forbidden"], [404, "missing", "missing"], [400, "unavailable", "missing"], [429, "unavailable", "unavailable"], [500, "unavailable", "unavailable"], [503, "unavailable", "unavailable"],
  ] as const)("maps HTTP %i to list=%s detail=%s (kubernaut#2752 taxonomy)", async (http, listExpected, detailExpected) => {
    const list = await adapterWith(http, {}).read.list();
    const detail = await adapterWith(http, {}).read.get("wf", "1.0.0");
    expect(list.status).toBe(listExpected);
    expect(detail.status).toBe(detailExpected);
  });

  it("fails closed on network errors, non-JSON bodies and contract mismatches", async () => {
    const networkError = vi.fn(async () => { throw new TypeError("offline"); }) as unknown as typeof fetch;
    expect((await createHttpWorkflowsReadAdapter({ fetchImpl: networkError }).list()).status).toBe("unavailable");
    const notJson = vi.fn(async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    expect((await createHttpWorkflowsReadAdapter({ fetchImpl: notJson }).list()).status).toBe("unavailable");
    for (const body of [{}, { items: {} }, { items: [{ id: "x" }] }, { items: [{ ...record, status: "NotInTheEnum" }] }, { items: [{ ...record, actionType: "not-an-object" }] }, { items: [{ ...record, actionType: { name: "" } }] }, { items: [{ ...record, actionType: { name: "x", description: 5 } }] }, { workflow: record }]) {
      const result = await adapterWith(200, body).read.list();
      expect(result.status).toBe("unavailable");
    }
    expect((await adapterWith(200, { workflow: { ...record, version: "other" } }).read.get(record.id, record.version)).status).toBe("missing");
  });

  it("treats a null actionType as absent, never as a mismatch", async () => {
    const { read } = adapterWith(200, { state: "ready", items: [{ ...record, actionType: null }] });
    const result = await read.list();
    if (result.status !== "ready") throw new Error("expected ready");
    expect(result.records[0].actionType).toBeUndefined();
  });

  it("sends exact-version detail requests with encoded references and same-origin credentials", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ state: "ready", workflow: record }), { status: 200 })) as unknown as typeof fetch;
    await createHttpWorkflowsReadAdapter({ fetchImpl }).get("wf/odd id", "1.0.0");
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/v1/console/workflows/wf%2Fodd%20id?version=1.0.0",
      expect.objectContaining({ credentials: "same-origin", headers: expect.objectContaining({ Accept: "application/json" }) }),
    );
  });
});
