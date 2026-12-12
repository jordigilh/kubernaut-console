import { parseMcpResponse, parseScopedMcpMessage, parseScopedMcpResponse, readScopedMessages } from "./mcp-wire";

it("UT-CONSOLE-170-MCP-044: legacy decoding reports malformed JSON instead of fabricating a result", () => {
  expect(parseMcpResponse("not-json")).toEqual({
    error: { code: -1, message: "MCP response: not-json" },
  });
});

it("UT-CONSOLE-170-MCP-045: empty SSE data does not become an implicit success", () => {
  const result = parseMcpResponse("data:\n\n");
  expect(result.error?.code).toBe(-1);
  expect(result.result).toBeUndefined();
});

// #199: residual decoding arms. Failing reads stay explicit errors — an
// isError result without renderable content, or with content entries that
// carry no text, degrades to the generic tool-failure message instead of
// fabricating a success (ASVS V5 fail-closed).
describe("parseMcpResponse residual arms (#199)", () => {
  it("UT-CONSOLE-199-MW-01: an empty data line is skipped and the next populated line decodes", () => {
    const result = parseMcpResponse('data:\ndata: {"result":{"content":[]}}');
    expect(result.result).toEqual({ content: [] });
  });

  it("UT-CONSOLE-199-MW-02: an isError result without a content field degrades to the generic message", () => {
    const result = parseMcpResponse('{"result":{"isError":true}}');
    expect(result.error).toEqual({ code: -32000, message: "Tool call failed" });
  });

  it("UT-CONSOLE-199-MW-03: content entries without text are filtered, not printed as undefined", () => {
    const result = parseMcpResponse('{"result":{"isError":true,"content":[{"type":"text"},{"text":"real failure detail"}]}}');
    expect(result.error).toEqual({ code: -32000, message: "real failure detail" });
  });
});

describe("readScopedMessages", () => {
  it("UT-CONSOLE-170-MCP-046: plain JSON without SSE framing wraps into a single message", () => {
    expect(readScopedMessages('{"jsonrpc":"2.0"}')).toEqual([{ jsonrpc: "2.0" }]);
  });

  it("UT-CONSOLE-170-MCP-047: a bare JSON array expands into its messages", () => {
    expect(readScopedMessages('[{"id":1},{"id":2}]')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("UT-CONSOLE-170-MCP-048: SSE framing joins multi-line data and flushes on blank lines", () => {
    const text = [
      "event: message",
      'data: {"jsonrpc":',
      'data: "2.0"}',
      "",
      'data: {"next":true}',
      "",
    ].join("\n");
    expect(readScopedMessages(text)).toEqual([{ jsonrpc: "2.0" }, { next: true }]);
  });

  it("UT-CONSOLE-170-MCP-049: comment-only SSE frames yield no messages", () => {
    expect(readScopedMessages(": keepalive\n")).toEqual([]);
  });

  it("UT-CONSOLE-170-MCP-050: an SSE-delivered JSON array expands into its messages", () => {
    expect(readScopedMessages('data: [{"id":1},{"id":2}]')).toEqual([{ id: 1 }, { id: 2 }]);
  });
});

describe("parseScopedMcpMessage", () => {
  it("UT-CONSOLE-170-MCP-051: classifies a notification (method, no id)", () => {
    expect(parseScopedMcpMessage({ jsonrpc: "2.0", method: "notify" })).toEqual({
      kind: "notification",
      envelope: { jsonrpc: "2.0", method: "notify" },
    });
  });

  it("UT-CONSOLE-170-MCP-052: classifies a server request (method with a valid id)", () => {
    expect(parseScopedMcpMessage({ jsonrpc: "2.0", id: 7, method: "sample" })).toEqual({
      kind: "request",
      envelope: { jsonrpc: "2.0", id: 7, method: "sample" },
    });
  });

  it.each([
    ["null", null],
    ["an array", [1]],
    ["wrong protocol version", { jsonrpc: "1.0", id: 1, result: true }],
    ["a request with an invalid id", { jsonrpc: "2.0", id: null, method: "x" }],
    ["a response with both result and error", { jsonrpc: "2.0", id: 1, result: true, error: { code: 1, message: "x" } }],
    ["a response with neither result nor error", { jsonrpc: "2.0", id: 1 }],
    ["a response with an invalid id", { jsonrpc: "2.0", id: [1], result: true }],
    ["an error response with a malformed error object", { jsonrpc: "2.0", id: 1, error: { code: "x", message: "y" } }],
  ])("UT-CONSOLE-170-MCP-053: rejects %s", (_label, message) => {
    expect(parseScopedMcpMessage(message)).toBeUndefined();
  });

  it("UT-CONSOLE-170-MCP-054: classifies a well-formed error response", () => {
    const envelope = { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "boom" } };
    expect(parseScopedMcpMessage(envelope)).toEqual({ kind: "response", envelope });
  });
});

describe("parseScopedMcpResponse", () => {
  it("UT-CONSOLE-170-MCP-055: returns the single correlated response's result", () => {
    expect(parseScopedMcpResponse('{"jsonrpc":"2.0","id":5,"result":{"ok":true}}', 5)).toEqual({
      result: { ok: true },
    });
  });

  it("UT-CONSOLE-170-MCP-056: skips notifications before the correlated response", () => {
    const text = 'data: {"jsonrpc":"2.0","method":"progress"}\n\ndata: {"jsonrpc":"2.0","id":5,"result":42}\n\n';
    expect(parseScopedMcpResponse(text, 5)).toEqual({ result: 42 });
  });

  it.each([
    ["an id mismatch", '{"jsonrpc":"2.0","id":6,"result":true}', 5],
    ["two correlated responses", '{"jsonrpc":"2.0","id":5,"result":1}\n\n{"jsonrpc":"2.0","id":5,"result":2}', 5],
    ["only notifications", '{"jsonrpc":"2.0","method":"progress"}', 5],
    ["a malformed message", '{"no-jsonrpc":true}', 5],
    ["undecodable text", "not-json{", 5],
  ])("UT-CONSOLE-170-MCP-057: reports invalid for %s", (_label, text, id) => {
    expect(parseScopedMcpResponse(text, id)).toEqual({
      error: { code: -1, message: "Invalid or uncorrelated MCP response" },
    });
  });

  it("UT-CONSOLE-170-MCP-058: surfaces the correlated envelope's JSON-RPC error", () => {
    const result = parseScopedMcpResponse('{"jsonrpc":"2.0","id":5,"error":{"code":-32000,"message":"tool failed"}}', 5);
    expect(result.error?.message).toBe("tool failed");
  });
});
