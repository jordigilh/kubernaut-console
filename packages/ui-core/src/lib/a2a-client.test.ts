import { describe, it, expect, vi, beforeEach } from "vitest";
import { streamA2A, buildStreamRequest, isJsonRpcResponse } from "./a2a-client";
import { WIRE_ERROR_FALLBACK } from "./wire-string";
import type { A2AEvent } from "./a2a-types";

describe("isJsonRpcResponse", () => {
  it("UT-CONSOLE-A2A-014: returns true for a valid result envelope", () => {
    expect(isJsonRpcResponse({ jsonrpc: "2.0", id: "1", result: { kind: "artifact-update" } })).toBe(true);
  });

  it("UT-CONSOLE-A2A-015: returns true for a valid error envelope", () => {
    expect(isJsonRpcResponse({ jsonrpc: "2.0", id: "1", error: { code: -1, message: "x" } })).toBe(true);
  });

  it("UT-CONSOLE-A2A-016: returns false when neither error nor result is present", () => {
    expect(isJsonRpcResponse({ jsonrpc: "2.0", id: "1", notification: "something else" })).toBe(false);
  });

  it("UT-CONSOLE-A2A-017: returns false for a non-2.0 jsonrpc version, null, or non-object", () => {
    expect(isJsonRpcResponse({ jsonrpc: "1.0", id: "1", result: {} })).toBe(false);
    expect(isJsonRpcResponse(null)).toBe(false);
    expect(isJsonRpcResponse("not an object")).toBe(false);
  });
});

function createSSEResponse(frames: string[], extraHeaders: Record<string, string> = {}): Response {
  const body = frames.join("");
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", ...extraHeaders },
  });
}

function sseFrame(data: object): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

describe("buildStreamRequest", () => {
  it("builds a JSON-RPC 2.0 message/stream request", () => {
    const req = buildStreamRequest("hello", "ctx-123");
    expect(req.jsonrpc).toBe("2.0");
    expect(req.method).toBe("message/stream");
    expect(req.params.message.role).toBe("user");
    expect(req.params.message.parts[0]).toEqual({ kind: "text", text: "hello" });
    expect(req.params.message.contextId).toBe("ctx-123");
  });

  it("omits contextId when not provided", () => {
    const req = buildStreamRequest("test");
    expect(req.params.message.contextId).toBeUndefined();
  });
});

describe("streamA2A", () => {
  it.each(["network", "server"])("Console #168: reports an uncertain %s failure without repeating the investigation", async (failure) => {
    const fetchFn = failure === "network"
      ? vi.fn().mockRejectedValue(new TypeError("network failure"))
      : vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 }));
    const onStreamInterrupted = vi.fn();
    await streamA2A(buildStreamRequest("investigate"), {
      fetchFn, onEvent: vi.fn(), onError: vi.fn(), onComplete: vi.fn(),
      onStreamInterrupted, maxRetries: 1, preRetryDelayMs: 1,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(onStreamInterrupted).toHaveBeenCalledOnce();
  });
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("parses a single artifact-update event", async () => {
    const events: A2AEvent[] = [];
    const rpcResponse = {
      jsonrpc: "2.0",
      id: "1",
      result: {
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: { artifactId: "a1", parts: [{ kind: "text", text: "Hello" }] },
        lastChunk: true,
      },
    };

    vi.spyOn(globalThis, "fetch").mockResolvedValue(createSSEResponse([sseFrame(rpcResponse)]));

    const onComplete = vi.fn();
    await streamA2A(buildStreamRequest("test"), {
      onEvent: (e) => events.push(e),
      onError: () => {},
      onComplete,
      maxRetries: 0,
    });

    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("artifact-update");
    expect(onComplete).toHaveBeenCalled();
  });

  it("IT-CONSOLE-168-018: fences A2A work when the required incarnation header is unavailable", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0",
      id: "1",
      result: { kind: "status-update", taskId: "t1", contextId: "ctx-1", status: { state: "working" } },
    })]));
    const observed = vi.fn();
    const onComplete = vi.fn();
    const onEvent = vi.fn();

    await streamA2A(buildStreamRequest("test"), {
      onEvent,
      onError: vi.fn(),
      onComplete,
      requireBackendIncarnation: true,
      onBackendIncarnation: observed,
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(observed).toHaveBeenCalledWith(null);
    expect(onEvent).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-168-019: fences a changed A2A incarnation without replay", async () => {
    let expected: string | undefined;
    let current = true;
    const observed = (incarnation: string | null) => {
      if (!incarnation) {
        current = false;
        return;
      }
      if (expected && expected !== incarnation) current = false;
      expected = incarnation;
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(createSSEResponse([sseFrame({
        jsonrpc: "2.0", id: "1",
        result: { kind: "status-update", taskId: "t1", contextId: "ctx-1", status: { state: "working" } },
      })], { "x-kubernaut-backend-incarnation": "incarnation-one" }))
      .mockResolvedValueOnce(createSSEResponse([sseFrame({
        jsonrpc: "2.0", id: "2",
        result: { kind: "status-update", taskId: "t1", contextId: "ctx-1", status: { state: "working" } },
      })], { "x-kubernaut-backend-incarnation": "incarnation-two" }));
    const onComplete = vi.fn();

    await streamA2A(buildStreamRequest("first"), {
      onEvent: vi.fn(),
      onError: vi.fn(),
      onComplete,
      requireBackendIncarnation: true,
      onBackendIncarnation: observed,
      isCurrent: () => current,
    });
    await streamA2A(buildStreamRequest("second"), {
      onEvent: vi.fn(),
      onError: vi.fn(),
      onComplete,
      requireBackendIncarnation: true,
      onBackendIncarnation: observed,
      isCurrent: () => current,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(current).toBe(false);
  });

  it("parses a status-update event with metadata.type", async () => {
    const events: A2AEvent[] = [];
    const rpcResponse = {
      jsonrpc: "2.0",
      id: "1",
      result: {
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: {
          state: "working",
          message: { role: "agent", parts: [{ kind: "text", text: "Investigating..." }] },
        },
        metadata: { type: "investigation" },
      },
    };

    vi.spyOn(globalThis, "fetch").mockResolvedValue(createSSEResponse([sseFrame(rpcResponse)]));

    await streamA2A(buildStreamRequest("test"), {
      onEvent: (e) => events.push(e),
      onError: () => {},
      onComplete: () => {},
      maxRetries: 0,
    });

    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe("status-update");
    if (events[0].kind === "status-update") {
      expect(events[0].metadata?.type).toBe("investigation");
    }
  });

  it("handles multiple frames in one chunk", async () => {
    const events: A2AEvent[] = [];
    const frame1 = sseFrame({
      jsonrpc: "2.0", id: "1",
      result: { kind: "status-update", taskId: "t1", contextId: "ctx-1", status: { state: "working" }, metadata: { type: "status" } },
    });
    const frame2 = sseFrame({
      jsonrpc: "2.0", id: "2",
      result: { kind: "artifact-update", taskId: "t1", contextId: "ctx-1", artifact: { artifactId: "a1", parts: [{ kind: "text", text: "Done" }] }, lastChunk: true },
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValue(createSSEResponse([frame1, frame2]));

    await streamA2A(buildStreamRequest("test"), {
      onEvent: (e) => events.push(e),
      onError: () => {},
      onComplete: () => {},
      maxRetries: 0,
    });

    expect(events).toHaveLength(2);
  });

  it("handles partial frames split across chunks", async () => {
    const events: A2AEvent[] = [];
    const fullFrame = sseFrame({
      jsonrpc: "2.0", id: "1",
      result: { kind: "artifact-update", taskId: "t1", contextId: "ctx-1", artifact: { artifactId: "a1", parts: [{ kind: "text", text: "Split" }] }, lastChunk: true },
    });
    const half1 = fullFrame.slice(0, 20);
    const half2 = fullFrame.slice(20);

    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(half1));
        controller.enqueue(new TextEncoder().encode(half2));
        controller.close();
      },
    });
    const response = new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response);

    await streamA2A(buildStreamRequest("test"), {
      onEvent: (e) => events.push(e),
      onError: () => {},
      onComplete: () => {},
      maxRetries: 0,
    });

    expect(events).toHaveLength(1);
    if (events[0].kind === "artifact-update") {
      expect(events[0].artifact.parts[0].text).toBe("Split");
    }
  });

  it("skips malformed JSON frames without crashing", async () => {
    const events: A2AEvent[] = [];
    const badFrame = "data: {not valid json\n\n";
    const goodFrame = sseFrame({
      jsonrpc: "2.0", id: "2",
      result: { kind: "artifact-update", taskId: "t1", contextId: "ctx-1", artifact: { artifactId: "a1", parts: [{ kind: "text", text: "OK" }] }, lastChunk: true },
    });

    const body = badFrame + goodFrame;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(stream, { status: 200 }));

    await streamA2A(buildStreamRequest("test"), {
      onEvent: (e) => events.push(e),
      onError: () => {},
      onComplete: () => {},
      maxRetries: 0,
    });

    expect(events).toHaveLength(1);
  });

  it("ignores empty data: lines and comments", async () => {
    const events: A2AEvent[] = [];
    const body = ": keep-alive\n\ndata:\n\n" + sseFrame({
      jsonrpc: "2.0", id: "1",
      result: { kind: "artifact-update", taskId: "t1", contextId: "ctx-1", artifact: { artifactId: "a1", parts: [{ kind: "text", text: "After" }] }, lastChunk: true },
    });

    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(stream, { status: 200 }));

    await streamA2A(buildStreamRequest("test"), {
      onEvent: (e) => events.push(e),
      onError: () => {},
      onComplete: () => {},
      maxRetries: 0,
    });

    expect(events).toHaveLength(1);
  });

  it("calls onError for JSON-RPC error response", async () => {
    const rpcError = { jsonrpc: "2.0", id: "1", error: { code: -32600, message: "Invalid Request" } };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(createSSEResponse([sseFrame(rpcError)]));

    const onError = vi.fn();
    await streamA2A(buildStreamRequest("test"), {
      onEvent: () => {},
      onError,
      onComplete: () => {},
      maxRetries: 0,
    });

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "Invalid Request" }));
  });

  it("calls onError for 4xx HTTP status (non-retryable)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("Forbidden", { status: 403, statusText: "Forbidden" }));

    const onError = vi.fn();
    await streamA2A(buildStreamRequest("test"), {
      onEvent: () => {},
      onError,
      onComplete: () => {},
      maxRetries: 0,
    });

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "HTTP 403: Forbidden" }));
  });

  it.each([401, 403])("IT-CONSOLE-168-028: fences an active HTTP %s auth rejection without replay or normal error handling", async (status) => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("rejected", { status, statusText: status === 401 ? "Unauthorized" : "Forbidden" }),
    );
    const onAuthenticationRequired = vi.fn();
    const onBackendIncarnation = vi.fn();
    const onError = vi.fn();

    await streamA2A(buildStreamRequest("state-changing investigation"), {
      onEvent: vi.fn(),
      onError,
      onComplete: vi.fn(),
      onAuthenticationRequired,
      onBackendIncarnation,
      requireBackendIncarnation: true,
      maxRetries: 3,
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(onAuthenticationRequired).toHaveBeenCalledOnce();
    expect(onBackendIncarnation).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-168-029: treats a JSON-RPC authentication rejection as a lifecycle rejection", async () => {
    const onAuthenticationRequired = vi.fn();
    const onError = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0",
      id: "1",
      error: { code: -32002, message: "access_denied" },
    })]));

    await streamA2A(buildStreamRequest("investigate"), {
      onEvent: vi.fn(),
      onError,
      onComplete: vi.fn(),
      onAuthenticationRequired,
    });

    expect(onAuthenticationRequired).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("Console #168: does not replay after a 5xx response", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("Error", { status: 502 }))
      .mockResolvedValueOnce(createSSEResponse([sseFrame({
        jsonrpc: "2.0", id: "1",
        result: { kind: "artifact-update", taskId: "t1", contextId: "ctx-1", artifact: { artifactId: "a1", parts: [{ kind: "text", text: "Retried" }] }, lastChunk: true },
      })]));

    const events: A2AEvent[] = [];
    const onReconnecting = vi.fn();
    await streamA2A(buildStreamRequest("test"), {
      onEvent: (e) => events.push(e),
      onError: () => {},
      onComplete: () => {},
      onReconnecting,
      maxRetries: 1,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it("respects abort signal", async () => {
    const controller = new AbortController();
    controller.abort();

    const onEvent = vi.fn();
    const onComplete = vi.fn();
    await streamA2A(buildStreamRequest("test"), {
      onEvent,
      onError: () => {},
      onComplete,
      signal: controller.signal,
      maxRetries: 0,
    });

    expect(onEvent).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-168-039: does not fence the lifecycle when the user aborts an active stream", async () => {
    const controller = new AbortController();
    const onBackendIncarnation = vi.fn();
    const fetchFn = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("The operation was aborted.", "AbortError"));
      }, { once: true });
    }));

    const stream = streamA2A(buildStreamRequest("investigate"), {
      fetchFn,
      onEvent: vi.fn(),
      onError: vi.fn(),
      onComplete: vi.fn(),
      signal: controller.signal,
      requireBackendIncarnation: true,
      onBackendIncarnation,
    });
    controller.abort();
    await stream;

    expect(fetchFn).toHaveBeenCalledOnce();
    expect(onBackendIncarnation).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-168-045: ignores an HTTP auth rejection after the lifecycle becomes stale", async () => {
    let current = true;
    let resolveFetch!: (response: Response) => void;
    const fetchFn = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; }));
    const onAuthenticationRequired = vi.fn();
    const onBackendIncarnation = vi.fn();
    const pending = streamA2A(buildStreamRequest("stale request"), {
      fetchFn,
      onEvent: vi.fn(),
      onError: vi.fn(),
      onComplete: vi.fn(),
      onAuthenticationRequired,
      onBackendIncarnation,
      requireBackendIncarnation: true,
      isCurrent: () => current,
    });

    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
    current = false;
    resolveFetch(new Response("rejected", { status: 401, statusText: "Unauthorized" }));
    await pending;

    expect(onAuthenticationRequired).not.toHaveBeenCalled();
    expect(onBackendIncarnation).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-A2A-010: does not replay when execution is in progress", async () => {
    const transientError = {
      jsonrpc: "2.0",
      id: "1",
      error: { code: -32603, message: "Internal error", data: { error: "task execution is already in progress" } },
    };
    const successFrame = {
      jsonrpc: "2.0",
      id: "2",
      result: { kind: "artifact-update", taskId: "t1", contextId: "ctx-1", artifact: { artifactId: "a1", parts: [{ kind: "text", text: "OK" }] }, lastChunk: true },
    };

    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(createSSEResponse([sseFrame(transientError)]))
      .mockResolvedValueOnce(createSSEResponse([sseFrame(successFrame)]));

    const events: A2AEvent[] = [];
    const onError = vi.fn();
    const onReconnecting = vi.fn();
    await streamA2A(buildStreamRequest("test"), {
      onEvent: (e) => events.push(e),
      onError,
      onComplete: () => {},
      onReconnecting,
      maxRetries: 1,
      preRetryDelayMs: 10,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it("UT-CONSOLE-A2A-011: JSON-RPC -32603 with unrelated error text remains fatal", async () => {
    const fatalError = {
      jsonrpc: "2.0",
      id: "1",
      error: { code: -32603, message: "Internal error", data: { error: "unexpected nil pointer" } },
    };

    vi.spyOn(globalThis, "fetch").mockResolvedValue(createSSEResponse([sseFrame(fatalError)]));

    const onError = vi.fn();
    const onReconnecting = vi.fn();
    await streamA2A(buildStreamRequest("test"), {
      onEvent: () => {},
      onError,
      onComplete: () => {},
      onReconnecting,
      maxRetries: 2,
    });

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "Internal error" }));
    expect(onReconnecting).not.toHaveBeenCalled();
  });

  // ── kubernaut#2096 follow-up (2026-08-11) ───────────────────────────────
  //
  // jordigilh's spike on kubernaut#2096 disproved the original "120s
  // per-model-call timeout" theory (every model call gets a fresh budget;
  // the observed error is "context canceled", which only an explicit
  // ancestor cancel() produces, never a deadline) and pointed at the client
  // disconnecting/retrying the a2a stream mid-investigation as the more
  // likely trigger, deferred as separate follow-up work. A follow-up spike
  // here (real `streamA2A`/`readSSEStream`/`postForSSE` code, only `fetch`
  // mocked -- exactly as jordigilh's spike only faked the boundary
  // `model.LLM`) found the client-side half of a concrete mechanism: before
  // this fix, `streamA2A` resubmitted a byte-identical request (same
  // id/messageId/contextId, no taskId) on *any* non-fatal stream failure,
  // including a genuine mid-investigation network drop. Reading the
  // vendored a2a-go/ADK stack confirmed that resubmission is never
  // deduplicated server-side: neither `a2aproject/a2a-go/v2`'s task manager
  // (keyed off TaskID, which this client never sets, so every call mints a
  // fresh one) nor `google.golang.org/adk`'s executor/runner (no locking
  // keyed off contextId/sessionId at all) would stop a second, independent
  // execution from starting against the same session while the first might
  // still be running -- a real, confirmed duplicate-execution risk
  // regardless of whether it is the exact #2096 mechanism.
  //
  // Fix: `readSSEStream`/`postForSSE` failures the reader detects on its
  // own (idle timeout, read-time network error) after a live response body
  // was already handed back are now "disconnected", not "retryable" --
  // distinct from a server-attested safe-to-resubmit signal (e.g. AF's own
  // "task execution is already in progress" reply, still exercised by
  // UT-CONSOLE-A2A-010 above). `streamA2A` treats "disconnected" as
  // terminal for the stream and does NOT resubmit; it fires
  // `onStreamInterrupted` instead so the caller can tell the user the
  // investigation may still be running rather than silently risking a
  // duplicate.
  it("does NOT resubmit after a mid-stream drop; fires onStreamInterrupted instead", async () => {
    let pullCount = 0;
    const droppedConnectionStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount++;
        if (pullCount === 1) {
          // Mid-frame: no trailing \n\n, so no event is ever parsed from
          // this attempt -- mirrors a real investigation that had already
          // started streaming but hadn't reached a client-visible artifact.
          controller.enqueue(
            new TextEncoder().encode('data: {"jsonrpc":"2.0","id":"1","result":{"kind":"status-update"'),
          );
          return;
        }
        controller.error(new TypeError("network error: connection reset"));
      },
    });
    const droppedResponse = new Response(droppedConnectionStream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(droppedResponse);

    const request = buildStreamRequest("investigate the alert in payments", "ctx-existing");
    const events: A2AEvent[] = [];
    const onError = vi.fn();
    const onComplete = vi.fn();
    const onConnectionLost = vi.fn();
    const onStreamInterrupted = vi.fn();
    await streamA2A(request, {
      onEvent: (e) => events.push(e),
      onError,
      onComplete,
      onConnectionLost,
      onStreamInterrupted,
      maxRetries: 3,
      preRetryDelayMs: 5,
    });

    // Exactly one attempt -- no resubmission of the same task/session identity.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onStreamInterrupted).toHaveBeenCalledTimes(1);
    expect(onConnectionLost).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it("UT-CONSOLE-A2A-012: a retry delay cannot cause investigation replay", async () => {
    const transientError = {
      jsonrpc: "2.0",
      id: "1",
      error: { code: -32603, message: "Internal error", data: { error: "task execution is already in progress" } },
    };
    const successFrame = {
      jsonrpc: "2.0",
      id: "2",
      result: { kind: "artifact-update", taskId: "t1", contextId: "ctx-1", artifact: { artifactId: "a1", parts: [{ kind: "text", text: "Delayed" }] }, lastChunk: true },
    };

    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(createSSEResponse([sseFrame(transientError)]))
      .mockResolvedValueOnce(createSSEResponse([sseFrame(successFrame)]));

    const preRetryDelayMs = 150;
    await streamA2A(buildStreamRequest("test"), {
      onEvent: () => {},
      onError: () => {},
      onComplete: () => {},
      maxRetries: 1,
      preRetryDelayMs,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // kubernaut-console#93 (F-15): an SSE response that never terminates a
  // frame (no "\n\n") must not grow the buffer unboundedly -- it should
  // fail visibly and immediately instead of retrying against a broken/
  // hostile upstream.
  it("UT-CONSOLE-A2A-018: an oversized/never-terminated SSE response surfaces onError and does not retry", async () => {
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(50)));
        // Deliberately never close/terminate a frame -- simulates a
        // misbehaving upstream. readSSEStream's own cap enforcement is
        // what ends this, not stream completion.
      },
    });
    const oversizedResponse = new Response(oversizedStream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(oversizedResponse);
    const onError = vi.fn();
    const onComplete = vi.fn();
    const onConnectionLost = vi.fn();

    await streamA2A(buildStreamRequest("test"), {
      onEvent: () => {},
      onError,
      onComplete,
      onConnectionLost,
      maxRetries: 3,
      maxBufferBytes: 20,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("oversized") }));
    expect(onConnectionLost).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  // kubernaut-console#90 (F-12): a frame that is valid JSON but has neither
  // `.error` nor `.result` previously fell through both checks silently and
  // returned "continue" forever -- invisible until idle timeout.
  it("UT-CONSOLE-A2A-013: calls onError for a JSON-valid frame with neither error nor result (malformed envelope)", async () => {
    const malformedFrame = { jsonrpc: "2.0", id: "1", notification: "something else entirely" };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(createSSEResponse([sseFrame(malformedFrame)]));

    const events: A2AEvent[] = [];
    const onError = vi.fn();
    const onComplete = vi.fn();
    await streamA2A(buildStreamRequest("test"), {
      onEvent: (e) => events.push(e),
      onError,
      onComplete,
      maxRetries: 0,
    });

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("malformed") }));
    expect(events).toHaveLength(0);
    expect(onComplete).not.toHaveBeenCalled();
  });
  // #199: residual stream-lifecycle arms, mirroring the status-stream
  // fences (AC-12): a stale session never replays investigation requests,
  // and an incarnation-gated stream reports the loss on transport failure
  // rather than silently proceeding.
  it("UT-CONSOLE-A2A-019: a stale session never dispatches the stream request", async () => {
    const fetchFn = vi.fn();
    const onError = vi.fn();
    await streamA2A(buildStreamRequest("stale"), {
      fetchFn, onEvent: vi.fn(), onError, onComplete: vi.fn(), isCurrent: () => false,
    });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-A2A-020: a session going stale while the response resolves surfaces no events", async () => {
    let stale = false;
    const fetchFn = vi.fn(async () => {
      stale = true;
      return createSSEResponse([sseFrame({
        jsonrpc: "2.0", id: "1",
        result: { kind: "artifact-update", taskId: "t1", contextId: "ctx-1", artifact: { artifactId: "a1", parts: [{ kind: "text", text: "late" }] } },
      })]);
    });
    const onEvent = vi.fn();
    const onError = vi.fn();
    await streamA2A(buildStreamRequest("stale"), {
      fetchFn, onEvent, onError, onComplete: vi.fn(), isCurrent: () => !stale,
    });
    expect(onEvent).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-A2A-021: an incarnation-gated stream reports the loss when the transport fails before a response", async () => {
    const onBackendIncarnation = vi.fn();
    const onStreamInterrupted = vi.fn();
    await streamA2A(buildStreamRequest("gate"), {
      fetchFn: vi.fn().mockRejectedValue(new TypeError("fetch failed")),
      onEvent: vi.fn(), onError: vi.fn(), onComplete: vi.fn(),
      requireBackendIncarnation: true, onBackendIncarnation, onStreamInterrupted,
      maxRetries: 0,
    });
    expect(onBackendIncarnation).toHaveBeenCalledWith(null);
    expect(onStreamInterrupted).toHaveBeenCalledOnce();
  });

  it("UT-CONSOLE-A2A-022: a non-auth HTTP failure on an incarnation-gated stream reports the incarnation loss", async () => {
    const onBackendIncarnation = vi.fn();
    const onError = vi.fn();
    await streamA2A(buildStreamRequest("gate"), {
      fetchFn: vi.fn().mockResolvedValue(new Response("Bad Request", { status: 400 })),
      onEvent: vi.fn(), onError, onComplete: vi.fn(),
      requireBackendIncarnation: true, onBackendIncarnation,
    });
    expect(onBackendIncarnation).toHaveBeenCalledWith(null);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("UT-CONSOLE-A2A-023: a JSON-RPC auth rejection carries the detail when the message field is empty", async () => {
    const onAuthenticationRequired = vi.fn();
    const onError = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: -32001, message: "", data: { error: "invalid token" } },
    })]));
    await streamA2A(buildStreamRequest("gate-auth"), {
      onEvent: vi.fn(), onError, onComplete: vi.fn(), onAuthenticationRequired,
    });
    // Positive: the empty message falls back to the auth-shaped detail.
    expect(onAuthenticationRequired).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-A2A-024: an empty message with an ordinary error detail stays a plain error, not an auth rejection", async () => {
    const onAuthenticationRequired = vi.fn();
    const onError = vi.fn();
    const onComplete = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: -32001, message: "", data: { error: "quota exceeded" } },
    })]));
    await streamA2A(buildStreamRequest("gate-quota"), {
      onEvent: vi.fn(), onError, onComplete, onAuthenticationRequired,
    });
    // Negative control: only the auth-shaped vocabulary fences the session,
    // and a fatal frame terminates the stream without completing it.
    expect(onAuthenticationRequired).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect(onComplete).not.toHaveBeenCalled();
  });
});

// #497: the JSON-RPC error `data.error` detail cast. The detail feeds the
// auth-rejection and transient probe strings; a truthy non-string must
// abstain to "" (never template-coerce "[object Object]" into the probe),
// and a valid string passes verbatim (ASVS V5.1).
describe("streamA2A error-detail wire string (#497)", () => {
  // No vi.spyOn/vi.mock in this block — fetchFn is injected per test, so
  // no restore hooks are needed (nothing is monkey-patched).

  it("UT-CONSOLE-497-005a: a valid-string data.error detail drives the auth fence when the envelope message is empty", async () => {
    const onAuthenticationRequired = vi.fn();
    const onError = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: -32001, message: "", data: { error: "authentication required" } },
    })]));
    await streamA2A(buildStreamRequest("gate"), {
      fetchFn, onEvent: vi.fn(), onError, onComplete: vi.fn(), onAuthenticationRequired,
    });
    expect(onAuthenticationRequired).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-497-005b: a truthy non-string data.error abstains — the msg-driven fence still fires, no coercion joins the probe", async () => {
    const onAuthenticationRequired = vi.fn();
    const onError = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: -32001, message: "unauthorized", data: { error: { bad: 1 } } },
    })]));
    await streamA2A(buildStreamRequest("gate"), {
      fetchFn, onEvent: vi.fn(), onError, onComplete: vi.fn(), onAuthenticationRequired,
    });
    expect(onAuthenticationRequired).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-497-005c: a non-string detail with non-auth vocabulary stays fatal without the fence", async () => {
    const onAuthenticationRequired = vi.fn();
    const onError = vi.fn();
    const onComplete = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: -32001, message: "quota exceeded", data: { error: { bad: 1 } } },
    })]));
    await streamA2A(buildStreamRequest("gate-quota"), {
      fetchFn, onEvent: vi.fn(), onError, onComplete, onAuthenticationRequired,
    });
    expect(onAuthenticationRequired).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-497-005d: a truthy non-string detail whose coercion WOULD match the transient probe abstains (classified fatal, never interrupted)", async () => {
    // Discriminating vs the pre-fix coercing cast: an ARRAY detail
    // template-coerces to "execution in progress", which matched the
    // transient regex pre-fix; the abstain spelling keeps the frame
    // fatal (streamA2A hard-locks maxRetries = 0 — a transient verdict
    // fires onStreamInterrupted and returns, never a retry loop).
    const onStreamInterrupted = vi.fn();
    const onError = vi.fn();
    const onComplete = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: -32001, message: "task", data: { error: ["execution in progress"] } },
    })]));
    await streamA2A(buildStreamRequest("gate-transient"), {
      fetchFn, onEvent: vi.fn(), onError, onComplete, onStreamInterrupted,
    });
    expect(onStreamInterrupted).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("UT-CONSOLE-497-005h: an empty-string data.error detail abstains like a non-string (the boundary arm)", async () => {
    const onAuthenticationRequired = vi.fn();
    const onError = vi.fn();
    const onComplete = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: -32001, message: "quota exceeded", data: { error: "" } },
    })]));
    await streamA2A(buildStreamRequest("gate-empty-detail"), {
      fetchFn, onEvent: vi.fn(), onError, onComplete, onAuthenticationRequired,
    });
    expect(onAuthenticationRequired).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("UT-CONSOLE-497-005i: a present-but-non-record data field abstains the detail (the isRecord rejected shape)", async () => {
    const onAuthenticationRequired = vi.fn();
    const onError = vi.fn();
    const onComplete = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: -32001, message: "quota exceeded", data: "oops" },
    })]));
    await streamA2A(buildStreamRequest("gate-data-nonrecord"), {
      fetchFn, onEvent: vi.fn(), onError, onComplete, onAuthenticationRequired,
    });
    expect(onAuthenticationRequired).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("UT-CONSOLE-497-005f: a VALID string detail matching the transient probe still classifies transient (pass-through control)", async () => {
    // The abstain must not over-reach: a genuine string detail keeps
    // feeding the probe verbatim — onStreamInterrupted fires (maxRetries
    // is hard-locked to 0, so a transient verdict interrupts, never loops).
    const onStreamInterrupted = vi.fn();
    const onError = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: -32001, message: "task", data: { error: "execution in progress" } },
    })]));
    await streamA2A(buildStreamRequest("gate-transient-valid"), {
      fetchFn, onEvent: vi.fn(), onError, onComplete: vi.fn(), onStreamInterrupted,
    });
    expect(onStreamInterrupted).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-497-005j: a valid non-empty envelope message passes through to the surfaced Error verbatim", async () => {
    const onAuthenticationRequired = vi.fn();
    const onError = vi.fn();
    const onComplete = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: -32001, message: "the workflow failed mid-flight" },
    })]));
    await streamA2A(buildStreamRequest("gate-msg-passthrough"), {
      fetchFn, onEvent: vi.fn(), onError, onComplete, onAuthenticationRequired,
    });
    expect(onAuthenticationRequired).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect((onError.mock.calls[0][0] as Error).message).toBe("the workflow failed mid-flight");
  });

  it("UT-CONSOLE-497-005k: a split-phrase transient classification is pinned (separator parity with the auth probe)", async () => {
    // The transient probe reads `${msg} ${detail}` — the SAME separator
    // spelling the auth probe has always used. A server splitting
    // 'execution in progress' across the two envelope fields classifies
    // transient; the pin prevents silent drift back to concat.
    const onStreamInterrupted = vi.fn();
    const onError = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: -32001, message: "executionin", data: { error: "progress" } },
    })]));
    await streamA2A(buildStreamRequest("gate-split-phrase"), {
      fetchFn, onEvent: vi.fn(), onError, onComplete: vi.fn(), onStreamInterrupted,
    });
    expect(onStreamInterrupted).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-497-005e: a truthy non-string error message abstains — the fatal Error carries the standing fallback, no fence", async () => {
    // Pre-fix the message object template-coerced into the probe strings;
    // the abstain spelling surfaces the wire error fallback (the
    // malformed-envelope path surfaces its own distinct message).
    const onAuthenticationRequired = vi.fn();
    const onError = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: -32001, message: { bad: 1 } },
    })]));
    await streamA2A(buildStreamRequest("gate-msg"), {
      fetchFn, onEvent: vi.fn(), onError, onComplete: vi.fn(), onAuthenticationRequired,
    });
    expect(onAuthenticationRequired).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect((onError.mock.calls[0][0] as Error).message).toBe(WIRE_ERROR_FALLBACK);
  });

  it("UT-CONSOLE-497-005g: an empty-string message abstains to the same fallback (the boundary arm of 005e)", async () => {
    const onAuthenticationRequired = vi.fn();
    const onError = vi.fn();
    const onComplete = vi.fn();
    const fetchFn = vi.fn().mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: -32001, message: "" },
    })]));
    await streamA2A(buildStreamRequest("gate-msg-empty"), {
      fetchFn, onEvent: vi.fn(), onError, onComplete, onAuthenticationRequired,
    });
    expect(onAuthenticationRequired).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    expect((onError.mock.calls[0][0] as Error).message).toBe(WIRE_ERROR_FALLBACK);
  });
});
