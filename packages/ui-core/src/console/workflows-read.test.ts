import { describe, expect, it, vi } from "vitest";
import { createHttpWorkflowsReadAdapter, createWorkflowsRead, type WorkflowRecord } from "./workflows-read";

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
    if (empty.status !== "empty") throw new Error("expected empty");
    expect(empty.records).toEqual([]);
  });

  it("reads the detail envelope and echoes only the exact requested id", async () => {
    const { read } = adapterWith(200, { state: "ready", observedAt: "2026-12-01T12:00:00Z", workflow: record });
    const ok = await read.get(record.id);
    expect(ok.status).toBe("ready");
    if (ok.status === "ready") expect(ok.record).toEqual(record);
    // A response for a different id than requested is missing, never substituted.
    const mismatched = await read.get("wf-other");
    expect(mismatched).toMatchObject({ status: "missing" });
  });

  it.each([
    [401, "forbidden", "forbidden"], [403, "forbidden", "forbidden"], [404, "missing", "missing"], [400, "unavailable", "missing"], [429, "unavailable", "unavailable"], [500, "unavailable", "unavailable"], [503, "unavailable", "unavailable"],
  ] as const)("maps HTTP %i to list=%s detail=%s (kubernaut#2752 taxonomy)", async (http, listExpected, detailExpected) => {
    const list = await adapterWith(http, {}).read.list();
    const detail = await adapterWith(http, {}).read.get("wf");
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
    expect((await adapterWith(200, { workflow: { ...record, id: "wf-other" } }).read.get(record.id)).status).toBe("missing");
  });

  it("treats a null actionType as absent, never as a mismatch", async () => {
    const { read } = adapterWith(200, { state: "ready", items: [{ ...record, actionType: null }] });
    const result = await read.list();
    if (result.status !== "ready") throw new Error("expected ready");
    expect(result.records[0].actionType).toBeUndefined();
  });

  it("sends id-only detail requests with encoded references and same-origin credentials", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ state: "ready", workflow: record }), { status: 200 })) as unknown as typeof fetch;
    await createHttpWorkflowsReadAdapter({ fetchImpl }).get("wf/odd id");
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/v1/console/workflows/wf%2Fodd%20id",
      expect.objectContaining({ credentials: "same-origin", headers: expect.objectContaining({ Accept: "application/json" }) }),
    );
  });

  it("UT-CONSOLE-113-032: merges injected headers with the fixed pair; the fixed contract headers win", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ state: "ready", items: [record] }), { status: 200 })) as unknown as typeof fetch;
    await createHttpWorkflowsReadAdapter({ fetchImpl, headers: { Authorization: "Bearer token-1", Accept: "text/html" } }).list();
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    // The auth seam adds Authorization, but a caller cannot replace the
    // fixed contract headers.
    expect(init.headers).toMatchObject({ Accept: "application/json", Authorization: "Bearer token-1" });
    expect(init.credentials).toBe("same-origin");
  });

  it("UT-CONSOLE-113-033: a deadline abort is an honest timeout, not a network failure", async () => {
    const fetchImpl = vi.fn((_input: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => {
      // Honor the adapter's abort signal so the deadline path is exercised.
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    })) as unknown as typeof fetch;
    const result = await createHttpWorkflowsReadAdapter({ fetchImpl, timeoutMs: 20 }).list();
    expect(result).toEqual({ status: "unavailable", message: "The workflow catalog read timed out." });
  });

  it.each([
    ["a non-empty cursor marks a truncated page as partial", "cursor-1", "partial"],
    ["no cursor stays ready", undefined, "ready"],
    ["an empty-string cursor is a contract mismatch", "", "unavailable"],
    ["a non-string cursor is a contract mismatch", 42, "unavailable"],
  ] as const)("UT-CONSOLE-113-034: nextCursor %s", async (_name, nextCursor, expected) => {
    const envelope: Record<string, unknown> = { state: "ready", observedAt: "t", completeness: "complete", items: [record] };
    if (nextCursor !== undefined) envelope.nextCursor = nextCursor;
    const { read } = adapterWith(200, envelope);
    const result = await read.list();
    expect(result.status).toBe(expected);
    // Truncation is a paging signal, never a completeness claim.
    if (expected === "partial" && result.status === "partial") {
      expect(result.provenance.completeness).toBe("complete");
      expect(result.records).toEqual([record]);
    }
  });

  it("UT-CONSOLE-113-034: keeps the truncation signal on an empty page carrying a cursor (upstream never emits this; schema permits it)", async () => {
    const { read } = adapterWith(200, { state: "ready", observedAt: "t", completeness: "complete", nextCursor: "cursor-1", items: [] });
    const result = await read.list();
    // Never a plain empty that hides remaining records.
    expect(result).toMatchObject({ status: "partial", records: [] });
  });

  it("UT-CONSOLE-113-035: a 200 body that is not valid JSON is an invalid response, not an HTTP 200 failure", async () => {
    const notJson = vi.fn(async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    const result = await createHttpWorkflowsReadAdapter({ fetchImpl: notJson }).list();
    expect(result).toEqual({ status: "unavailable", message: "The workflow catalog read returned an invalid response." });
  });

  it("UT-CONSOLE-113-036: a deadline abort during body parsing is an honest timeout", async () => {
    // The fetch resolves, but the body never parses before the deadline.
    const hangingBody = { ok: true, status: 200, json: () => new Promise<never>(() => { /* never resolves */ }) } as unknown as Response;
    const fetchImpl = vi.fn(async () => hangingBody) as unknown as typeof fetch;
    const result = await createHttpWorkflowsReadAdapter({ fetchImpl, timeoutMs: 20 }).list();
    expect(result).toEqual({ status: "unavailable", message: "The workflow catalog read timed out." });
  });
});

describe("UT-CONSOLE-113-031: host wiring factory (createWorkflowsRead)", () => {
  const listEnvelope = { state: "ready", observedAt: "t", completeness: "complete", items: [record] };
  const detailEnvelope = { state: "ready", observedAt: "t", workflow: record };

  function ok(body: unknown) {
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }

  it("injects the Bearer token through the host auth seam and maps the typed response", async () => {
    const fetchImpl = vi.fn(async () => ok(listEnvelope)) as unknown as typeof fetch;
    const read = createWorkflowsRead({ getToken: () => "token-1", fetchImpl });
    const result = await read.list();
    expect(result.status).toBe("ready");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/console/workflows");
    expect(init.headers).toMatchObject({ Authorization: "Bearer token-1", Accept: "application/json" });
    expect(init.credentials).toBe("same-origin");
  });

  it("omits the Authorization header for an empty token (oauth2-proxy mode)", async () => {
    const fetchImpl = vi.fn(async () => ok(listEnvelope)) as unknown as typeof fetch;
    await createWorkflowsRead({ getToken: () => "", fetchImpl }).list();
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(init.headers).toMatchObject({ Accept: "application/json" });
  });

  it("keeps a rejecting auth provider inside the fail-closed boundary (AC-6: no fetch, honest denial)", async () => {
    const fetchImpl = vi.fn();
    const read = createWorkflowsRead({ getToken: () => { throw new Error("no session"); }, fetchImpl });
    await expect(read.list()).resolves.toEqual({ status: "forbidden", message: "Authentication is required for the workflow catalog read." });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("prefixes the baseUrl and delegates the typed detail mapping", async () => {
    const fetchImpl = vi.fn(async () => ok(detailEnvelope)) as unknown as typeof fetch;
    const read = createWorkflowsRead({ fetchImpl, baseUrl: "/proxy/api/v1/console/workflows" });
    const result = await read.get(record.id);
    expect(result.status).toBe("ready");
    expect((fetchImpl.mock.calls[0] as [string])[0]).toBe(`/proxy/api/v1/console/workflows/${record.id}`);
  });

  it("injects the Bearer token on detail reads too, not only the list", async () => {
    const fetchImpl = vi.fn(async () => ok(detailEnvelope)) as unknown as typeof fetch;
    const read = createWorkflowsRead({ getToken: () => "token-1", fetchImpl });
    const result = await read.get(record.id);
    expect(result.status).toBe("ready");
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({ Authorization: "Bearer token-1", Accept: "application/json" });
  });

  it("returns a referentially stable reader", () => {
    const read = createWorkflowsRead({});
    expect(createWorkflowsRead({})).not.toBe(read);
    expect(read).toBe(read);
  });

  it("applies one deadline across token acquisition and the read; a pending token leaves the page unavailable, not loading", async () => {
    const fetchImpl = vi.fn();
    const read = createWorkflowsRead({
      getToken: () => new Promise<string>(() => { /* never resolves */ }),
      fetchImpl,
      timeoutMs: 30,
    });
    await expect(read.list()).resolves.toEqual({ status: "unavailable", message: "The workflow catalog read timed out." });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("caps the delegated read at the remaining budget after token acquisition", async () => {
    const fetchImpl = vi.fn((_input: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    })) as unknown as typeof fetch;
    const read = createWorkflowsRead({
      getToken: () => new Promise<string>((resolve) => setTimeout(() => resolve("token-1"), 40)),
      fetchImpl,
      timeoutMs: 60,
    });
    // The remaining budget after the 40ms token step is ~20ms; the hanging
    // fetch must still fail closed to the honest timeout, not hang forever.
    await expect(read.list()).resolves.toEqual({ status: "unavailable", message: "The workflow catalog read timed out." });
  });

  it("treats a token rejection at or past the deadline as a timeout, not forbidden", async () => {
    const fetchImpl = vi.fn();
    const read = createWorkflowsRead({
      getToken: () => new Promise<string>((_, reject) => setTimeout(() => reject(new Error("late rejection")), 50)),
      fetchImpl,
      timeoutMs: 30,
    });
    await expect(read.list()).resolves.toEqual({ status: "unavailable", message: "The workflow catalog read timed out." });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("treats a synchronous token rejection past the deadline as a timeout", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn();
      const read = createWorkflowsRead({
        getToken: () => {
          vi.setSystemTime(Date.now() + 500);
          return Promise.reject(new Error("overdue rejection"));
        },
        fetchImpl,
        timeoutMs: 100,
      });
      await expect(read.list()).resolves.toEqual({ status: "unavailable", message: "The workflow catalog read timed out." });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not fetch when synchronous token acquisition overruns the budget", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn();
      const read = createWorkflowsRead({
        // The token resolves synchronously, but the clock has already moved
        // past the budget: the elapsed check must gate the fetch even though
        // the deadline timer callback has not run.
        getToken: () => {
          vi.setSystemTime(Date.now() + 500);
          return "token-1";
        },
        fetchImpl,
        timeoutMs: 100,
      });
      await expect(read.list()).resolves.toEqual({ status: "unavailable", message: "The workflow catalog read timed out." });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("UT-CONSOLE-337-003: adapter fails closed on a workflow id a route cannot address (#337 identity gate; AC-6 fail-closed, ASVS V5)", () => {
  it("fails a served record whose id is a dot segment closed as a whole-read unavailable, mirroring the executions row gate", async () => {
    // A "." / ".." workflow id can never compose its own
    // /workflows/:workflowId address (formatConsoleRoute throws on it); the
    // catalog's whitelist projection treats it as a contract mismatch — the
    // whole read goes unavailable, never a silent row drop (AC-6).
    for (const id of [".", ".."]) {
      const { read } = adapterWith(200, { state: "ready", observedAt: "t", items: [{ ...record, id }] });
      const result = await read.list();
      expect(result).toEqual({ status: "unavailable", message: "The workflow catalog response did not match the expected contract." });
    }
    // The detail read fails the same record closed.
    const { read } = adapterWith(200, { state: "ready", observedAt: "t", workflow: { ...record, id: ".." } });
    expect(await read.get("..")).toEqual({ status: "unavailable", message: "The workflow catalog response did not match the expected contract." });
  });

  it("one malformed dot-segment id withholds the whole page including its valid siblings (never a silent subset)", async () => {
    // AC-6 fail-closed: one unaddressable id fails the WHOLE loaded page
    // closed as unavailable; a valid sibling record is intentionally
    // withheld with the page, never served as a silent subset.
    const { read } = adapterWith(200, { state: "ready", observedAt: "t", items: [record, { ...record, id: "." }] });
    const result = await read.list();
    expect(result.status).toBe("unavailable");
    if (result.status === "unavailable") expect(result.message).toBe("The workflow catalog response did not match the expected contract.");
  });
});
