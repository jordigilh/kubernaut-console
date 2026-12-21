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
    await client.call("kubernait_dummy", {});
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
});
