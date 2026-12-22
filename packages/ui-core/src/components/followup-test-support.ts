// Grounded round-7 (F4): ONE shared follow-up MCP fetch stub for the five
// former near-verbatim copies across the chat test suites
// (ChatContainer.session.test.tsx, ChatContainer.followup.test.tsx,
// ChatOwner.memory.test.tsx, ChatOwner.history.test.tsx ×2). A fixture
// drift here would silently bypass the recording rules — one home, all
// arms expressible: session id, answer payload, initialize-status
// override, mutable setAnswer, and header recording.
//
// NOT a *.test.* file on purpose: vitest must not collect it as a suite.

import { vi } from "vitest";

// Grounded round-9: RequestInit.headers may legally be a Headers instance
// or an array of tuples — normalize ONCE here so recorded values are
// honestly Record<string, string> and property-access assertions cannot
// silently read undefined off a Headers object.
function captureHeaders(headers: HeadersInit | undefined): Record<string, string> {
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  return (headers ?? {}) as Record<string, string>;
}

export type CapturedFollowupRequest = { method: string; body: Record<string, unknown>; headers: Record<string, string> };

export interface FollowupFetchStub {
  requests: CapturedFollowupRequest[];
  fetchMock: ReturnType<typeof vi.fn<(_url: string | URL | RequestInfo, init?: RequestInit) => Promise<Response>>>;
  setAnswer: (value: Record<string, unknown>) => void;
}

export const FOLLOWUP_TEST_INITIALIZE_RESULT = {
  protocolVersion: "2025-03-26",
  capabilities: {},
  serverInfo: { name: "kubernaut-af", version: "1.0.0" },
};

export function followupFetchStub(options: {
  sessionId?: string;
  answer?: Record<string, unknown>;
  initializeStatus?: number;
} = {}): FollowupFetchStub {
  const requests: CapturedFollowupRequest[] = [];
  let override = () => options.answer ?? { rr_id: "rr-test-001", answer: "as of terminal: the pod restarted" };
  const fetchMock = vi.fn(async (_url: string | URL | RequestInfo, init?: RequestInit) => {
    const method = String(init?.method ?? "POST");
    // ANY bodiless request (DELETE, GET, a POST without a body) is
    // recorded without parsing — an earlier harness version parsed
    // unconditionally and THREW on DELETE, making every zero-DELETE
    // assertion vacuously pass. Grounded round-8: the guard lives HERE so
    // sibling wrappers (e.g. IT-CONSOLE-397-040's local re-derivation)
    // cannot drift from it.
    if (method === "DELETE" || !init?.body) {
      requests.push({ method, body: {}, headers: captureHeaders(init?.headers) });
      return new Response("{}", { status: 200 });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ method, body, headers: captureHeaders(init?.headers) });
    if (body.method === "initialize") {
      if (options.initializeStatus !== undefined && options.initializeStatus !== 200) {
        return new Response("{}", { status: options.initializeStatus, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: FOLLOWUP_TEST_INITIALIZE_RESULT }), {
        status: 200,
        headers: { "Content-Type": "application/json", "mcp-session-id": options.sessionId ?? "sess-fu-1" },
      });
    }
    if (body.method === "notifications/initialized") return new Response("{}", { status: 200 });
    return new Response(JSON.stringify({
      jsonrpc: "2.0",
      id: body.id,
      result: { content: [{ type: "text", text: JSON.stringify(override()) }] },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  return { requests, fetchMock, setAnswer: (value) => { override = () => value; } };
}
