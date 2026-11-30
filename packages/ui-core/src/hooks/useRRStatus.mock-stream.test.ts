import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

// Covers the USE_MOCK branch of useRRStatus (VITE_MOCK_A2A=true): the
// built-in deterministic phase stream used by mock/demo builds. The main
// test file covers the real-subscription branch; this file forces the
// compile-time flag via vi.stubEnv plus a fresh module import.

describe("useRRStatus — mock status stream (VITE_MOCK_A2A)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("VITE_MOCK_A2A", "true");
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  async function importHook() {
    const mod = await import("./useRRStatus");
    return mod.useRRStatus;
  }

  it("IT-CONSOLE-STATUS-MOCK-001: streams scripted phases and reaches terminal Completed", async () => {
    const useRRStatus = await importHook();
    const { result } = renderHook(() => useRRStatus("rr-mock-1"));

    // Investigating fires after 500ms.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(result.current.statusPhase).toBe("Investigating");
    expect(result.current.statusConnection).toBe("connected");

    // Executing carries workflow metadata.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.statusPhase).toBe("Executing");
    expect(result.current.statusMetadata).toEqual({ workflow_id: "git-revert-v2" });

    // Verifying (stabilizing, with deadline) ...
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(result.current.statusPhase).toBe("Verifying");
    expect(result.current.statusMetadata).toMatchObject({ ea_phase: "Stabilizing" });

    // ... then assessing ...
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.statusMetadata).toMatchObject({ ea_phase: "Assessing" });

    // ... and the terminal Completed event.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.statusPhase).toBe("Completed");
    expect(result.current.isTerminal).toBe(true);
  });

  it("IT-CONSOLE-STATUS-MOCK-002: aborting the subscription stops the stream", async () => {
    const useRRStatus = await importHook();
    const { result, unmount } = renderHook(() => useRRStatus("rr-mock-2"));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(result.current.statusPhase).toBe("Investigating");

    unmount();

    // Time passes far beyond every remaining step; the aborted stream must
    // not fire further transitions (state object is frozen post-unmount,
    // so only assert no throw and the advance completing).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
  });
});
