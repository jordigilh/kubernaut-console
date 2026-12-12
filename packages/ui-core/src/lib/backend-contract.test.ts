import { describe, expect, it, vi } from "vitest";
import {
  CONSOLE_CONTRACT_PATH,
  BackendContractUnavailableError,
  isValidBackendIncarnation,
  readBackendIncarnation,
} from "./backend-contract";

describe("backend incarnation contract", () => {
  it("UT-CONSOLE-168-020: reads the opaque incarnation without sending browser credentials", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response(JSON.stringify({ backend_incarnation: "process-2026-11-06" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));

    await expect(readBackendIncarnation({ baseUrl: "", fetchFn })).resolves.toBe("process-2026-11-06");
    expect(fetchFn).toHaveBeenCalledWith(CONSOLE_CONTRACT_PATH, expect.objectContaining({
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
    }));
    expect(fetchFn.mock.calls[0][1]?.headers).toEqual({ Accept: "application/json" });
  });

  it.each([
    ["", false],
    ["contains spaces", false],
    ["/path", false],
    ["valid.process~1", true],
  ])("UT-CONSOLE-168-021: validates incarnation %s", (value, expected) => {
    expect(isValidBackendIncarnation(value)).toBe(expected);
  });

  it("UT-CONSOLE-168-022: rejects unavailable, malformed and invalid contract responses", async () => {
    await expect(readBackendIncarnation({
      fetchFn: vi.fn().mockResolvedValue(new Response(null, { status: 503 })),
    })).rejects.toThrow(/HTTP 503/);

    await expect(readBackendIncarnation({
      fetchFn: vi.fn().mockResolvedValue(new Response("not-json", { status: 200 })),
    })).rejects.toThrow(/invalid JSON/);

    await expect(readBackendIncarnation({
      fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({ backend_incarnation: "bad value" }), { status: 200 })),
    })).rejects.toThrow(/invalid incarnation/);
  });

  it("UT-CONSOLE-168-042: aborts a contract check that stalls before headers", async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));

    const pending = readBackendIncarnation({ fetchFn, timeoutMs: 50 });
    const assertion = expect(pending).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(50);

    await assertion;
    expect((fetchFn.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    vi.useRealTimers();
  });

  it("UT-CONSOLE-168-043: aborts a contract body that stalls after headers", async () => {
    vi.useFakeTimers();
    const body = new ReadableStream<Uint8Array>({ start() {} });
    const fetchFn = vi.fn().mockResolvedValue(new Response(body, { status: 200 }));

    const pending = readBackendIncarnation({ fetchFn, timeoutMs: 50 });
    const assertion = expect(pending).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(50);

    await assertion;
    expect((fetchFn.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    vi.useRealTimers();
  });

  // #199: residual transport arms — a genuine transport failure is wrapped
  // into the contract error type, an upstream contract error is rethrown
  // verbatim, and a JSON body that is not an object never reaches pattern
  // validation (fail-closed backend lifecycle check, AC-12/SA-11).
  it("UT-CONSOLE-199-BC-01: wraps a generic transport failure as a contract-unavailable error", async () => {
    await expect(readBackendIncarnation({
      fetchFn: vi.fn().mockRejectedValue(new TypeError("fetch failed")),
    })).rejects.toThrow(BackendContractUnavailableError);
  });

  it("UT-CONSOLE-199-BC-02: rethrows an upstream contract error without re-wrapping it", async () => {
    const upstream = new BackendContractUnavailableError("upstream contract read refused");
    // Identity, not message: a re-wrap that preserved the message must fail.
    const thrown = await readBackendIncarnation({
      fetchFn: vi.fn().mockRejectedValue(upstream),
    }).then(() => undefined, (error: unknown) => error);
    expect(thrown).toBe(upstream);
  });

  it("UT-CONSOLE-199-BC-03: a JSON body that is not a record is rejected as an invalid incarnation", async () => {
    await expect(readBackendIncarnation({
      fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify("process-2026-11-06"), { status: 200 })),
    })).rejects.toThrow(/invalid incarnation/);
  });
});
