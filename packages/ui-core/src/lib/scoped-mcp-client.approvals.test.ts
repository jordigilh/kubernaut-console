import { createScopedMcpClient } from "./scoped-mcp-client";
import type { McpResult } from "./mcp-client";

type RpcRequest = { id?: number; method: string; params?: { name: string; arguments?: Record<string, unknown> } };
const INITIALIZE_RESULT = { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fixture", version: "1.0.0" } };

function read(init?: RequestInit): RpcRequest {
  return JSON.parse(String(init?.body));
}

function responseFor(body: RpcRequest, extraHeaders: Record<string, string> = {}) {
  const result = body.method === "initialize" ? INITIALIZE_RESULT : { ok: true };
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { headers: extraHeaders });
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("scoped client approvals extensions (#163)", () => {
  it("passes boolean tool arguments verbatim (include_parent_evidence)", async () => {
    let observed: Record<string, unknown> | undefined;
    const fetchFn = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const body = read(init);
      if (body.method === "tools/call") observed = body.params?.arguments;
      return Promise.resolve(responseFor(body));
    });
    const pending = createScopedMcpClient({ authMode: "proxy", fetchFn }).call("kubernaut_get_approval_request", {
      name: "rar-1",
      include_parent_evidence: true,
    });
    await vi.runAllTimersAsync();
    expect((await pending).error).toBeUndefined();
    expect(observed).toEqual({ name: "rar-1", include_parent_evidence: true });
  });

  it("fails client-initiated requests when the required incarnation header is missing (null fence)", async () => {
    const onBackendIncarnation = vi.fn();
    const fetchFn = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const body = read(init);
      // Every response lacks x-kubernaut-backend-incarnation.
      return Promise.resolve(responseFor(body));
    });
    const client = createScopedMcpClient({ authMode: "proxy", fetchFn, requireBackendIncarnation: true, onBackendIncarnation });
    const pending = client.call("kubernaut_list_approval_requests", {});
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.error?.message).toContain("incarnation");
    expect(onBackendIncarnation).toHaveBeenCalledWith(null);
  });

  it("fails the request on a differing valid incarnation and reports the change", async () => {
    const onBackendIncarnation = vi.fn();
    let toolsCalls = 0;
    const fetchFn = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const body = read(init);
      const incarnation = body.method === "tools/call" && ++toolsCalls > 1 ? "incarnation-2" : "incarnation-1";
      return Promise.resolve(responseFor(body, { "x-kubernaut-backend-incarnation": incarnation }));
    });
    const client = createScopedMcpClient({ authMode: "proxy", fetchFn, requireBackendIncarnation: true, onBackendIncarnation });
    const first = client.call("kubernaut_list_approval_requests", {});
    await vi.runAllTimersAsync();
    expect((await first).error).toBeUndefined();

    const second = client.call("kubernaut_list_approval_requests", {});
    await vi.runAllTimersAsync();
    const result = await second;
    expect(result.error?.message).toContain("superseded backend incarnation");
    expect(onBackendIncarnation).toHaveBeenLastCalledWith("incarnation-2");
  });

  it("proceeds when the incarnation is stable and reports the first observation (seeding)", async () => {
    const onBackendIncarnation = vi.fn();
    const fetchFn = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const body = read(init);
      return Promise.resolve(responseFor(body, { "x-kubernaut-backend-incarnation": "incarnation-1" }));
    });
    const client = createScopedMcpClient({ authMode: "proxy", fetchFn, requireBackendIncarnation: true, onBackendIncarnation });
    const first = client.call("kubernaut_list_approval_requests", {});
    await vi.runAllTimersAsync();
    expect((await first).error).toBeUndefined();
    const second = client.call("kubernaut_get_approval_request", { name: "rar-1" });
    await vi.runAllTimersAsync();
    expect((await second).error).toBeUndefined();
    expect(onBackendIncarnation).toHaveBeenCalledWith("incarnation-1");
  });

  it("reports genuine reply-dispatch failures on the channel without failing the enclosing read", async () => {
    const dispatchErrors: Array<{ error: NonNullable<McpResult["error"]>; info: { requestId: string | number; enclosingRequestId: number } }> = [];
    const fetchFn = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const body = read(init);
      if (body.method === "initialize" || body.method === "notifications/initialized") {
        return Promise.resolve(responseFor(body, { "x-kubernaut-backend-incarnation": "incarnation-1" }));
      }
      // The tools/call response embeds a server request whose reply POST fails with 401.
      const serverRequest = { jsonrpc: "2.0", id: "srv-1", method: "ping" };
      const response = { jsonrpc: "2.0", id: body.id, result: { ok: true } };
      return Promise.resolve(new Response(`data: ${JSON.stringify(serverRequest)}\n\ndata: ${JSON.stringify(response)}\n\n`, {
        headers: { "Content-Type": "text/event-stream", "x-kubernaut-backend-incarnation": "incarnation-1" },
      })).then(async (res) => {
        // Replace fetch for the reply dispatch: the first tools/call response
        // streams the server request; the reply POST (a second fetch call)
        // must return 401 while the read itself succeeds.
        return res;
      });
    });
    // The reply dispatch is the next fetch invocation after the SSE response.
    let toolsCallSeen = false;
    const wrappedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = read(init) as { id?: number | string; method?: string };
      const isReplyDispatch = body.method === undefined && body.id === "srv-1";
      if (body.method === "tools/call" && !toolsCallSeen) {
        toolsCallSeen = true;
        return fetchFn(input, init);
      }
      if (isReplyDispatch) {
        return new Response("denied", { status: 401, statusText: "Unauthorized" });
      }
      return fetchFn(input, init);
    });
    const client = createScopedMcpClient({
      authMode: "proxy",
      fetchFn: wrappedFetch,
      onBackendIncarnation: () => {},
      onServerDispatchError: (error: { code: number; message: string } | undefined, info) => dispatchErrors.push({ error: error ?? { code: -1, message: "unknown" }, info }),
    });
    const pending = client.call("kubernaut_list_approval_requests", {});
    await vi.runAllTimersAsync();
    const result = await pending;
    // The enclosing read succeeds despite the failed reply dispatch.
    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({ ok: true });
    // The channel carried the genuine 401 with both request ids.
    expect(dispatchErrors).toHaveLength(1);
    expect(dispatchErrors[0].error?.code).toBe(401);
    expect(dispatchErrors[0].info.requestId).toBe("srv-1");
    expect(typeof dispatchErrors[0].info.enclosingRequestId).toBe("number");
  });
});
