import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { subscribeRRStatus, buildStatusSubscribeRequest, StatusStreamError } from "./a2a-status-client";
import { WIRE_ERROR_FALLBACK } from "./wire-string";
import type { StatusSubscribeOptions, RRPhase } from "./a2a-status-client";

function createSSEResponse(frames: string[]): Response {
  const body = frames.join("");
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function sseFrame(data: object): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function delayedSSEResponse(frames: string[], delayMs: number): Response {
  const stream = new ReadableStream({
    async start(controller) {
      for (const frame of frames) {
        await new Promise((r) => setTimeout(r, delayMs));
        controller.enqueue(new TextEncoder().encode(frame));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("buildStatusSubscribeRequest", () => {
  it("UT-CONSOLE-STATUS-001: builds a JSON-RPC 2.0 status/subscribe request", () => {
    const req = buildStatusSubscribeRequest("rr-abc-123");
    expect(req.jsonrpc).toBe("2.0");
    expect(req.method).toBe("status/subscribe");
    expect(req.params.rr_id).toBe("rr-abc-123");
    expect(req.id).toBeDefined();
    // The builder is typed against the generated
    // StatusSubscribeRequest (compile-truth rides tsc -b); the toEqual
    // pins the ratified envelope bytes AND rejects extra members.
    expect(req).toEqual({
      jsonrpc: "2.0",
      id: expect.any(String),
      method: "status/subscribe",
      params: { rr_id: "rr-abc-123" },
    });
  });

  it("UT-CONSOLE-STATUS-002: generates unique ids for sequential requests", () => {
    const req1 = buildStatusSubscribeRequest("rr-1");
    const req2 = buildStatusSubscribeRequest("rr-2");
    expect(req1.id).not.toBe(req2.id);
  });
});

describe("subscribeRRStatus", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    // Restore AFTER the test too: a failed assertion mid-test must not
    // leak fetch spies into later suites in this file.
    vi.restoreAllMocks();
  });

  it("UT-CONSOLE-STATUS-003: sends POST to /a2a/status with correct headers", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", method: "status/update",
        params: { rr_id: "rr-1", phase: "Completed", final: true, timestamp: "2026-06-18T15:00:00Z", metadata: {} },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn() });

    expect(fetchMock).toHaveBeenCalledWith(
      "/a2a/status",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        }),
      })
    );
  });

  it("UT-CONSOLE-STATUS-004: request body contains JSON-RPC status/subscribe with rr_id", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", method: "status/update",
        params: { rr_id: "rr-xyz", phase: "Completed", final: true, timestamp: "2026-06-18T15:00:00Z", metadata: {} },
      })])
    );

    await subscribeRRStatus("rr-xyz", { onPhaseChange: vi.fn(), onError: vi.fn() });

    const body = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(body.jsonrpc).toBe("2.0");
    expect(body.method).toBe("status/subscribe");
    expect(body.params.rr_id).toBe("rr-xyz");
  });

  it("UT-CONSOLE-STATUS-005: parses phase from status/update event and calls onPhaseChange", async () => {
    const onPhaseChange = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", method: "status/update",
        params: { rr_id: "rr-1", phase: "Verifying", final: false, timestamp: "2026-06-18T15:00:00Z", metadata: { stabilization_window: "60s" } },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange, onError: vi.fn() });

    expect(onPhaseChange).toHaveBeenCalledWith("Verifying", { stabilization_window: "60s" });
  });

  it("UT-CONSOLE-STATUS-006: delivers multiple phase transitions in order", async () => {
    const phases: RRPhase[] = [];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Executing", final: false, timestamp: "t1", metadata: {} } }),
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Verifying", final: false, timestamp: "t2", metadata: {} } }),
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Completed", final: true, timestamp: "t3", metadata: {} } }),
      ])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: (p) => phases.push(p), onError: vi.fn() });

    expect(phases).toEqual(["Executing", "Verifying", "Completed"]);
  });

  it("UT-CONSOLE-STATUS-007: calls onTerminal when RR reaches terminal phase", async () => {
    const onTerminal = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", method: "status/update",
        // final:false pins the TERMINAL_PHASES set-membership arm; the
        // final:true arm is pinned by UT-021 (final:true with the
        // non-terminal "SomeNewPhase").
        params: { rr_id: "rr-1", phase: "Completed", final: false, timestamp: "t1", metadata: {} },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn(), onTerminal });

    expect(onTerminal).toHaveBeenCalledWith("Completed");
  });

  it("UT-CONSOLE-STATUS-008: terminal phases include Completed, Failed, TimedOut, Cancelled, Skipped", async () => {
    const terminalPhases: RRPhase[] = ["Completed", "Failed", "TimedOut", "Cancelled", "Skipped"];

    for (const phase of terminalPhases) {
      const onTerminal = vi.fn();
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        createSSEResponse([sseFrame({
          jsonrpc: "2.0", method: "status/update",
          // final:false: the assertion must depend on set membership, not
          // the flag (final:true on every terminal
          // fixture made an emptied TERMINAL_PHASES pass).
          params: { rr_id: "rr-1", phase, final: false, timestamp: "t1", metadata: {} },
        })])
      );

      await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn(), onTerminal });
      expect(onTerminal).toHaveBeenCalledWith(phase);
      vi.restoreAllMocks();
    }
  });

  it("UT-CONSOLE-STATUS-009: does not call onTerminal for non-terminal phases", async () => {
    const onTerminal = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Executing", final: false, timestamp: "t1", metadata: {} } }),
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Verifying", final: false, timestamp: "t2", metadata: {} } }),
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Completed", final: true, timestamp: "t3", metadata: {} } }),
      ])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn(), onTerminal });

    expect(onTerminal).toHaveBeenCalledTimes(1);
    expect(onTerminal).toHaveBeenCalledWith("Completed");
  });

  it("UT-CONSOLE-STATUS-010: retries on 5xx with exponential backoff", async () => {
    vi.useFakeTimers();
    const onReconnecting = vi.fn();
    const onPhaseChange = vi.fn();

    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("Error", { status: 502 }))
      .mockResolvedValueOnce(
        createSSEResponse([sseFrame({
          jsonrpc: "2.0", method: "status/update",
          params: { rr_id: "rr-1", phase: "Completed", final: true, timestamp: "t1", metadata: {} },
        })])
      );

    const promise = subscribeRRStatus("rr-1", { onPhaseChange, onError: vi.fn(), onReconnecting, maxRetries: 1 });
    await vi.advanceTimersByTimeAsync(2000);
    await promise;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onReconnecting).toHaveBeenCalledWith(1);
    expect(onPhaseChange).toHaveBeenCalledWith("Completed", {});
  });

  it("UT-CONSOLE-STATUS-011: calls onError after max retries exhausted", async () => {
    vi.useFakeTimers();
    const onError = vi.fn();

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("Error", { status: 503 }));

    const promise = subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError, maxRetries: 2 });
    await vi.advanceTimersByTimeAsync(20000);
    await promise;

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("retries") }));
  });

  it("UT-CONSOLE-STATUS-012: abort via returned unsubscribe function stops the stream", async () => {
    const controller = new AbortController();
    const onPhaseChange = vi.fn();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, opts) => {
      const signal = (opts as RequestInit).signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    });

    const promise = subscribeRRStatus("rr-1", { onPhaseChange, onError: vi.fn(), signal: controller.signal, maxRetries: 0 });
    controller.abort();
    await promise;

    expect(onPhaseChange).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-STATUS-013: handles JSON-RPC error response (rr_not_found)", async () => {
    const onNotFound = vi.fn();
    const onError = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", id: "1",
        error: { code: -32001, message: "rr_not_found" },
      })])
    );

    await subscribeRRStatus("rr-nonexistent", { onPhaseChange: vi.fn(), onError, onNotFound, maxRetries: 0 });

    expect(onNotFound).toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-STATUS-014: uses custom baseUrl when provided", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", method: "status/update",
        params: { rr_id: "rr-1", phase: "Completed", final: true, timestamp: "t1", metadata: {} },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn(), baseUrl: "https://af.example.com" });

    expect(fetchMock).toHaveBeenCalledWith("https://af.example.com/a2a/status", expect.anything());
  });

  it("UT-CONSOLE-STATUS-015: passes Authorization header when token provided", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", method: "status/update",
        params: { rr_id: "rr-1", phase: "Completed", final: true, timestamp: "t1", metadata: {} },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn(), token: "my-token" });

    const headers = fetchMock.mock.calls[0][1]!.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer my-token");
  });

  it("UT-CONSOLE-STATUS-016: handles partial SSE frames split across chunks", async () => {
    const phases: RRPhase[] = [];
    const fullFrame = sseFrame({
      jsonrpc: "2.0", method: "status/update",
      params: { rr_id: "rr-1", phase: "Verifying", final: false, timestamp: "t1", metadata: {} },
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
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: (p) => phases.push(p), onError: vi.fn() });

    expect(phases).toEqual(["Verifying"]);
  });

  it("UT-CONSOLE-STATUS-017: ignores malformed SSE frames without crashing", async () => {
    const phases: RRPhase[] = [];
    const frames = [
      "data: not-json\n\n",
      sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Completed", final: true, timestamp: "t1", metadata: {} } }),
    ];

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse(frames)
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: (p) => phases.push(p), onError: vi.fn() });

    expect(phases).toEqual(["Completed"]);
  });

  it("UT-CONSOLE-STATUS-018: does not retry on terminal phase received (stream ends cleanly)", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", method: "status/update",
        params: { rr_id: "rr-1", phase: "Completed", final: true, timestamp: "t1", metadata: {} },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn(), maxRetries: 3 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("UT-CONSOLE-STATUS-019: retries on network error (fetch throw)", async () => {
    vi.useFakeTimers();
    const onReconnecting = vi.fn();

    vi.spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(
        createSSEResponse([sseFrame({
          jsonrpc: "2.0", method: "status/update",
          params: { rr_id: "rr-1", phase: "Completed", final: true, timestamp: "t1", metadata: {} },
        })])
      );

    const promise = subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn(), onReconnecting, maxRetries: 1 });
    await vi.advanceTimersByTimeAsync(2000);
    await promise;

    expect(onReconnecting).toHaveBeenCalledWith(1);
  });

  it("UT-CONSOLE-STATUS-020: does not retry when abort signal is raised", async () => {
    const controller = new AbortController();
    const onReconnecting = vi.fn();

    vi.spyOn(globalThis, "fetch").mockRejectedValue(new DOMException("Aborted", "AbortError"));
    controller.abort();

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn(), onReconnecting, signal: controller.signal, maxRetries: 3 });

    expect(onReconnecting).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-STATUS-021: uses final flag to detect terminal (even if phase name is unrecognized)", async () => {
    const onTerminal = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", method: "status/update",
        params: { rr_id: "rr-1", phase: "SomeNewPhase", final: true, timestamp: "t1", metadata: {} },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn(), onTerminal, maxRetries: 0 });

    expect(onTerminal).toHaveBeenCalledWith("SomeNewPhase");
  });

  it("UT-CONSOLE-STATUS-022: handles status/closing event and calls onClosing callback", async () => {
    const onClosing = vi.fn();
    const onPhaseChange = vi.fn();

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Verifying", final: false, timestamp: "t1", metadata: {} } }),
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "token_expiry", reconnect: true } }),
      ])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange, onError: vi.fn(), onClosing, maxRetries: 0 });

    expect(onClosing).toHaveBeenCalledWith("token_expiry");
    expect(onPhaseChange).toHaveBeenCalledWith("Verifying", {});
  });

  it("UT-CONSOLE-STATUS-023: status/closing with reconnect:true triggers retry", async () => {
    vi.useFakeTimers();
    const onReconnecting = vi.fn();
    const onPhaseChange = vi.fn();

    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        createSSEResponse([
          sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "token_expiry", reconnect: true } }),
        ])
      )
      .mockResolvedValueOnce(
        createSSEResponse([
          sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Completed", final: true, timestamp: "t2", metadata: {} } }),
        ])
      );

    const promise = subscribeRRStatus("rr-1", { onPhaseChange, onError: vi.fn(), onReconnecting, maxRetries: 1 });
    await vi.advanceTimersByTimeAsync(2000);
    await promise;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onReconnecting).toHaveBeenCalledWith(1);
  });

  it("UT-CONSOLE-STATUS-024: idle timeout triggers retry when no data received", async () => {
    vi.useFakeTimers();
    const onReconnecting = vi.fn();

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const stream = new ReadableStream({
        start() {
          // never enqueue — simulates dead connection
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    });

    const promise = subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn(), onReconnecting, maxRetries: 1, idleTimeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(5000);
    await promise;

    expect(onReconnecting).toHaveBeenCalledWith(1);
  });

  it("UT-CONSOLE-STATUS-025: passes error code to onError for access_denied", async () => {
    const onError = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", id: "1",
        error: { code: -32002, message: "access_denied" },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError, maxRetries: 0 });

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({
      message: "access_denied",
      code: -32002,
    }));
  });

  it("UT-CONSOLE-STATUS-497-001: a truthy non-string error message abstains — the surfaced error carries the fallback, never the coerced object", async () => {
    // Contract: a non-string message never reaches the probe or the
    // surfaced error.
    const onError = vi.fn();
    const onAuthenticationRequired = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", id: "1",
        error: { code: -32002, message: { bad: 1 } },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError, onAuthenticationRequired, maxRetries: 0 });

    expect(onAuthenticationRequired).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({
      message: WIRE_ERROR_FALLBACK,
      code: -32002,
    }));
  });

  it("UT-CONSOLE-STATUS-497-002: a non-numeric error code abstains to undefined — not_found never misroutes, no coerced code surfaces", async () => {
    // Contract: a malformed code never equals the not_found sentinel.
    const onError = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", id: "1",
        error: { code: { bad: 1 }, message: "boom" },
      })])
    );

    const onNotFound = vi.fn();
    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError, onNotFound, maxRetries: 0 });

    // The malformed code must NOT route to the not_found arm — the
    // cell's name claims it, so the negative is pinned, not implied.
    expect(onNotFound).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({
      message: "boom",
      code: undefined,
    }));
  });

  it("UT-CONSOLE-STATUS-497-003: a closing frame with malformed params is skipped — never a bogus retry — narrowing supersedes the abstain-to-complete variant", async () => {
    // A
    // malformed close fails contract narrowing and is SKIPPED — never a
    // trusted reconnect signal, never a bogus complete.
    const onClosing = vi.fn();
    const onReconnecting = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: { bad: 1 }, reconnect: { bad: 1 } } }),
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "done", reconnect: false } }),
      ])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn(), onClosing, onReconnecting, maxRetries: 3 });

    // Only the legal close fires onClosing; the malformed one never
    // reconnects (continuation proof via the once-with-done assert).
    expect(onClosing).toHaveBeenCalledTimes(1);
    expect(onClosing).toHaveBeenCalledWith("done");
    expect(onReconnecting).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-STATUS-497-004: a wrong-typed final flag fails narrowing — the frame is skipped, never a forged terminal", async () => {
    const onTerminal = vi.fn();
    const onPhaseChange = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({
          jsonrpc: "2.0", method: "status/update",
          params: { rr_id: "rr-1", phase: "Analyzing", timestamp: "t1", final: { bad: 1 }, metadata: {} },
        }),
        // Authorizes the ending (the EOF-recovery contract).
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "done", reconnect: false } }),
      ])
    );

    const onError = vi.fn();
    await subscribeRRStatus("rr-1", { onPhaseChange, onError, onTerminal, maxRetries: 0 });

    // final is a REQUIRED member; a wrong-typed value fails the whole
    // envelope — nothing dispatches, nothing forges a terminal, no error.
    expect(onPhaseChange).not.toHaveBeenCalled();
    expect(onTerminal).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-STATUS-497-005: a non-object metadata payload (string or array) abstains to the empty record", async () => {
    const onPhaseChange = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", method: "status/update",
        params: { rr_id: "rr-1", phase: "Analyzing", timestamp: "t1", final: false, metadata: "not-an-object" },
      }), sseFrame({
        jsonrpc: "2.0", method: "status/update",
        params: { rr_id: "rr-1", phase: "Analyzing", timestamp: "t2", final: false, metadata: ["x"] },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange, onError: vi.fn(), maxRetries: 0 });

    // Both malformed shapes abstain; the array must not masquerade as the
    // record (the shared isRecord accepts arrays). An optional member's
    // malformation never kills the frame.
    expect(onPhaseChange).toHaveBeenNthCalledWith(1, "Analyzing", {});
    expect(onPhaseChange).toHaveBeenNthCalledWith(2, "Analyzing", {});
  });

  it("UT-CONSOLE-STATUS-497-007: an empty-string message abstains to the standing fallback", async () => {
    const onError = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", id: "1",
        error: { code: -32002, message: "" },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError, maxRetries: 0 });

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({
      message: WIRE_ERROR_FALLBACK,
      code: -32002,
    }));
  });

  it("UT-CONSOLE-STATUS-497-008: scalar JSON frames degrade to continue — skipped, never thrown on; a following valid frame still processes", async () => {
    // JSON.parse can return scalars; every field read on the frame is
    // optional access, so a scalar frame is skipped, never thrown on.
    const onPhaseChange = vi.fn();
    const onError = vi.fn();
    const onClosing = vi.fn();
    const onTerminal = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        // Raw scalar frames — the sseFrame helper types to objects, but
        // the wire can carry any JSON value.
        "data: 42\n\n",
        'data: "not-an-object"\n\n',
        "data: null\n\n",
        sseFrame({
          jsonrpc: "2.0", id: "1", method: "status/update",
          params: { rr_id: "rr-1", phase: "Completed", timestamp: "t1", final: true, metadata: {} },
        }),
      ])
    );

    await subscribeRRStatus("rr-1", {
      onPhaseChange, onError, onClosing,
      onTerminal,
      maxRetries: 0,
    });

    // Only the valid frame processed; the scalars were skipped silently.
    expect(onPhaseChange).toHaveBeenCalledTimes(1);
    expect(onPhaseChange).toHaveBeenCalledWith("Completed", {});
    expect(onClosing).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-STATUS-497-009: the nested data.error detail feeds the auth probe with a separator, mirroring the streamA2A twin", async () => {
    // Empty envelope message + the keyword ONLY in the detail: the
    // rejection is DETECTED via the detail, and without the fence
    // callback the surfaced StatusStreamError carries the detail
    // (never empty) — asserted, not claimed.
    const onError = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", id: "1",
        error: { code: -32002, message: "", data: { error: "authentication required" } },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError, maxRetries: 0 });

    expect(onError).toHaveBeenCalledOnce();
    expect((onError.mock.calls[0][0] as StatusStreamError).message).toBe("authentication required");
    expect((onError.mock.calls[0][0] as StatusStreamError).code).toBe(-32002);
  });

  it("UT-CONSOLE-STATUS-497-006: malformed code shapes reachable on the JSON wire abstain to undefined", async () => {
    // JSON cannot carry NaN/Infinity (they serialize to null) — the
    // reachable malformed shapes are null and the string spellings; the
    // Number.isFinite conjunct stays as defense-in-depth for non-JSON
    // entry paths. The cell pins what the wire can actually deliver. A
    // fatal frame ends the stream, so each shape gets its own subscription.
    const onError = vi.fn();
    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock.mockResolvedValueOnce(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "1",
      error: { code: "NaN", message: "boom" },
    })]));
    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError, maxRetries: 0 });
    fetchMock.mockResolvedValueOnce(createSSEResponse([sseFrame({
      jsonrpc: "2.0", id: "2",
      error: { code: null, message: "boom2" },
    })]));
    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError, maxRetries: 0 });

    expect(onError).toHaveBeenNthCalledWith(1, expect.objectContaining({ message: "boom", code: undefined }));
    expect(onError).toHaveBeenNthCalledWith(2, expect.objectContaining({ message: "boom2", code: undefined }));
  });

  // `params.phase` was cast straight to
  // RRPhase with no runtime check; a missing/non-string phase would
  // propagate to onPhaseChange unchecked.
  it("UT-CONSOLE-STATUS-026: calls onError and does not call onPhaseChange when phase is missing/non-string", async () => {
    const onPhaseChange = vi.fn();
    const onError = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", method: "status/update",
        params: { rr_id: "rr-1", phase: null, timestamp: "t1", metadata: {} },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange, onError, maxRetries: 0 });

    expect(onPhaseChange).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("malformed") }));
  });

  it("IT-CONSOLE-168-046: ignores a stale status authentication frame", async () => {
    let current = true;
    const onAuthenticationRequired = vi.fn();
    const onPhaseChange = vi.fn(() => { current = false; });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-stale", phase: "Analyzing", timestamp: "t1", final: false, metadata: {} } }),
        sseFrame({ jsonrpc: "2.0", error: { code: -32002, message: "access_denied" } }),
      ]),
    );

    await subscribeRRStatus("rr-stale", {
      onPhaseChange,
      onError: vi.fn(),
      onAuthenticationRequired,
      isCurrent: () => current,
      maxRetries: 0,
    });

    expect(onPhaseChange).toHaveBeenCalledOnce();
    expect(onAuthenticationRequired).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-STATUS-027: still calls onPhaseChange for an unrecognized-but-string phase (forward compat, not malformed)", async () => {
    const onPhaseChange = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({
        jsonrpc: "2.0", method: "status/update",
        params: { rr_id: "rr-1", phase: "SomeBrandNewPhase", final: false, timestamp: "t1", metadata: {} },
      })])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange, onError: vi.fn(), maxRetries: 0 });

    expect(onPhaseChange).toHaveBeenCalledWith("SomeBrandNewPhase", {});
  });

  // kubernaut-console#93 (F-15): an SSE response that never terminates a
  // frame must not grow the buffer unboundedly -- it should fail visibly
  // and immediately instead of retrying against a broken/hostile upstream.
  it("UT-CONSOLE-STATUS-028: an oversized/never-terminated SSE response surfaces onError and does not retry", async () => {
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(50)));
      },
    });
    const oversizedResponse = new Response(oversizedStream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(oversizedResponse);
    const onError = vi.fn();
    const onPhaseChange = vi.fn();

    await subscribeRRStatus("rr-1", {
      onPhaseChange,
      onError,
      maxRetries: 3,
      maxBufferBytes: 20,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("oversized") }));
    expect(onPhaseChange).not.toHaveBeenCalled();
  });

  // kubernaut-console#96 (F-07): postForSSE's fatal-HTTP-error path (any
  // non-5xx, non-2xx status) and status/closing's reconnect:false path had
  // zero test coverage in this file -- only the 5xx-retryable path was
  // ever exercised.
  it("UT-CONSOLE-STATUS-040: a non-5xx, non-404 HTTP error status calls onError once with no retry", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Forbidden", { status: 403, statusText: "Forbidden" })
    );
    const onError = vi.fn();
    const onReconnecting = vi.fn();

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError, onReconnecting, maxRetries: 3 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("403") }));
    expect(onReconnecting).not.toHaveBeenCalled();
  });

  it.each([401, 403])("IT-CONSOLE-168-030: fences an active HTTP %s status auth rejection without retry", async (status) => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("rejected", { status, statusText: status === 401 ? "Unauthorized" : "Forbidden" }),
    );
    const onAuthenticationRequired = vi.fn();
    const onBackendIncarnation = vi.fn();
    const onError = vi.fn();
    const onReconnecting = vi.fn();

    await subscribeRRStatus("rr-168", {
      onPhaseChange: vi.fn(),
      onError,
      onReconnecting,
      onAuthenticationRequired,
      onBackendIncarnation,
      requireBackendIncarnation: true,
      maxRetries: 3,
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(onAuthenticationRequired).toHaveBeenCalledOnce();
    expect(onBackendIncarnation).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onReconnecting).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-168-031: fences a status-stream access_denied application rejection", async () => {
    const onAuthenticationRequired = vi.fn();
    const onError = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(createSSEResponse([sseFrame({
      jsonrpc: "2.0",
      id: "1",
      error: { code: -32002, message: "access_denied" },
    })]));

    await subscribeRRStatus("rr-168", {
      onPhaseChange: vi.fn(),
      onError,
      onAuthenticationRequired,
      maxRetries: 0,
    });

    expect(onAuthenticationRequired).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-STATUS-041: a persistent HTTP 404 is treated as service_unavailable (retried), not a JSON-RPC not_found", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Not Found", { status: 404, statusText: "Not Found" })
    );
    const onError = vi.fn();
    const onNotFound = vi.fn();

    const promise = subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError, onNotFound, maxRetries: 2 });
    await vi.advanceTimersByTimeAsync(20000);
    await promise;

    // Retried across all attempts (service_unavailable keeps looping)...
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // ...but since it was never a genuine JSON-RPC rr_not_found signal,
    // onNotFound must not fire -- it's a transport-level 404, not an
    // attested "this RR doesn't exist".
    expect(onNotFound).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("retries") }));
  });

  it("UT-CONSOLE-STATUS-042: status/closing with reconnect:false ends the stream cleanly without retrying", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "server_shutdown", reconnect: false } }),
      ])
    );
    const onReconnecting = vi.fn();
    const onClosing = vi.fn();

    await subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn(), onClosing, onReconnecting, maxRetries: 3 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onClosing).toHaveBeenCalledWith("server_shutdown");
    expect(onReconnecting).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-STATUS-043: aborting during the retry backoff wait stops before the next attempt fires", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("Error", { status: 503 }));
    const onError = vi.fn();
    const onReconnecting = vi.fn();

    const promise = subscribeRRStatus("rr-1", {
      onPhaseChange: vi.fn(),
      onError,
      onReconnecting,
      signal: controller.signal,
      maxRetries: 3,
    });

    // Let the first attempt fail and the backoff sleep begin, then abort
    // mid-sleep -- before the second attempt's fetch would fire.
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await vi.advanceTimersByTimeAsync(20000);
    await promise;

    expect(onReconnecting).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});

// #199: residual stream-lifecycle arms. Each case is a session-fence or
// backend-contract behavior, not a counter move: a replaced host session
// never surfaces successor-phase data (AC-12), the incarnation contract gate
// rejects unattributed streams, and malformed frames degrade without
// inventing payloads.
describe("subscribeRRStatus residual lifecycle arms (#199)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("UT-CONSOLE-STATUS-044: a stale session never dispatches the subscribe POST", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Executing", timestamp: "t1", final: false, metadata: {} } })]),
    );
    const onPhaseChange = vi.fn();
    const onError = vi.fn();

    await subscribeRRStatus("rr-1", { onPhaseChange, onError, isCurrent: () => false });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(onPhaseChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-STATUS-045: a session that goes stale while headers arrive surfaces no phase data", async () => {
    let stale = false;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      // The host replaces the provider between the POST resolving and the
      // client inspecting the response.
      stale = true;
      return createSSEResponse([sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Executing", timestamp: "t1", final: false, metadata: {} } })]);
    });
    const onPhaseChange = vi.fn();
    const onError = vi.fn();
    const onReconnecting = vi.fn();

    await subscribeRRStatus("rr-1", { onPhaseChange, onError, onReconnecting, maxRetries: 0, isCurrent: () => !stale });

    expect(onPhaseChange).not.toHaveBeenCalled();
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("UT-CONSOLE-STATUS-046: the incarnation contract gate fences unattributed streams without an error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Executing", timestamp: "t1", final: false, metadata: {} } })]),
    );
    const onBackendIncarnation = vi.fn();
    const onPhaseChange = vi.fn();
    const onError = vi.fn();

    await subscribeRRStatus("rr-1", {
      onPhaseChange,
      onError,
      requireBackendIncarnation: true,
      onBackendIncarnation,
      maxRetries: 3,
    });

    expect(onBackendIncarnation).toHaveBeenCalledWith(null);
    expect(onPhaseChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-STATUS-047: a validated incarnation observation flows to the lifecycle before any phase", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(
              sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Executing", timestamp: "t1", final: false, metadata: {} } }),
            ));
            controller.close();
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream", "x-kubernaut-backend-incarnation": "af-abc123" } },
      ),
    );
    const order: string[] = [];
    const onBackendIncarnation = vi.fn(() => order.push("incarnation"));
    const onPhaseChange = vi.fn(() => order.push("phase"));

    await subscribeRRStatus("rr-1", {
      onPhaseChange,
      onError: vi.fn(),
      requireBackendIncarnation: true,
      onBackendIncarnation,
    });

    expect(onBackendIncarnation).toHaveBeenCalledWith("af-abc123");
    expect(onPhaseChange).toHaveBeenCalledWith("Executing", {});
    expect(order).toEqual(["incarnation", "phase"]);
  });

  it("UT-CONSOLE-STATUS-048: a frame without params is ignored and a phase without metadata defaults to an empty record", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        // No params: the frame is skipped, never crash-mapped into a phase.
        sseFrame({ jsonrpc: "2.0", method: "status/update" }),
        // Fixture is contract-legal (timestamp/final are required
        // members of the ratified StatusUpdateParams); the cell's objective
        // — metadata-defaulting — is unchanged.
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Verifying", timestamp: "t1", final: false } }),
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "done", reconnect: false } }),
      ]),
    );
    const onPhaseChange = vi.fn();
    const onError = vi.fn();

    await subscribeRRStatus("rr-1", { onPhaseChange, onError });

    expect(onPhaseChange).toHaveBeenCalledTimes(1);
    expect(onPhaseChange).toHaveBeenCalledWith("Verifying", {});
    expect(onError).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-STATUS-049: a required incarnation contract reports the loss when the transport fails before a response", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const onBackendIncarnation = vi.fn();
    const onError = vi.fn();

    await subscribeRRStatus("rr-1", {
      onPhaseChange: vi.fn(),
      onError,
      requireBackendIncarnation: true,
      onBackendIncarnation,
      maxRetries: 0,
    });

    expect(onBackendIncarnation).toHaveBeenCalledWith(null);
    expect(onError).toHaveBeenCalled();
  });

  it("UT-CONSOLE-STATUS-050: a non-auth HTTP failure on an incarnation-gated stream reports the incarnation loss", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("Bad Request", { status: 400 }));
    const onBackendIncarnation = vi.fn();
    const onError = vi.fn();

    await subscribeRRStatus("rr-1", {
      onPhaseChange: vi.fn(),
      onError,
      requireBackendIncarnation: true,
      onBackendIncarnation,
    });

    expect(onBackendIncarnation).toHaveBeenCalledWith(null);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  // An unset overallPhase is server-reachable (the backend
  // passes string(rr.Status.OverallPhase) through with no omitempty on the
  // SSE wire type; a brand-new RR pre-first-reconcile emits phase:"" and the
  // OAS deliberately declined minLength). The frame is skipped — never a
  // false-fatal on subscribe-to-brand-new-RR.
  it("UT-CONSOLE-STATUS-051: a status/update with phase:\"\" is skipped and the stream continues", async () => {
    const phases: string[] = [];
    const onError = vi.fn();
    const onClosing = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "", timestamp: "t1", final: false, metadata: {} } }),
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Analyzing", timestamp: "t2", final: false, metadata: {} } }),
        // Authorizes the ending: an accepted non-reconnectable close (the
        // EOF-recovery contract retries an UNRESOLVED ending instead).
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "done", reconnect: false } }),
      ])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange: (p) => phases.push(p), onClosing, onError, maxRetries: 0 });

    expect(phases).toEqual(["Analyzing"]);
    expect(onClosing).toHaveBeenCalledWith("done");
    expect(onError).not.toHaveBeenCalled();
  });

  // Ordering pin: the empty-phase skip runs BEFORE the
  // final/terminal check — phase:"" with final:true is contradictory server
  // output (the backend derives final from IsTerminalPhase, false for "")
  // and is skipped whole, never dispatched as a terminal.
  it("UT-CONSOLE-STATUS-052: a status/update with phase:\"\" AND final:true is skipped whole, never terminal", async () => {
    const onPhaseChange = vi.fn();
    const onTerminal = vi.fn();
    const onError = vi.fn();
    const onClosing = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "", timestamp: "t1", final: true, metadata: {} } }),
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "done", reconnect: false } }),
      ])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange, onError, onTerminal, onClosing, maxRetries: 0 });

    expect(onPhaseChange).not.toHaveBeenCalled();
    expect(onTerminal).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    // Continuation proof: the stream kept reading past the skipped frame —
    // a "complete"-instead-of-"continue" regression fails here.
    expect(onClosing).toHaveBeenCalledWith("done");
  });

  // Closing-lane narrowing: a malformed close is never a
  // trusted reconnect signal — non-boolean reconnect fails narrowing, the
  // frame is skipped, and no resubscription fires on its account. The
  // clock is advanced so a retryable regression resolves the retry loop
  // and fails the fetch-count assertion cleanly instead of hanging on a
  // frozen clock.
  it("UT-CONSOLE-STATUS-053: a status/closing with malformed params is skipped without retrying", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "token_expiry", reconnect: "yes" } }),
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "done", reconnect: false } }),
      ])
    );
    const onClosing = vi.fn();
    const onReconnecting = vi.fn();

    const promise = subscribeRRStatus("rr-1", { onPhaseChange: vi.fn(), onError: vi.fn(), onClosing, onReconnecting, maxRetries: 3 });
    await vi.advanceTimersByTimeAsync(8000);
    await promise;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onClosing).toHaveBeenCalledTimes(1);
    expect(onClosing).toHaveBeenCalledWith("done");
    expect(onReconnecting).not.toHaveBeenCalled();
  });

  // Update-lane narrowing: a status/update whose params
  // lose a REQUIRED member the cell exercises (final, timestamp) fails
  // narrowing and is skipped — never dispatched on a partially-trusted
  // envelope — the delta vs the previous truthiness path, which
  // dispatched these frames. (The rr_id arms are probed by UT-060.)
  it("UT-CONSOLE-STATUS-055: a status/update missing required params members is skipped, never dispatched", async () => {
    const onPhaseChange = vi.fn();
    const onError = vi.fn();
    const onClosing = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Executing", timestamp: "t1" } }),
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Verifying", final: false } }),
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "done", reconnect: false } }),
      ])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange, onError, onClosing, maxRetries: 0 });

    expect(onPhaseChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    // Continuation proof : the stream kept reading past
    // both skipped frames.
    expect(onClosing).toHaveBeenCalledWith("done");
  });

  // A present-but-non-record params
  // (string/number/array) is genuinely malformed server output — fatal with
  // onError, never a silent narrowing skip. Absent params still skips
  // (UT-048); a record with a non-string phase stays fatal (UT-026).
  it("UT-CONSOLE-STATUS-056: a status/update with non-record params is fatal, not a silent skip", async () => {
    const onPhaseChange = vi.fn();
    const onError = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: "garbage" }),
      ])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange, onError, maxRetries: 0 });

    expect(onPhaseChange).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("malformed") }));
  });

  // A well-formed frame for a
  // DIFFERENT RR never applies to this subscription — the OAS calls rr_id
  // "The subscribed RemediationRequest id".
  it("UT-CONSOLE-STATUS-061: a status/update with a foreign rr_id is skipped, never applied", async () => {
    const onPhaseChange = vi.fn();
    const onTerminal = vi.fn();
    const onError = vi.fn();
    const onClosing = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-OTHER", phase: "Completed", timestamp: "t1", final: true, metadata: {} } }),
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "done", reconnect: false } }),
      ])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange, onTerminal, onClosing, onError, maxRetries: 0 });

    expect(onPhaseChange).not.toHaveBeenCalled();
    expect(onTerminal).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    // Continuation proof: the stream kept reading past the foreign frame.
    expect(onClosing).toHaveBeenCalledWith("done");
  });

  // EOF-recovery (CodeRabbit PR review): a refused malformed frame must
  // not turn the stream's clean EOF into successful completion — the
  // attempt retries within the existing budget WITHOUT trusting the
  // refused frame (no onClosing, no terminal from it); after the budget,
  // the honest connection-lost error surfaces.
  it("UT-CONSOLE-STATUS-062: EOF after a refused malformed closing frame retries within the budget", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        createSSEResponse([
          sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Executing", timestamp: "t1", final: false, metadata: {} } }),
          // reconnect:true but a malformed reason — refused; the server
          // then closes the stream cleanly (EOF).
          sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reconnect: true, reason: 42 } }),
        ])
      )
      .mockResolvedValueOnce(
        createSSEResponse([
          sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Completed", timestamp: "t2", final: true, metadata: {} } }),
        ])
      );
    const onPhaseChange = vi.fn();
    const onTerminal = vi.fn();
    const onClosing = vi.fn();
    const onError = vi.fn();

    const promise = subscribeRRStatus("rr-1", { onPhaseChange, onTerminal, onClosing, onError, maxRetries: 1 });
    await vi.advanceTimersByTimeAsync(4000);
    await promise;

    // The EOF after the refused frame was retried; the second attempt's
    // terminal Completed resolved the subscription.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onPhaseChange).toHaveBeenCalledWith("Executing", {});
    expect(onTerminal).toHaveBeenCalledWith("Completed");
    // The refused frame was never trusted: no onClosing from it.
    expect(onClosing).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  // EOF-recovery budget arm: when every attempt ends as an unresolved
  // skip + EOF, the honest connection-lost error surfaces (never a
  // silent success).
  it("UT-CONSOLE-STATUS-063: unresolved skip + EOF exhausts the budget and surfaces the error", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Executing", timestamp: "t1", final: false, metadata: {} } }),
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reconnect: true, reason: 42 } }),
      ])
    );
    const onPhaseChange = vi.fn();
    const onError = vi.fn();

    const promise = subscribeRRStatus("rr-1", { onPhaseChange, onError, maxRetries: 1 });
    await vi.advanceTimersByTimeAsync(8000);
    await promise;

    expect(onPhaseChange).toHaveBeenCalledWith("Executing", {});
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("retries") }));
  });

  // Absent-or-null params abstention: `params: null` is the
  // near-miss between UT-048's absent-params skip and UT-056's
  // string-params fatal — it skips, symmetric with the closing lane and
  // the previous truthiness behavior.
  it("UT-CONSOLE-STATUS-057: a status/update with params:null is skipped, not fatal", async () => {
    const onPhaseChange = vi.fn();
    const onError = vi.fn();
    const onClosing = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: null }),
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "done", reconnect: false } }),
      ])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange, onError, onClosing, maxRetries: 0 });

    expect(onPhaseChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    // Continuation proof.
    expect(onClosing).toHaveBeenCalledWith("done");
  });

  // Null metadata is the JSON-RPC absent idiom — the frame
  // still dispatches (with {} metadata), including a TERMINAL frame; a
  // whole-frame skip would strand the stream in non-terminal limbo.
  it("UT-CONSOLE-STATUS-058: a status/update with metadata:null dispatches with empty metadata, terminal included", async () => {
    const onPhaseChange = vi.fn();
    const onTerminal = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Verifying", timestamp: "t1", final: false, metadata: null } }),
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Completed", timestamp: "t2", final: true, metadata: null } }),
      ])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange, onTerminal, onError: vi.fn(), maxRetries: 0 });

    expect(onPhaseChange).toHaveBeenNthCalledWith(1, "Verifying", {});
    expect(onPhaseChange).toHaveBeenNthCalledWith(2, "Completed", {});
    expect(onTerminal).toHaveBeenCalledWith("Completed");
  });

  // The OAS declares rr_id minLength: 1 ("never empty — the
  // subscribe request rejects an empty rr_id"); an empty rr_id fails
  // narrowing and the frame is skipped, consistent with the other
  // rejected shapes.
  it("UT-CONSOLE-STATUS-059: a status/update with an empty rr_id is skipped, never dispatched", async () => {
    const onPhaseChange = vi.fn();
    const onError = vi.fn();
    const onClosing = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame({ jsonrpc: "2.0", method: "status/update", params: { rr_id: "", phase: "Executing", timestamp: "t1", final: false, metadata: {} } }),
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "done", reconnect: false } }),
      ])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange, onError, onClosing, maxRetries: 0 });

    expect(onPhaseChange).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    // Continuation proof.
    expect(onClosing).toHaveBeenCalledWith("done");
  });

  // The narrowing guards' remaining rejection branches, table-
  // driven — each shape must skip the frame with NO dispatch and NO error
  // (complements 048 absent-params, 053 malformed reconnect, 055 required-
  // member loss, 056 string params, 057 null params, 059 empty rr_id).
  // Non-record metadata is NOT here — it abstains to the empty record
  // (abstention pinned by UT-CONSOLE-STATUS-497-005).
  it.each([
    ["update: wrong-typed final", { jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Completed", timestamp: "t1", final: "true", metadata: {} } }],
    ["update: absent rr_id", { jsonrpc: "2.0", method: "status/update", params: { phase: "Executing", timestamp: "t1", final: false, metadata: {} } }],
    ["update: non-string rr_id", { jsonrpc: "2.0", method: "status/update", params: { rr_id: 42, phase: "Executing", timestamp: "t1", final: false, metadata: {} } }],
    // Terminal-phase skip pin: a terminal phase losing a
    // required member is skipped WHOLE — the TERMINAL_PHASES backstop
    // never sees it; the narrowing-over-set outcome.
    ["update: terminal phase with missing final", { jsonrpc: "2.0", method: "status/update", params: { rr_id: "rr-1", phase: "Completed", timestamp: "t1", metadata: {} } }],
    ["closing: missing reconnect", { jsonrpc: "2.0", method: "status/closing", params: { reason: "token_expiry" } }],
    ["closing: non-string reason", { jsonrpc: "2.0", method: "status/closing", params: { reason: 42, reconnect: true } }],
    // Closing-lane isRecord arms: absent/null/non-record
    // params — guard removal would throw inside readSSEStream's try (a
    // swallowed TypeError → disconnected → silent retry).
    ["closing: absent params", { jsonrpc: "2.0", method: "status/closing" }],
    ["closing: null params", { jsonrpc: "2.0", method: "status/closing", params: null }],
    ["closing: string params", { jsonrpc: "2.0", method: "status/closing", params: "garbage" }],
  ])("UT-CONSOLE-STATUS-060: %s is skipped, never dispatched, never fatal", async (_label, frame) => {
    const onPhaseChange = vi.fn();
    const onTerminal = vi.fn();
    const onClosing = vi.fn();
    const onError = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      createSSEResponse([
        sseFrame(frame),
        // Continuation proof: a legal close AFTER the
        // rejected frame must fire onClosing exactly once — a
        // "complete"-instead-of-"continue" regression on the skip arm, or a
        // dispatched rejected close, both fail the once-with-"done" assert.
        sseFrame({ jsonrpc: "2.0", method: "status/closing", params: { reason: "done", reconnect: false } }),
      ])
    );

    await subscribeRRStatus("rr-1", { onPhaseChange, onTerminal, onClosing, onError, maxRetries: 0 });

    expect(onPhaseChange).not.toHaveBeenCalled();
    expect(onTerminal).not.toHaveBeenCalled();
    expect(onClosing).toHaveBeenCalledTimes(1);
    expect(onClosing).toHaveBeenCalledWith("done");
    expect(onError).not.toHaveBeenCalled();
  });
});
