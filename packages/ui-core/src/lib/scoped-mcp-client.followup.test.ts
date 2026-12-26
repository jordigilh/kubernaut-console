// UT-CONSOLE-397-006: scoped-client parity for the #397 follow-up session
// class plumbing — initializeMeta emission and non-2xx typed-error body
// surfacing mirror McpClient (enforcement parity; the follow-up path must
// not be the only session class whose rejections surface typed).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createScopedMcpClient } from "./scoped-mcp-client";

type CapturedRequest = { body: { id?: number; method: string; params?: { _meta?: Record<string, unknown> } } };
const INITIALIZE_RESULT = { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fixture", version: "1.0.0" } };

function success(result: unknown = { value: "ok" }, id = 1) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200 });
}

function capture(_input: RequestInfo | URL, init?: RequestInit): CapturedRequest {
  return { body: JSON.parse(String(init?.body)) };
}

// OCR round-2 24d27bca: `_resetSession()` is a documented no-op and the
// `input` parameter was unused — dead setup removed.

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("UT-CONSOLE-397-006: scoped client parity — initializeMeta + non-2xx typed-error surfacing", () => {
  it("emits _meta in the initialize params when provided", async () => {
    const requests: CapturedRequest[] = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = capture(input, init);
      requests.push(request);
      return Promise.resolve(success(
        request.body.method === "initialize" ? INITIALIZE_RESULT : { value: "ok" },
        request.body.id,
      ));
    }));
    const client = createScopedMcpClient({
      authMode: "bearer",
      getToken: async () => "token",
      initializeMeta: { kubernaut_session_type: "followup", kubernaut_followup_context: { rr_id: "rr-42" } },
    });
    const result = await client.call("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    expect(result.result).toBeDefined();
    const initRequest = requests.find((request) => request.body.method === "initialize");
    expect(initRequest?.body.params?._meta).toEqual({
      kubernaut_session_type: "followup",
      kubernaut_followup_context: { rr_id: "rr-42" },
    });
  });

  it("ordinary sessions keep the initialize params _meta-free", async () => {
    const requests: CapturedRequest[] = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = capture(input, init);
      requests.push(request);
      return Promise.resolve(success(
        request.body.method === "initialize" ? INITIALIZE_RESULT : { value: "ok" },
        request.body.id,
      ));
    }));
    const client = createScopedMcpClient({ authMode: "bearer", getToken: async () => "token" });
    await client.call("kubernaut_dummy", {});
    const initRequest = requests.find((request) => request.body.method === "initialize");
    expect(initRequest?.body.params?._meta).toBeUndefined();
  });

  it("surfaces the HTTP-400 body's JSON-RPC error member (the -32600 reuse rejection), not the generic HTTP line", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = capture(input, init);
      if (request.body.method === "initialize") {
        return Promise.resolve(new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: request.body.id,
          error: {
            code: -32600,
            message: "a follow-up session already exists for this remediation (session sess-existing); dispose it first or reuse its session id",
          },
        }), { status: 400, headers: { "Content-Type": "application/json" } }));
      }
      return Promise.resolve(success({ value: "ok" }, request.body.id));
    }));
    const client = createScopedMcpClient({
      authMode: "bearer",
      getToken: async () => "token",
      initializeMeta: { kubernaut_session_type: "followup", kubernaut_followup_context: { rr_id: "rr-42" } },
    });
    const result = await client.call("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    expect(result.error).toMatchObject({ code: -32600, message: expect.stringContaining("(session sess-existing)") });
    expect(result.error?.message).not.toMatch(/^HTTP 400/);
  });

  // OCR round-4 (low): parity cells for the three new non-2xx behaviors
  // McpClient already pins — the scoped seam gained them in this change
  // and must not drift from the unscoped client's discipline.
  it("parity: a 404 with a typed body code still surfaces code 404 (session-expiry preservation)", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = capture(input, init);
      if (request.body.method === "initialize") return Promise.resolve(success(INITIALIZE_RESULT, request.body.id));
      if (request.body.method === "notifications/initialized") return Promise.resolve(new Response("{}", { status: 200 }));
      return Promise.resolve(new Response(JSON.stringify({
        jsonrpc: "2.0", id: request.body.id, error: { code: -32601, message: "session expired mid-flight" },
      }), { status: 404, headers: { "Content-Type": "application/json" } }));
    }));
    const client = createScopedMcpClient({ authMode: "bearer", getToken: async () => "token" });
    const result = await client.call("kubernaut_dummy", {});
    expect(result.error?.code).toBe(404);
    expect(result.error?.message).toBe("session expired mid-flight");
  });

  it("parity #416 c5a561: a contradictory 404 body keeps the -1 unknown outcome — no expiry rewrite, no session clear", async () => {
    // Owner ruling 2026-12-25 (docs/tests/416 plan §2): the -1 contract
    // (4981715904) must survive the 404-expiry normalization on this seam
    // too (SOC2 CC6.1 fail-closed on unclassifiable wire data).
    const methods: string[] = [];
    let toolCalls = 0;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = capture(input, init);
      methods.push(request.body.method);
      if (request.body.method === "initialize") return Promise.resolve(success(INITIALIZE_RESULT, request.body.id));
      if (request.body.method === "notifications/initialized") return Promise.resolve(new Response("{}", { status: 200 }));
      toolCalls += 1;
      if (toolCalls > 1) return Promise.resolve(success({ value: "ok" }, request.body.id));
      return Promise.resolve(new Response(JSON.stringify({
        jsonrpc: "2.0", id: request.body.id, result: {}, error: { code: -32602, message: "bad params" },
      }), { status: 404, headers: { "Content-Type": "application/json" } }));
    }));
    const client = createScopedMcpClient({ authMode: "bearer", getToken: async () => "token" });
    const result = await client.call("kubernaut_dummy", {});
    expect(result.error?.code).toBe(-1);
    expect(result.error?.message).toMatch(/result and error members both present/);
    expect(result.error?.message).not.toMatch(/^HTTP 404/);
    // The expiry-keyed reset (isExpiredSession) did not fire: the session
    // survives, so the next call skips initialize and goes straight to
    // tools/call.
    const next = await client.call("kubernaut_dummy", {});
    expect(next.result).toBeDefined();
    expect(methods.filter((method) => method === "initialize")).toHaveLength(1);
    expect(methods[methods.length - 1]).toBe("tools/call");
  });

  it("parity #416 c5a561 sweep: a poisoned marker inside a body-quoting -1 never clears the scoped session", async () => {
    // Mirrors the McpClient sweep cell: the malformed-envelope message
    // quotes untrusted body text, so an embedded expiry marker must not
    // reach isExpiredSession's MESSAGE arm (SOC2 CC6.1 fail-closed).
    const methods: string[] = [];
    let toolCalls = 0;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = capture(input, init);
      methods.push(request.body.method);
      if (request.body.method === "initialize") return Promise.resolve(success(INITIALIZE_RESULT, request.body.id));
      if (request.body.method === "notifications/initialized") return Promise.resolve(new Response("{}", { status: 200 }));
      toolCalls += 1;
      if (toolCalls > 1) return Promise.resolve(success({ value: "ok" }, request.body.id));
      return Promise.resolve(new Response(JSON.stringify({
        jsonrpc: "2.0", id: request.body.id, result: {},
        error: { code: -32602, message: "invalid during session initialization" },
      }), { status: 503, headers: { "Content-Type": "application/json" } }));
    }));
    const client = createScopedMcpClient({ authMode: "bearer", getToken: async () => "token" });
    const result = await client.call("kubernaut_dummy", {});
    expect(result.error?.code).toBe(-1);
    expect(result.error?.message).toMatch(/invalid during session initialization/);
    const next = await client.call("kubernaut_dummy", {});
    expect(next.result).toBeDefined();
    expect(methods.filter((method) => method === "initialize")).toHaveLength(1);
    expect(methods[methods.length - 1]).toBe("tools/call");
  });

  it("parity #416 plan §3: a well-formed typed body error with code -1 on a 404 also keeps -1 (value-keyed conflation, pinned)", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = capture(input, init);
      if (request.body.method === "initialize") return Promise.resolve(success(INITIALIZE_RESULT, request.body.id));
      if (request.body.method === "notifications/initialized") return Promise.resolve(new Response("{}", { status: 200 }));
      return Promise.resolve(new Response(JSON.stringify({
        jsonrpc: "2.0", id: request.body.id, error: { code: -1, message: "server-defined negative sentinel" },
      }), { status: 404, headers: { "Content-Type": "application/json" } }));
    }));
    const client = createScopedMcpClient({ authMode: "bearer", getToken: async () => "token" });
    const result = await client.call("kubernaut_dummy", {});
    expect(result.error?.code).toBe(-1);
    expect(result.error?.message).toBe("server-defined negative sentinel");
  });

  it("parity: the typed unauthenticated gate surfaces authenticationRequired (structured -32002 AND plain-text 401)", async () => {
    const respond = (status: number, body: string) =>
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const request = capture(input, init);
        if (request.body.method === "initialize") return Promise.resolve(success(INITIALIZE_RESULT, request.body.id));
        if (request.body.method === "notifications/initialized") return Promise.resolve(new Response("{}", { status: 200 }));
        return Promise.resolve(new Response(body, { status, headers: { "Content-Type": "application/json" } }));
      });
    // createScopedMcpClient binds globalThis.fetch at CREATION — stub
    // before constructing each client, not after.
    vi.stubGlobal("fetch", respond(400, JSON.stringify({
      jsonrpc: "2.0", id: 1, error: { code: -32002, message: "authentication required" },
    })));
    const typed = createScopedMcpClient({ authMode: "bearer", getToken: async () => "token" });
    const typedResult = await typed.call("kubernaut_dummy", {});
    expect(typedResult.authenticationRequired).toBe(true);

    vi.stubGlobal("fetch", respond(401, "Unauthorized"));
    const plain = createScopedMcpClient({ authMode: "bearer", getToken: async () => "token" });
    const plainResult = await plain.call("kubernaut_dummy", {});
    expect(plainResult.authenticationRequired).toBe(true);
  });

  it("parity: a stalled error body never outlives invalidate() (epoch re-check after the read)", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = capture(input, init);
      // Grounded round-11 (CR6, CodeRabbit): the stall is served on the
      // INITIALIZE call — the original cell stalled only tools/call, which
      // runs after the 300ms init wait, so invalidate() landed BEFORE the
      // error read ever started and the cell pinned nothing. Stalling the
      // initialize body puts the read in flight when invalidate lands.
      if (request.body.method === "initialize") {
        return Promise.resolve(new Response(new ReadableStream<Uint8Array>({ start() { /* never enqueue */ } }), { status: 400 }));
      }
      if (request.body.method === "notifications/initialized") return Promise.resolve(new Response("{}", { status: 200 }));
      return Promise.resolve(success({ value: "ok" }, request.body.id));
    }));
    const client = createScopedMcpClient({ authMode: "bearer", getToken: async () => "token" });
    const pending = client.call("kubernaut_dummy", {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    client.invalidate();
    const result = await pending;
    expect(result.error?.message).toBe("MCP client invalidated");
  });
});
