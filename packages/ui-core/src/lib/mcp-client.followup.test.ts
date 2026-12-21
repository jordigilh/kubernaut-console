// #397 — follow-up session class plumbing on the MCP client
// (kubernaut#2884 consumption, BR-INTERACTIVE-012).
//
// The follow-up session class is selected at initialize via
// params._meta (kubernaut_session_type: "followup" +
// kubernaut_followup_context.rr_id); typed initialize rejections —
// including the -32600 reuse rejection carrying the existing session id
// — arrive as HTTP-400 bodies whose JSON-RPC error member must surface
// (mcp_followup.go:764-776). Control objectives: AC-4 (session-to-rr
// binding), AC-6 (typed refusal honesty), SI-10 (validation surfacing).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { McpClient, parseFollowupReuseRejection, type McpResult } from "./mcp-client";

const INITIALIZE_RESULT = {
  protocolVersion: "2025-03-26",
  capabilities: {},
  serverInfo: { name: "kubernaut-af", version: "1.0.0" },
};

function successResponse(body: unknown, sessionId?: string) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json", ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
  });
}

function toolCallResponse(text: string) {
  return successResponse({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
}

/** kubernaut mcp_followup.go:764-776 — the typed reuse rejection. */
function reuseRejectionResponse(sessionId: string) {
  return new Response(JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    error: {
      code: -32600,
      message: `a follow-up session already exists for this remediation (session ${sessionId}); dispose it first or reuse its session id`,
    },
  }), { status: 400, headers: { "Content-Type": "application/json" } });
}

function typedRejectionResponse(code: string) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: code } }), {
    status: 400,
    headers: { "Content-Type": "application/json" },
  });
}

describe("UT-CONSOLE-397-001: initialize emits _meta exactly when initializeMeta is provided", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  it("emits the follow-up session type and rr_id in params._meta (AC-4 session-to-rr binding)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(successResponse({ jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT }, "sess-followup"));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const client = new McpClient({
      initializeMeta: { kubernaut_session_type: "followup", kubernaut_followup_context: { rr_id: "rr-42" } },
    });
    await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "what changed?" });
    const initBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { params?: { _meta?: Record<string, unknown> } };
    expect(initBody.params?._meta).toEqual({
      kubernaut_session_type: "followup",
      kubernaut_followup_context: { rr_id: "rr-42" },
    });
  });

  it("ordinary sessions keep the initialize params _meta-free (no class leakage)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(successResponse({ jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT }, "sess-plain"));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const client = new McpClient();
    await client.callTool("kubernait_dummy", {});
    const initBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { params?: { _meta?: unknown } };
    expect(initBody.params?._meta).toBeUndefined();
  });
});

describe("UT-CONSOLE-397-002: typed reuse rejection — body surfacing, adopt-and-continue, expiry reset", () => {
  const originalFetch = globalThis.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => { fetchMock = vi.fn(); globalThis.fetch = fetchMock as unknown as typeof fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  it("a contradictory non-2xx envelope (result+error) normalizes to the -1 unknown outcome, never a whitelist/HTTP code", async () => {
    // CodeRabbit PR #407 round 2: the HTTP-status fallback carried a 4xx
    // code the approval path treats as pre-execution (latch release on a
    // possibly-recorded action) — mirror the 4981715904 malformed rule.
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      jsonrpc: "2.0", id: 1, result: {}, error: { code: -32602, message: "bad params" },
    }), { status: 503, headers: { "Content-Type": "application/json" } }));
    const client = new McpClient();
    const result = await client.callTool("kubernait_dummy", {});
    expect(result.error?.code).toBe(-1);
    expect(result.error?.message).toMatch(/result and error members both present/);
  });

  it("the typed unauthenticated gate on a non-2xx body routes through the authentication rejection", async () => {
    // CodeRabbit PR #407 round 2: `unauthenticated` can arrive as a 400
    // body, not only a 401/403 status — the lifecycle fence must engage
    // (authenticationRequired), not a generic per-send error.
    fetchMock.mockResolvedValueOnce(typedRejectionResponse("unauthenticated"));
    const client = new McpClient({
      initializeMeta: { kubernaut_session_type: "followup", kubernaut_followup_context: { rr_id: "rr-42" } },
    });
    const result = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    expect(result.authenticationRequired).toBe(true);
    expect(result.error?.message).toBe("unauthenticated");
  });

  it("surfaces the HTTP-400 body's JSON-RPC error (not the generic HTTP line) and parses the carried session id", async () => {
    fetchMock.mockResolvedValueOnce(reuseRejectionResponse("sess-existing"));
    const client = new McpClient({
      initializeMeta: { kubernaut_session_type: "followup", kubernaut_followup_context: { rr_id: "rr-42" } },
    });
    const result = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    // The typed message is surfaced verbatim — never "HTTP 400".
    expect(result.error).toMatchObject({ code: -32600, message: expect.stringContaining("(session sess-existing)") });
    expect(result.error?.message).not.toMatch(/^HTTP 400/);
    // The carried id parses (the pane's adopt-and-continue input).
    expect(parseFollowupReuseRejection(result.error)).toEqual({ sessionId: "sess-existing" });
  });

  it("adoptSession delivers the pending tool call without a second initialize, and a later 404 clears the session without replay", async () => {
    // First attempt: initialize → typed reuse rejection.
    fetchMock.mockResolvedValueOnce(reuseRejectionResponse("sess-existing"));
    const client = new McpClient({
      initializeMeta: { kubernaut_session_type: "followup", kubernaut_followup_context: { rr_id: "rr-42" } },
    });
    const first = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    expect(first.error?.code).toBe(-32600);
    fetchMock.mockClear();
    // Adopt-and-continue: the pending question is delivered once on the
    // adopted session; initialize/notifications/initialized are never sent.
    fetchMock.mockResolvedValueOnce(toolCallResponse("as-of-terminal answer"));
    client.adoptSession(parseFollowupReuseRejection(first.error)!.sessionId);
    const second = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    expect(second.result).toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0];
    expect((call[1]?.headers as Record<string, string>)["Mcp-Session-Id"]).toBe("sess-existing");
    // The adopted session later expires: the 404 reset clears the local
    // session and the failed call is NOT replayed (next explicit call
    // re-initializes).
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } }));
    const expired = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q2" });
    expect(expired.error).toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(1); // the one tools/call, no replay
  });

  it("dispose() suppresses the eager DELETE for an ADOPTED session (another tab may hold it; idle timeout is the backstop)", async () => {
    fetchMock.mockResolvedValueOnce(reuseRejectionResponse("sess-shared"));
    const client = new McpClient({
      initializeMeta: { kubernaut_session_type: "followup", kubernaut_followup_context: { rr_id: "rr-42" } },
    });
    const rejected = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    client.adoptSession(parseFollowupReuseRejection(rejected.error)!.sessionId);
    fetchMock.mockClear();
    client.dispose();
    // No DELETE ever fires for the adopted session (owner decision
    // 2026-12-21, corpus-grounded: the #358 rationale names the idle
    // timeout as the backstop; peerKept preserves cross-tab state).
    expect(fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "DELETE")).toHaveLength(0);
  });
});

describe("UT-CONSOLE-397-003: the in-flight reuse variant carries no session id and never adopts", () => {
  it("parses null for the initializing variant and for unrelated errors", () => {
    expect(parseFollowupReuseRejection({ code: -32600, message: "a follow-up session for this remediation is initializing; retry shortly" })).toBeNull();
    expect(parseFollowupReuseRejection({ code: -32000, message: "a follow-up session already exists for this remediation (session sess-x); dispose it first" })).toBeNull();
    expect(parseFollowupReuseRejection(undefined)).toBeNull();
  });
});

describe("UT-CONSOLE-397-004: typed initialize rejections leave no half-initialized session", () => {
  const originalFetch = globalThis.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => { fetchMock = vi.fn(); globalThis.fetch = fetchMock as unknown as typeof fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  it.each(["followup_unavailable", "not_terminal", "missing_rr_id", "unauthenticated", "sar_denied"])(
    "%s surfaces typed and the next explicit call re-attempts initialize",
    async (code) => {
      const client = new McpClient({
        initializeMeta: { kubernaut_session_type: "followup", kubernaut_followup_context: { rr_id: "rr-42" } },
      });
      fetchMock.mockResolvedValueOnce(typedRejectionResponse(code));
      const first: McpResult = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
      expect(first.error?.message).toBe(code);
      expect(first.error?.message).not.toMatch(/^HTTP 400/);
      fetchMock.mockClear();
      // No session retained: the next call re-initializes (initialize +
      // notifications/initialized + tools/call), never reuses a dead session.
      fetchMock.mockResolvedValueOnce(successResponse({ jsonrpc: "2.0", id: 2, result: INITIALIZE_RESULT }, "sess-fresh"))
        .mockResolvedValueOnce(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }))
        .mockResolvedValueOnce(toolCallResponse("ok"));
      const second = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
      expect(second.result).toBeDefined();
      const methods = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).method);
      expect(methods).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    },
  );
});

describe("UT-CONSOLE-397-005: non-2xx bodies without a JSON-RPC envelope keep the generic HTTP fallback", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  it("an HTML/plain-text 503 stays the generic error", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("<html>bad gateway</html>", { status: 503 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const client = new McpClient();
    const result = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    expect(result.error).toMatchObject({ code: 503, message: expect.stringMatching(/^HTTP 503/) });
  });
});
