// Business-level tests for the generated console client seam (console#313).
//
// Control objectives:
// - SI-10 (input validation, ratified D2): the generated client builds query
//   strings where absent is absent — an omitted parameter never appears and
//   never appears empty; a caller-supplied value is encoded intact. A
//   supplied-but-empty value on the wire is a server-side 400, so the seam
//   must not silently introduce one.
// - AU-3 (request correlation): a non-ok body (including the 503 fallback
//   ConsoleStateEnvelope) is observable to adapters with request_id intact,
//   without re-reading a consumed body.
// - OWASP ASVS 5.4/14.5-style seam fidelity: the injected FetchFn sees the
//   same (url, init) contract the hand-rolled adapters used — canonical
//   header casing, credentials/cache/signal passthrough, no hidden body
//   consumption of a 200 response (strict validation stays possible).
// - DD-API-001: paths are generated literals from the pinned spec.

import { describe, expect, it, vi } from "vitest";
import { createConsoleApiClient, consoleApiGet } from "./client";
import type { FetchFn } from "../../providers/config";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("UT-CONSOLE-313-001: generated-client transport seam fidelity", () => {
  it("passes the generated path plus init through to the injected FetchFn verbatim", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(jsonResponse(200, { ok: true }))) as unknown as FetchFn;
    const client = createConsoleApiClient({ fetchImpl });
    const controller = new AbortController();
    await consoleApiGet(client, "/api/v1/console/policies/context", {
      headers: { Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/console/policies/context");
    // Canonical casing survives the generated client's internal Headers
    // merge (the adapter factories spread init.headers as a plain record).
    expect(init.headers).toEqual({ Accept: "application/json" });
    expect(init.credentials).toBe("same-origin");
    expect(init.cache).toBe("no-store");
    expect(init.signal).toBe(controller.signal);
    expect(init.method).toBe("GET");
  });

  it("prefixes the client baseUrl without touching the relative default", async () => {
    for (const [baseUrl, expected] of [["", "/api/v1/console/clusters"], ["/proxy", "/proxy/api/v1/console/clusters"], ["https://af.example", "https://af.example/api/v1/console/clusters"]] as const) {
      const fetchImpl = vi.fn(() => Promise.resolve(jsonResponse(200, {}))) as unknown as FetchFn;
      const client = createConsoleApiClient({ fetchImpl, baseUrl });
      await consoleApiGet(client, "/api/v1/console/clusters", {});
      expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(expected);
    }
  });

  it("encodes path parameters (detail id) the way the contract routes expect", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(jsonResponse(200, {}))) as unknown as FetchFn;
    const client = createConsoleApiClient({ fetchImpl });
    await consoleApiGet(client, "/api/v1/console/workflows/{workflowId}", {
      params: { path: { workflowId: "wf/odd id" } },
    });
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe("/api/v1/console/workflows/wf%2Fodd%20id");
  });
});

describe("UT-CONSOLE-313-002: SI-10 query parameter presence semantics (ratified D2)", () => {
  it("omits absent query keys entirely — absent means absent, never an empty value", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(jsonResponse(200, {}))) as unknown as FetchFn;
    const client = createConsoleApiClient({ fetchImpl });
    // Everything absent: the URL carries no query string at all.
    await consoleApiGet(client, "/api/v1/console/remediation-cases", { params: { query: { cursor: undefined } } });
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe("/api/v1/console/remediation-cases");
    // Mixed presence: only the supplied keys appear, in the supplied order.
    await consoleApiGet(client, "/api/v1/console/inventory/managed-resources", { params: { query: { cluster_id: "c-1", cursor: undefined, limit: 50 } } });
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[1][0]).toBe("/api/v1/console/inventory/managed-resources?cluster_id=c-1&limit=50");
  });

  it("encodes supplied values intact (no silent decoding of reserved characters)", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(jsonResponse(200, {}))) as unknown as FetchFn;
    const client = createConsoleApiClient({ fetchImpl });
    await consoleApiGet(client, "/api/v1/console/policies/scope", { params: { query: { cursor: "v1:12" } } });
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe("/api/v1/console/policies/scope?cursor=v1%3A12");
  });

  it("pins the generated serializer's percent-encoding of spaces (accepted delta from the URLSearchParams era)", async () => {
    // The hand-rolled adapters built queries with URLSearchParams (space ->
    // '+'); the generated client's serializer percent-encodes reserved
    // characters per RFC 3986 (space -> %20). Both decode identically on
    // standard servers; this pins the new wire form deliberately so the
    // encoder change is a documented contract, not drift.
    const fetchImpl = vi.fn(() => Promise.resolve(jsonResponse(200, {}))) as unknown as FetchFn;
    const client = createConsoleApiClient({ fetchImpl });
    await consoleApiGet(client, "/api/v1/console/policies/scope", { params: { query: { cursor: "v1 42" } } });
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe("/api/v1/console/policies/scope?cursor=v1%2042");
  });
});

describe("UT-CONSOLE-313-003: AU-3 error-body correlation and strict-read preservation", () => {
  it("surfaces a parsed non-ok body (503 fallback envelope with request_id) without re-reading the consumed response", async () => {
    const envelope = { state: "unavailable", request_id: "req-77", message: "projection unavailable" };
    const fetchImpl = vi.fn(() => Promise.resolve(jsonResponse(503, envelope))) as unknown as FetchFn;
    const client = createConsoleApiClient({ fetchImpl });
    const read = await consoleApiGet(client, "/api/v1/console/policies/context", {});
    expect(read.response.status).toBe(503);
    expect(read.errorBody).toEqual(envelope);
    expect((read.errorBody as { request_id?: string }).request_id).toBe("req-77");
  });

  it("keeps an ok body unread so the adapter's strict validation and deadline race stay in charge", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(jsonResponse(200, { state: "success" }))) as unknown as FetchFn;
    const client = createConsoleApiClient({ fetchImpl });
    const read = await consoleApiGet(client, "/api/v1/console/policies/context", {});
    expect(read.errorBody).toBeUndefined();
    // The adapter still owns the body: json() works on the returned Response.
    await expect(read.response.json()).resolves.toEqual({ state: "success" });
  });

  it("treats a non-JSON error body as raw text, never fabricating a message", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(new Response("<html>bad gateway", { status: 502 }))) as unknown as FetchFn;
    const client = createConsoleApiClient({ fetchImpl });
    const read = await consoleApiGet(client, "/api/v1/console/policies/context", {});
    expect(typeof read.errorBody === "string" || read.errorBody === undefined).toBe(true);
  });

  it("keeps a non-ok status mappable when the native error-body read rejects (real Response)", async () => {
    // AU-3/AC-6 regression: a real Response whose body read fails mid-flight
    // must not reject the whole client call — the adapters map by status with
    // their honest fallback message, exactly as in the hand-rolled era.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("body read failed"));
      },
    });
    const httpAdapterRead = new Response(body, { status: 403, headers: { "Content-Type": "application/json" } });
    const fetchImpl = vi.fn(() => Promise.resolve(httpAdapterRead)) as unknown as FetchFn;
    const client = createConsoleApiClient({ fetchImpl });
    const read = await consoleApiGet(client, "/api/v1/console/policies/context", {});
    expect(read.response.status).toBe(403);
    // The unreadable body degrades to the empty raw text, never a throw.
    expect(read.errorBody).toBe("");
  });
});

describe("IT-CONSOLE-313-004: FetchFn double compatibility (seam contract regression guard)", () => {
  it("works with a minimal json-only Response double lacking headers/ok/text", async () => {
    const double = { status: 403, json: async () => ({ state: "forbidden", message: "denied" }) } as unknown as Response;
    const fetchImpl = vi.fn(() => Promise.resolve(double)) as unknown as FetchFn;
    const client = createConsoleApiClient({ fetchImpl });
    const read = await consoleApiGet(client, "/api/v1/console/clusters", {});
    expect(read.response.status).toBe(403);
    // The json-only double's body stays observable through the error path.
    expect(read.errorBody).toEqual({ state: "forbidden", message: "denied" });
  });
});
