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
import { isBodyQuotingMcpError, isFollowupBlockingRejection, McpClient, parseFollowupQueryResult, parseFollowupReuseRejection, type McpResult } from "./mcp-client";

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

// r5008691593: the stalled body NEVER settles on its own — the stream
// only errors when the captured request signal aborts, mirroring how a
// real aborted fetch cancels its body. The cells therefore prove ABORT
// ALONE settles the read: no manual body release anywhere.
// Grounded round-9: MOVED to module scope — declared inside the
// UT-397-002 describe it was invisible to the round-7 probe describes,
// and the resulting ReferenceError was swallowed into an error RESULT
// that mimicked the stall-settle shape (a vacuously-passing probe).
function stalledBodyResponse(signal: AbortSignal | undefined): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        const abort = () => controller.error(new Error("aborted"));
        if (signal?.aborted) { abort(); return; }
        signal?.addEventListener("abort", abort, { once: true });
        // Stalled on purpose: nothing is ever enqueued.
      },
    }),
    { status: 400, headers: { "Content-Type": "application/json" } },
  );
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
    await client.callTool("kubernaut_dummy", {});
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
    const result = await client.callTool("kubernaut_dummy", {});
    expect(result.error?.code).toBe(-1);
    expect(result.error?.message).toMatch(/result and error members both present/);
  });

  it("r5008587959: a result-only non-2xx body (error null) is an unknown outcome with an accurate message, never the mislabeled 'both present' and never a 4xx", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      jsonrpc: "2.0", id: 1, result: {}, error: null,
    }), { status: 503, headers: { "Content-Type": "application/json" } }));
    const client = new McpClient();
    const result = await client.callTool("kubernaut_dummy", {});
    expect(result.error?.code).toBe(-1);
    expect(result.error?.message).toMatch(/result member on a non-2xx response/);
    expect(result.error?.message).not.toMatch(/both present/);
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

  it("Grounded round-8: a PREFIXED -32600 near-miss never adopts — the anchored phrasing must start the message", async () => {
    // A proxy-wrapped or unrelated error that merely QUOTES the reuse
    // phrasing must not adopt the parenthetical session id (the async-
    // lifecycle finding 6 contract). The anchored pattern rejects it.
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      jsonrpc: "2.0", id: 1,
      error: { code: -32600, message: "Bad Request: quoting the error text — a follow-up session already exists for this remediation (session sess-not-adoptable); see logs" },
    }), { status: 400, headers: { "Content-Type": "application/json" } }));
    const client = new McpClient({
      initializeMeta: { kubernaut_session_type: "followup", kubernaut_followup_context: { rr_id: "rr-42" } },
    });
    const result = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    expect(result.error).toBeDefined();
    expect(parseFollowupReuseRejection(result.error)).toBeNull();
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
    expect(expired.error).toMatchObject({ code: 404 });
    // #420 (low, sig 3fa20fe2bbc7ee61): pin the expiry error's MESSAGE too,
    // not just its existence — the bodiless "{}" 404 normalizes to the
    // HTTP-derived message (mcp-client normalizeNonOkMcpResult), never a
    // typed body member the body cannot carry.
    expect(expired.error?.message).toMatch(/^HTTP 404/);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the one tools/call, no replay
    // Grounded round-5: the reset is proven by its OBSERVABLE effect — a
    // session that was NOT cleared would skip straight to tools/call; the
    // next explicit call must run the full initialize →
    // notifications/initialized → tools/call round on a fresh session.
    fetchMock.mockClear();
    const roundMethods: string[] = [];
    fetchMock.mockImplementation(async (_url: string | URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      roundMethods.push(body.method);
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: INITIALIZE_RESULT }), {
          status: 200, headers: { "Content-Type": "application/json", "mcp-session-id": "sess-fresh" },
        });
      }
      if (body.method === "notifications/initialized") return new Response("{}", { status: 200 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "{}" }] } }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    });
    const reinitialized = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q3" });
    expect(reinitialized.result).toBeDefined();
    expect(roundMethods).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    const freshHeaders = (fetchMock.mock.calls[0][1]?.headers as Record<string, string>)["Mcp-Session-Id"];
    expect(freshHeaders).toBeUndefined(); // the fresh round has no session id yet
  });

  it("r5008585038/r5008691593: a stalled REQUEST error body is settled by ABORT ALONE — dispose returns stale, never a typed error, with no manual release", async () => {
    // The body never settles on its own; dispose() mid-read must (a) abort
    // the captured request signal (cleanup had NOT removed the abort
    // listener — the r5008585038 bug removed it early) and (b) settle the
    // in-flight read via that abort alone, resolving the call stale — the
    // typed "unauthenticated" body is never surfaced on a dead lifecycle.
    // If protection had been dropped early, this await would hang.
    let capturedSignal: AbortSignal | undefined;
    const authRequired = vi.fn();
    let current = true;
    const client = new McpClient({
      lifecycle: { generation: 1, isCurrent: () => current },
      onAuthenticationRequired: authRequired,
    });
    const fetchMock = vi.fn(async (_url: string | URL | RequestInfo, init?: RequestInit) => {
      capturedSignal = init?.signal;
      return stalledBodyResponse(init?.signal);
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const pending = client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The read is in flight; the lifecycle dies (sign-out class).
    current = false;
    client.dispose();
    expect(capturedSignal?.aborted).toBe(true);
    const result = await pending;
    expect(result.stale).toBe(true);
    expect(result.authenticationRequired).toBeUndefined();
    expect(authRequired).not.toHaveBeenCalled();
  });

  it("r5008585038/r5008691593: a stalled NOTIFICATION error body is settled by ABORT ALONE — a later call is never wedged behind initializingPromise", async () => {
    // initialize succeeds; notifications/initialized returns a stalled 400
    // body that only the abort can settle. The notification read keeps its
    // request protection, so dispose mid-read aborts it; the pending call
    // resolves stale with NO manual release, and a subsequent explicit call
    // on a fresh client re-initializes instead of hanging on the dead
    // initializingPromise.
    let current = true;
    const client = new McpClient({ lifecycle: { generation: 1, isCurrent: () => current } });
    let call = 0;
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(async (_url: string | URL | RequestInfo, init?: RequestInit) => {
      call += 1;
      capturedSignal = init?.signal;
      if (call === 1) return successResponse({ jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT }, "sess-fu");
      return stalledBodyResponse(init?.signal);
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const pending = client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    current = false;
    client.dispose();
    expect(capturedSignal?.aborted).toBe(true);
    const result = await pending;
    expect(result.stale).toBe(true);
    // OCR round-3 (medium 21): the fresh client must run a full
    // initialize + notifications/initialized + tools/call round — proving
    // the stale notification left sessionInitialized false and the transport
    // path is not wedged (a wedged initializingPromise would hang or skip
    // initialize).
    const fresh = new McpClient();
    const okMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      successResponse({ jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT }, "sess-new"));
    globalThis.fetch = okMock as unknown as typeof fetch;
    const again = await fresh.callTool("kubernaut_dummy", {});
    expect(again.result).toBeDefined();
    const methods = okMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).method);
    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/call"]);
  });

  it("OCR 5de7f164: a 404 body carrying a JSON-RPC error member still triggers the session-expiry reset (typed code must not mask 404)", async () => {
    // initialize + adopted session, then a 404 whose body carries a typed
    // error envelope — callTool's reset keys on code 404, so the typed body
    // code must not mask it. The next explicit call re-initializes.
    fetchMock.mockResolvedValueOnce(reuseRejectionResponse("sess-existing"));
    const client = new McpClient({
      initializeMeta: { kubernaut_session_type: "followup", kubernaut_followup_context: { rr_id: "rr-42" } },
    });
    const rejected = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    client.adoptSession(parseFollowupReuseRejection(rejected.error)!.sessionId);
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      jsonrpc: "2.0", id: 1, error: { code: -32001, message: "session not found" },
    }), { status: 404, headers: { "Content-Type": "application/json" } }));
    const expired = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q2" });
    expect(expired.error?.code).toBe(404);
    expect(expired.error?.message).toBe("session not found");
    // The reset cleared the adopted marker: dispose now sends the DELETE for
    // the OWNED replacement session lifecycle (OCR 926f9f5 arm).
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(successResponse({ jsonrpc: "2.0", id: 2, result: INITIALIZE_RESULT }, "sess-fresh"))
      .mockResolvedValueOnce(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }))
      .mockResolvedValueOnce(toolCallResponse("ok"));
    const second = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    expect(second.result).toBeDefined();
    fetchMock.mockClear();
    client.dispose();
    expect(fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "DELETE").length).toBe(1);
  });

  it("#416 c5a561: a contradictory 404 body keeps the -1 unknown outcome — the 404-expiry rewrite must not recode it, and no session reset fires", async () => {
    // Owner ruling 2026-12-25 (plan §2): the -1 contract (4981715904)
    // exists so a possibly-recorded action is never treated as a
    // pre-execution 4xx; the 404 rewrite would defeat it. Control
    // objectives: SOC2 CC6.1 fail-closed on unclassifiable wire data,
    // FedRAMP AU-2/AU-3 honest-outcome reporting.
    fetchMock.mockResolvedValueOnce(successResponse({ jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT }, "sess-1"))
      .mockResolvedValueOnce(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        jsonrpc: "2.0", id: 2, result: {}, error: { code: -32602, message: "bad params" },
      }), { status: 404, headers: { "Content-Type": "application/json" } }));
    const client = new McpClient();
    const result = await client.callTool("kubernaut_dummy", {});
    expect(result.error?.code).toBe(-1);
    expect(result.error?.message).toMatch(/result and error members both present/);
    expect(result.error?.message).not.toMatch(/^HTTP 404/);
    // The 404-keyed reset did not fire: the client still holds its session,
    // so the next call skips initialize and goes straight to tools/call.
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(toolCallResponse("still alive"));
    const next = await client.callTool("kubernaut_dummy", {});
    expect(next.result).toBeDefined();
    const methods = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).method);
    expect(methods).toEqual(["tools/call"]);
  });

  it("#416 c5a561 sweep: a poisoned marker inside a body-quoting -1 never triggers the session reset (ChatContainer -1 discipline)", async () => {
    // The malformed-envelope message quotes untrusted body text; a body
    // embedding "invalid during session initialization" must not convert
    // the unknown outcome into a session reset (mirrors ChatContainer.tsx
    // bindingDenial's code !== -1 discipline). Control objective: SOC2
    // CC6.1 fail-closed on unclassifiable wire data.
    fetchMock.mockResolvedValueOnce(successResponse({ jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT }, "sess-1"))
      .mockResolvedValueOnce(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        jsonrpc: "2.0", id: 2, result: {}, error: { code: -32602, message: "invalid during session initialization" },
      }), { status: 503, headers: { "Content-Type": "application/json" } }));
    const client = new McpClient();
    const result = await client.callTool("kubernaut_dummy", {});
    expect(result.error?.code).toBe(-1);
    expect(result.error?.message).toMatch(/invalid during session initialization/);
    // The MESSAGE arm did not fire: the session survives, so the next call
    // skips initialize and goes straight to tools/call.
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(toolCallResponse("still alive"));
    const next = await client.callTool("kubernaut_dummy", {});
    expect(next.result).toBeDefined();
    const methods = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).method);
    expect(methods).toEqual(["tools/call"]);
  });

  it("#416 c5a561 sweep: a poisoned marker inside a 2xx parse-failure -1 (MCP response: prefix) never triggers the session reset", async () => {
    // Fork A/B validation cell (mutation-verified): dropping the
    // "MCP response: " branch from isBodyQuotingMcpError leaves the whole
    // suite green — this cell is the pin. A 2xx NON-JSON select body makes
    // McpClient's parse failure quote the body text; the poisoned marker
    // must not reach the reset's MESSAGE arm (SOC2 CC6.1 fail-closed).
    fetchMock.mockResolvedValueOnce(successResponse({ jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT }, "sess-1"))
      .mockResolvedValueOnce(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }))
      .mockResolvedValueOnce(new Response("invalid during session initialization", { status: 200, headers: { "Content-Type": "application/json" } }));
    const client = new McpClient();
    const result = await client.callTool("kubernaut_dummy", {});
    expect(result.error?.code).toBe(-1);
    expect(result.error?.message).toMatch(/^MCP response: /);
    // The MESSAGE arm did not fire: the session survives, so the next call
    // skips initialize and goes straight to tools/call.
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(toolCallResponse("still alive"));
    const next = await client.callTool("kubernaut_dummy", {});
    expect(next.result).toBeDefined();
    const methods = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).method);
    expect(methods).toEqual(["tools/call"]);
  });

  it("#416 plan §3: a well-formed typed body error with code -1 on a 404 also keeps -1 (value-keyed conflation, pinned)", async () => {
    // -1 is not in the JSON-RPC reserved range, so a server may legitimately
    // define it; the carve-out is value-keyed (plan §3) — rewriting EITHER
    // the malformed or the typed -1 to 404 would mask it with expiry
    // semantics. This cell pins the typed branch so a regression there is
    // not silent.
    fetchMock.mockResolvedValueOnce(successResponse({ jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT }, "sess-1"))
      .mockResolvedValueOnce(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        jsonrpc: "2.0", id: 2, error: { code: -1, message: "server-defined negative sentinel" },
      }), { status: 404, headers: { "Content-Type": "application/json" } }));
    const client = new McpClient();
    const result = await client.callTool("kubernaut_dummy", {});
    expect(result.error?.code).toBe(-1);
    expect(result.error?.message).toBe("server-defined negative sentinel");
  });

  it("OCR 9780e23e: the unified typed-unauthenticated gate fires on the structured -32002 code, not just the message", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      jsonrpc: "2.0", id: 1, error: { code: -32002, message: "authentication required" },
    }), { status: 400, headers: { "Content-Type": "application/json" } }));
    const authRequired = vi.fn();
    const current = true;
    const client = new McpClient({
      lifecycle: { generation: 1, isCurrent: () => current },
      onAuthenticationRequired: authRequired,
    });
    const result = await client.callTool("kubernaut_followup_query", { rr_id: "rr-42", question: "q" });
    expect(result.authenticationRequired).toBe(true);
    expect(authRequired).toHaveBeenCalled();
  });

  it("dispose() suppresses eager DELETE for an ADOPTED session (another tab may hold it; idle timeout is the backstop)", async () => {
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

describe("Grounded round-7 probes (F12/F13/F9)", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; vi.useRealTimers(); });

  // F12: the ORIGINAL (non-disposed) client re-initializes after a
  // timeout-settled stalled read — proving it is not wedged behind a dead
  // initializingPromise (the fresh-client tail in the r5008585038 cell
  // proves nothing about the original instance).
  it("F12: a timeout-settled stalled INITIALIZE body never wedges the original client — the next call runs the full round", async () => {
    vi.useFakeTimers();
    let call = 0;
    const methods: string[] = [];
    globalThis.fetch = vi.fn(async (_url: string | URL | RequestInfo, init?: RequestInit) => {
      call += 1;
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      methods.push(body.method);
      if (body.method === "initialize" && call === 1) return stalledBodyResponse(init?.signal);
      if (body.method === "initialize") return successResponse({ jsonrpc: "2.0", id: body.id, result: INITIALIZE_RESULT }, `sess-${call}`);
      if (body.method === "notifications/initialized") return new Response("{}", { status: 200 });
      return successResponse({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "{}" }] } });
    }) as unknown as typeof fetch;
    const client = new McpClient();
    const first = client.callTool("kubernaut_dummy", {});
    await vi.advanceTimersByTimeAsync(20);
    // The stalled initialize body is settled by the 30s REQUEST TIMEOUT
    // alone (no dispose — the original client stays alive).
    await vi.advanceTimersByTimeAsync(30_000);
    const settled = await first;
    expect(settled.error).toBeDefined();
    // THE ORIGINAL CLIENT: the next call runs the FULL initialize →
    // notifications/initialized → tools/call round (a wedged
    // initializingPromise would hang here).
    const secondPending = client.callTool("kubernaut_dummy", {});
    // The round's 300ms init sleep runs on the fake clock — advance past it.
    await vi.advanceTimersByTimeAsync(400);
    const second = await secondPending;
    expect(second.result).toBeDefined();
    // Round A's stalled initialize is methods[0]; the ORIGINAL client's
    // recovery round is the tail — the full initialize →
    // notifications/initialized → tools/call sequence.
    expect(methods.slice(1)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
  });

  // F13(a): the NON-OK read is bounded — DISCRIMINATING: the body is a
  // VALID JSON-RPC envelope padded past the cap. WITH the cap the read
  // throws before parsing → the honest HTTP fallback; WITHOUT it the full
  // body parses → the typed error member surfaces (a different result).
  it("F13(a): an oversized non-ok body is bounded — the honest HTTP fallback surfaces, not the typed member a full parse would yield", async () => {
    const paddedMessage = "x".repeat(3 * 1024 * 1024);
    const oversized = () => new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: paddedMessage } }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
    globalThis.fetch = vi.fn(async (_url: string | URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (body.method === "initialize") return successResponse({ jsonrpc: "2.0", id: body.id, result: INITIALIZE_RESULT }, "sess-a");
      if (body.method === "notifications/initialized") return new Response("{}", { status: 200 });
      return oversized();
    }) as unknown as typeof fetch;
    const client = new McpClient();
    const result = await client.callTool("kubernaut_dummy", {});
    // The cap hit: the fallback, never the typed -32000 member a full
    // unbounded parse would surface.
    expect(result.error).toMatchObject({ code: 400 });
    expect(result.error?.message).toContain("HTTP 400");
  });

  // F13(c): a DECLARED-oversized body on a path with no readable stream is
  // refused by the content-length precheck BEFORE any read.
  it("F13(c): a declared-oversized body without a readable stream is refused by the content-length precheck", async () => {
    globalThis.fetch = vi.fn(async (_url: string | URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (body.method === "initialize") return successResponse({ jsonrpc: "2.0", id: body.id, result: INITIALIZE_RESULT }, "sess-a");
      if (body.method === "notifications/initialized") return new Response("{}", { status: 200 });
      // body: null — no readable stream; the declared length is over the cap.
      return new Response(null, { status: 200, headers: { "Content-Length": String(3 * 1024 * 1024) } });
    }) as unknown as typeof fetch;
    const client = new McpClient();
    const result = await client.callTool("kubernaut_dummy", {});
    expect(result.error?.code).toBe(-1);
    expect(result.error?.message).toContain("read bound");
  });

  // F13(b): the bounded body read — an oversized response fails honestly
  // instead of buffering unbounded bytes.
  it("F13(b): an oversized body is bounded — the read fails with the bound message, never hangs", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    const oversizedResponse = () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(chunk);
          controller.enqueue(chunk);
          controller.enqueue(chunk); // 3 MiB > the 2 MiB MAX_MCP_BODY_BYTES
          controller.close();
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
    globalThis.fetch = vi.fn(async (_url: string | URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (body.method === "initialize") return successResponse({ jsonrpc: "2.0", id: body.id, result: INITIALIZE_RESULT }, "sess-a");
      if (body.method === "notifications/initialized") return new Response("{}", { status: 200 });
      return oversizedResponse();
    }) as unknown as typeof fetch;
    const client = new McpClient();
    const result = await client.callTool("kubernaut_dummy", {});
    expect(result.error?.code).toBe(-1);
    expect(result.error?.message).toContain("read bound");
  });

  // F9: a severed initialize round's late checkpoint never clobbers a
  // NEWER round's initializingPromise (the adopt → 404-reset → round-B
  // interleaving).
  it("F9: an epoch-severed round's late checkpoint cannot null a newer round's promise — no spurious third initialize", async () => {
    vi.useFakeTimers();
    let releaseInitA!: (r: Response) => void;
    const initA = new Promise<Response>((resolve) => { releaseInitA = resolve; });
    let n = 0;
    const methods: string[] = [];
    globalThis.fetch = vi.fn(async (_url: string | URL | RequestInfo, init?: RequestInit) => {
      n += 1;
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      methods.push(body.method);
      if (body.method === "initialize" && n === 1) return initA; // round A: held
      if (body.method === "initialize") return successResponse({ jsonrpc: "2.0", id: body.id, result: INITIALIZE_RESULT }, `sess-${n}`);
      if (body.method === "notifications/initialized") return new Response("{}", { status: 200 });
      if (n === 2) return new Response("{}", { status: 404 }); // c2: adopted call expires → reset
      return successResponse({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "{}" }] } });
    }) as unknown as typeof fetch;
    const client = new McpClient();
    const c1 = client.callTool("kubernaut_dummy", {}); // round A starts, awaiting held initialize
    await vi.advanceTimersByTimeAsync(20);
    client.adoptSession("sess-adopted");                // epoch bump — severs round A
    const c2 = await client.callTool("kubernaut_dummy", {}); // adopted: direct tools/call → 404 → reset
    expect(c2.error?.code).toBe(404);
    const c3 = client.callTool("kubernaut_dummy", {});  // round B: initialize + notification + sleep
    await vi.advanceTimersByTimeAsync(20);              // round B is now in its 300ms sleep — promiseB stored
    // Round A's initialize resolves NOW: its epoch checkpoint must NOT
    // null round B's promise (the retire() guard).
    releaseInitA(successResponse({ jsonrpc: "2.0", id: 1, result: INITIALIZE_RESULT }, "sess-a"));
    await vi.advanceTimersByTimeAsync(1);               // let round A's checkpoint run
    // Discriminator: a concurrent call during round B's sleep must AWAIT
    // promiseB — if round A had nulled it, this call would start a THIRD
    // initialize round.
    const c4 = client.callTool("kubernaut_dummy", {});
    await vi.advanceTimersByTimeAsync(400);             // round B completes; c3/c4 proceed
    expect((await c3).result).toBeDefined();
    expect((await c4).result).toBeDefined();
    expect((await c1).stale).toBe(true);
    expect(methods.filter((m) => m === "initialize")).toHaveLength(2);
    // Grounded round-11 (CR5, adversarial amendment): the DISCRIMINATING
    // pin — after the stale round A is fenced, the next call's
    // Mcp-Session-Id REQUEST header carries round B's session id (the
    // clobber would have replaced it with A's "sess-a"). The response arm
    // carries no session header, so the request header is unmasked.
    const beforeC5 = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length;
    const c5 = await client.callTool("kubernaut_dummy", {});
    expect(c5.result).toBeDefined();
    const c5Headers = ((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[beforeC5][1]?.headers ?? {}) as Record<string, string>;
    // CodeRabbit 16:33 follow-up: assert the EXACT replacement id — a
    // not-Be("sess-a") check would also pass for a missing or unrelated id.
    expect(c5Headers["Mcp-Session-Id"]).toBe("sess-3");
    expect(methods.filter((m) => m === "initialize")).toHaveLength(2);
  });
});

// OCR 43f42aaec4b7e9cd: the security-relevant guard gets a direct truth
// table — the integration cells pin its CONSUMERS; this pins the predicate
// itself, every boundary in one place (SOC2 CC6.1 fail-closed on
// unclassifiable wire data).
describe("#416: isBodyQuotingMcpError — direct truth table (both prefixes, every boundary)", () => {
  it("true only for -1 messages quoting wire body text, by either documented prefix", () => {
    expect(isBodyQuotingMcpError({ code: -1, message: "Malformed MCP response (result and error members both present): {}" })).toBe(true);
    expect(isBodyQuotingMcpError({ code: -1, message: "MCP response: not json at all" })).toBe(true);
    // The prefix without the -1 code: a typed server error quoting the
    // phrasing is server-authored, not a client parse failure.
    expect(isBodyQuotingMcpError({ code: -32000, message: "MCP response: server echoes its own text" })).toBe(false);
    expect(isBodyQuotingMcpError({ code: 404, message: "Malformed MCP response (never on this code)" })).toBe(false);
    // Client-internal -1 fences are authored fixed strings, never quoted.
    expect(isBodyQuotingMcpError({ code: -1, message: "MCP client invalidated" })).toBe(false);
    expect(isBodyQuotingMcpError({ code: -1, message: "MCP response exceeds the configured size limit" })).toBe(false);
    // Near-miss prefixes: the shape check is anchored, not substring.
    expect(isBodyQuotingMcpError({ code: -1, message: "malformed mcp response (lowercased): x" })).toBe(false);
    expect(isBodyQuotingMcpError({ code: -1, message: "XMCP response: not the prefix" })).toBe(false);
    expect(isBodyQuotingMcpError({ code: -1, message: "boom" })).toBe(false);
  });
});

describe("Grounded round-9: parseFollowupQueryResult — boundary and near-miss shapes (SI-10)", () => {
  const textResult = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

  it("accepts the answered and refused shapes with their typed fields", () => {
    expect(parseFollowupQueryResult(textResult({ answer: "scaled to 3" }))).toMatchObject({ answer: "scaled to 3" });
    expect(parseFollowupQueryResult(textResult({ refused: true, refusal_reason: "outside context" }))).toMatchObject({ refused: true, refusalReason: "outside context" });
  });

  // UT-CONSOLE-480-001: refusal_reason "" is a preserved record anomaly
  // (#415 §1 ruling: presence and emptiness are separate; the live wire
  // masqueraded it as absent, so the chat render fell to the out-of-context
  // prose — a fabricated reason). FedRAMP SI-10 / SOC2 CC7.2.
  it("UT-CONSOLE-480-001: preserves refusal_reason \"\" on a refused result (never coerced to undefined)", () => {
    expect(parseFollowupQueryResult(textResult({ refused: true, refusal_reason: "" }))).toMatchObject({ refused: true, refusalReason: "" });
  });

  // UT-CONSOLE-480-004 (preemption charter): whitespace-only reasons are
  // server-owned TEXT, not the "" anomaly class (#415 §1 'Deliberately out
  // of scope': compared as received, never trimmed) — preserved verbatim,
  // never trimmed into the empty-anomaly arm.
  it("UT-CONSOLE-480-004: preserves a whitespace-only refusal_reason as text (never trimmed, never the \"\" anomaly)", () => {
    expect(parseFollowupQueryResult(textResult({ refused: true, refusal_reason: " " }))).toMatchObject({ refused: true, refusalReason: " " });
  });

  it("rejects the near-misses as malformed (undefined), pinning each boundary", () => {
    // refused as a non-boolean ("yes") — silently loses the refusal; the
    // parser must fail closed to malformed, never half-accept.
    expect(parseFollowupQueryResult(textResult({ refused: "yes", answer: "x" }))).toBeUndefined();
    // answer "" is absent by the typed contract (server rejects empty
    // answers) — malformed, never a fabricated empty answer.
    expect(parseFollowupQueryResult(textResult({ answer: "" }))).toBeUndefined();
    // refusal_reason without refused: true carries no verdict — malformed.
    expect(parseFollowupQueryResult(textResult({ refusal_reason: "why" }))).toBeUndefined();
    // as_of_terminal alone decides nothing.
    expect(parseFollowupQueryResult(textResult({ as_of_terminal: "t" }))).toBeUndefined();
    // Non-JSON text content.
    expect(parseFollowupQueryResult({ content: [{ type: "text", text: "not json" }] })).toBeUndefined();
    // Content array with only non-text items.
    expect(parseFollowupQueryResult({ content: [{ type: "image", data: "x" }] })).toBeUndefined();
    // Raw struct (no content wrapper).
    expect(parseFollowupQueryResult({ answer: "raw" })).toMatchObject({ answer: "raw" });
  });
});

describe("Grounded round-7 (F10 probe): the blocking-rejection matcher — boundary and rejected shapes", () => {
  // The pane's composer-blocking set is the session-class trio only,
  // prefix-matched for prose-embedded tolerance (owner decision
  // 2026-12-21, corpus-grounded). These cells pin the compiled pattern's
  // boundary: exact codes, delimiter-embedded prose, near-misses that
  // must NOT block, and unrelated messages.
  it("blocks on the exact codes and delimiter-embedded prose", () => {
    expect(isFollowupBlockingRejection("followup_unavailable")).toBe(true);
    expect(isFollowupBlockingRejection("not_terminal")).toBe(true);
    expect(isFollowupBlockingRejection("missing_rr_id")).toBe(true);
    expect(isFollowupBlockingRejection("followup_unavailable: session ended")).toBe(true);
    expect(isFollowupBlockingRejection("not_terminal because the pane was restored mid-flight")).toBe(true);
    expect(isFollowupBlockingRejection("missing_rr_id.")).toBe(true);
  });

  it("rejects near-misses and unrelated messages — the boundary is a non-identifier delimiter", () => {
    // Supertype-with-suffix must NOT block (identifier continuation).
    expect(isFollowupBlockingRejection("not_terminalized")).toBe(false);
    expect(isFollowupBlockingRejection("followup_unavailableX")).toBe(false);
    // Unrelated errors keep the composer enabled (AC-6: per-question
    // denials do not block).
    expect(isFollowupBlockingRejection("sar_denied")).toBe(false);
    expect(isFollowupBlockingRejection("unauthenticated")).toBe(false);
    expect(isFollowupBlockingRejection("a follow-up session already exists for this remediation (session sess-x); dispose it first")).toBe(false);
    expect(isFollowupBlockingRejection("")).toBe(false);
  });
});
