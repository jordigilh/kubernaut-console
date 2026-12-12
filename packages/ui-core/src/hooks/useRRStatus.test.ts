import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useRRStatus } from "./useRRStatus";
import { AuthContext } from "../providers/auth";
import type { subscribeRRStatus } from "../lib/a2a-status-client";

type RRStatusOpts = Parameters<typeof subscribeRRStatus>[1];

vi.mock("../lib/a2a-status-client", () => ({
  subscribeRRStatus: vi.fn(),
}));

describe("useRRStatus — Integration Tests", () => {
  let mockSubscribe: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    const mod = await import("../lib/a2a-status-client");
    mockSubscribe = vi.mocked(mod.subscribeRRStatus);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("IT-CONSOLE-STATUS-001: does not subscribe when rrId is undefined", () => {
    renderHook(() => useRRStatus(undefined));
    expect(mockSubscribe).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-STATUS-002: subscribes when rrId transitions from undefined to a value", () => {
    mockSubscribe.mockImplementation(async () => {});
    const { rerender } = renderHook(({ rrId }) => useRRStatus(rrId), {
      initialProps: { rrId: undefined as string | undefined },
    });

    expect(mockSubscribe).not.toHaveBeenCalled();

    rerender({ rrId: "rr-abc-123" });
    expect(mockSubscribe).toHaveBeenCalledWith("rr-abc-123", expect.anything());
  });

  it("IT-CONSOLE-STATUS-003: onPhaseChange drives statusPhase state", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Verifying", { stabilization_window: "60s" });
    });

    const { result } = renderHook(() => useRRStatus("rr-1"));

    await waitFor(() => {
      expect(result.current.statusPhase).toBe("Verifying");
    });
  });

  it("IT-CONSOLE-STATUS-004: statusPhase updates on each phase transition", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Executing", {});
      opts.onPhaseChange("Verifying", {});
    });

    const { result } = renderHook(() => useRRStatus("rr-1"));

    await waitFor(() => {
      expect(result.current.statusPhase).toBe("Verifying");
    });
  });

  // Found 2026-12-09 (fleet lane): a terminal RR alone is not proof anything
  // was executed — discovery failure / an unmatched interactive session also
  // completes the RR with nothing executed. sawExecutionPhase is the
  // observed-progression signal callers need to tell the two apart.
  it("IT-CONSOLE-STATUS-021: sawExecutionPhase stays false when the RR goes terminal without an execution phase", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
      opts.onPhaseChange("Completed", {});
      opts.onTerminal?.("Completed");
    });

    const { result } = renderHook(() => useRRStatus("rr-1"));

    await waitFor(() => {
      expect(result.current.isTerminal).toBe(true);
    });
    expect(result.current.statusPhase).toBe("Completed");
    expect(result.current.sawExecutionPhase).toBe(false);
  });

  it("IT-CONSOLE-STATUS-022: sawExecutionPhase becomes true on AwaitingApproval/Executing/Verifying", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
      opts.onPhaseChange("AwaitingApproval", {});
      opts.onPhaseChange("Executing", {});
      opts.onPhaseChange("Verifying", {});
      opts.onPhaseChange("Completed", {});
      opts.onTerminal?.("Completed");
    });

    const { result } = renderHook(() => useRRStatus("rr-1"));

    await waitFor(() => {
      expect(result.current.isTerminal).toBe(true);
    });
    expect(result.current.sawExecutionPhase).toBe(true);
  });

  it("IT-CONSOLE-STATUS-023: sawExecutionPhase resets when the rrId changes", async () => {
    // Only the first subscription delivers an execution phase; the second
    // RR's stream stays silent so the reset is observable.
    mockSubscribe.mockImplementationOnce(async (_rrId, opts) => {
      opts.onPhaseChange("Executing", {});
    });
    mockSubscribe.mockImplementationOnce(async () => {});

    const { result, rerender } = renderHook(({ rrId }) => useRRStatus(rrId), {
      initialProps: { rrId: "rr-1" as string | undefined },
    });

    await waitFor(() => {
      expect(result.current.sawExecutionPhase).toBe(true);
    });

    rerender({ rrId: "rr-2" });

    await waitFor(() => {
      expect(result.current.sawExecutionPhase).toBe(false);
    });
  });

  it("IT-CONSOLE-STATUS-005: onTerminal sets isTerminal to true", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Completed", {});
      opts.onTerminal?.("Completed");
    });

    const { result } = renderHook(() => useRRStatus("rr-1"));

    await waitFor(() => {
      expect(result.current.isTerminal).toBe(true);
    });
  });

  it("IT-CONSOLE-STATUS-006: does not re-subscribe after terminal phase", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Completed", {});
      opts.onTerminal?.("Completed");
    });

    const { result, rerender } = renderHook(({ rrId }) => useRRStatus(rrId), {
      initialProps: { rrId: "rr-1" as string | undefined },
    });

    await waitFor(() => {
      expect(result.current.isTerminal).toBe(true);
    });

    mockSubscribe.mockClear();
    rerender({ rrId: "rr-1" });
    expect(mockSubscribe).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-STATUS-007: re-subscribes when rrId changes to a different value", async () => {
    mockSubscribe.mockImplementation(async () => {});

    const { rerender } = renderHook(({ rrId }) => useRRStatus(rrId), {
      initialProps: { rrId: "rr-1" as string | undefined },
    });

    expect(mockSubscribe).toHaveBeenCalledTimes(1);

    rerender({ rrId: "rr-2" });
    expect(mockSubscribe).toHaveBeenCalledTimes(2);
    expect(mockSubscribe).toHaveBeenLastCalledWith("rr-2", expect.anything());
  });

  it("IT-CONSOLE-STATUS-008: onReconnecting sets statusConnection to 'reconnecting' after prior phase", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
      opts.onReconnecting?.(1);
    });

    const { result } = renderHook(() => useRRStatus("rr-1"));

    await waitFor(() => {
      expect(result.current.statusConnection).toBe("reconnecting");
    });
  });

  it("IT-CONSOLE-STATUS-008b: onReconnecting before first phase does not flash reconnecting", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onReconnecting?.(1);
    });

    const { result } = renderHook(() => useRRStatus("rr-1"));

    await waitFor(() => {
      expect(mockSubscribe).toHaveBeenCalled();
    });
    expect(result.current.statusConnection).toBe("idle");
  });

  it("IT-CONSOLE-STATUS-009: onError sets statusConnection to 'error' after prior connection", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
      opts.onError(new Error("connection failed"));
    });

    const { result } = renderHook(() => useRRStatus("rr-1"));

    await waitFor(() => {
      expect(result.current.statusConnection).toBe("error");
    });
  });

  it("IT-CONSOLE-STATUS-010: statusConnection is 'connected' after successful phase event", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
    });

    const { result } = renderHook(() => useRRStatus("rr-1"));

    await waitFor(() => {
      expect(result.current.statusConnection).toBe("connected");
    });
  });

  it("IT-CONSOLE-STATUS-011: aborts subscription on unmount", async () => {
    let capturedSignal: AbortSignal | undefined;
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      capturedSignal = opts.signal;
      await new Promise(() => {});
    });

    const { unmount } = renderHook(() => useRRStatus("rr-1"));
    await act(async () => {});

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    unmount();
    expect(capturedSignal!.aborted).toBe(true);
  });

  it("IT-CONSOLE-STATUS-012: resets state when rrId changes", async () => {
    let callCount = 0;
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      callCount++;
      if (callCount === 1) {
        opts.onPhaseChange("Verifying", {});
      }
    });

    const { result, rerender } = renderHook(({ rrId }) => useRRStatus(rrId), {
      initialProps: { rrId: "rr-1" as string | undefined },
    });

    await waitFor(() => {
      expect(result.current.statusPhase).toBe("Verifying");
    });

    rerender({ rrId: "rr-2" });

    await waitFor(() => {
      expect(result.current.statusPhase).toBeUndefined();
      expect(result.current.isTerminal).toBe(false);
    });
  });

  it("IT-CONSOLE-STATUS-013: exposes metadata from last phase event", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Verifying", { stabilization_window: "120s", started_at: "2026-06-18T15:00:00Z" });
    });

    const { result } = renderHook(() => useRRStatus("rr-1"));

    await waitFor(() => {
      expect(result.current.statusMetadata).toEqual({ stabilization_window: "120s", started_at: "2026-06-18T15:00:00Z" });
    });
  });

  it("IT-CONSOLE-STATUS-014: onNotFound after a delivered phase marks not_found and terminal", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
      opts.onNotFound?.();
    });

    const { result } = renderHook(() => useRRStatus("rr-gone"));

    await waitFor(() => {
      expect(result.current.statusConnection).toBe("not_found");
      expect(result.current.isTerminal).toBe(true);
    });
  });

  it("IT-CONSOLE-STATUS-015: onNotFound before any phase still terminates without flashing not_found", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onNotFound?.();
    });

    const { result } = renderHook(() => useRRStatus("rr-immediate"));

    await waitFor(() => {
      expect(result.current.isTerminal).toBe(true);
    });
    // No phase was ever delivered, so statusConnection must not claim
    // not_found (it stays idle — the RR simply never existed for the UI).
    expect(result.current.statusConnection).toBe("idle");
  });

  it("IT-CONSOLE-STATUS-017: clearing rrId resets all status state to idle", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
    });

    const { result, rerender } = renderHook(({ rrId }) => useRRStatus(rrId), {
      initialProps: { rrId: "rr-1" as string | undefined },
    });
    await waitFor(() => expect(result.current.statusPhase).toBe("Investigating"));

    rerender({ rrId: undefined });
    expect(result.current.statusPhase).toBeUndefined();
    expect(result.current.statusMetadata).toBeUndefined();
    expect(result.current.statusConnection).toBe("idle");
    expect(result.current.isTerminal).toBe(false);
  });

  it("IT-CONSOLE-STATUS-018: a rejected subscription is contained without crashing", async () => {
    mockSubscribe.mockRejectedValue(new Error("SSE refused"));

    // Never delivered a phase, so the hook must not flash an error state
    // (handleError only marks error after a prior connection).
    const { result } = renderHook(() => useRRStatus("rr-broken"));

    await waitFor(() => expect(mockSubscribe).toHaveBeenCalledTimes(1));
    expect(result.current.statusConnection).toBe("idle");
    expect(result.current.statusPhase).toBeUndefined();
  });

  it("IT-CONSOLE-STATUS-019: a fenced lifecycle gates the subscription and receives auth-required invalidation", async () => {
    const invalidate = vi.fn();
    const observeBackendIncarnation = vi.fn();
    const lifecycle = {
      generation: 3,
      isCurrent: () => true,
      invalidate,
      observeBackendIncarnation,
    };
    let captured: Record<string, unknown> | undefined;
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      captured = opts;
      opts.onPhaseChange("Investigating", {});
      opts.onBackendIncarnation?.("af-abc123");
      opts.onAuthenticationRequired?.();
    });

    const provider = { getToken: vi.fn(async () => "token") };
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(AuthContext.Provider, {
        value: { provider, user: null, isLoading: false, error: null, lifecycle },
      }, children);

    const { result } = renderHook(() => useRRStatus("rr-fenced"), { wrapper });

    await waitFor(() => expect(result.current.statusPhase).toBe("Investigating"));
    expect(captured?.token).toBe("token");
    expect(captured?.isCurrent).toBeInstanceOf(Function);
    expect((captured?.isCurrent as () => boolean)()).toBe(true);
    expect(observeBackendIncarnation).toHaveBeenCalledWith("af-abc123");
    expect(invalidate).toHaveBeenCalledWith("authentication-required");
  });

  it("IT-CONSOLE-STATUS-020: a stale lifecycle never starts the subscription", async () => {
    const lifecycle = { generation: 1, isCurrent: () => false, invalidate: vi.fn() };
    const provider = { getToken: vi.fn(async () => "token") };
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(AuthContext.Provider, {
        value: { provider, user: null, isLoading: false, error: null, lifecycle },
      }, children);

    const { result } = renderHook(() => useRRStatus("rr-stale"), { wrapper });

    await waitFor(() => expect(provider.getToken).toHaveBeenCalled());
    expect(mockSubscribe).not.toHaveBeenCalled();
    expect(result.current.statusPhase).toBeUndefined();
  });

  it("IT-CONSOLE-STATUS-016: a failing auth token fetch does not block the subscription", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
    });

    const provider = { getToken: vi.fn(() => Promise.reject(new Error("token endpoint down"))) };
    const authValue = { provider, user: null, isLoading: false, error: null };
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(AuthContext.Provider, { value: authValue }, children);

    const { result } = renderHook(() => useRRStatus("rr-auth-fail"), { wrapper });

    await waitFor(() => {
      expect(result.current.statusPhase).toBe("Investigating");
      expect(result.current.statusConnection).toBe("connected");
    });
    expect(mockSubscribe).toHaveBeenCalledWith("rr-auth-fail", expect.objectContaining({ token: undefined }));
  });

  // #295 (autonomous approval-pickup race): resync() is the mechanism the
  // ChatContainer rr-watchdog uses to remove the sub-second pickup-ordering
  // dependence between the kubernaut_remediate confirmation reply and the
  // AwaitingApproval transition. The backend replays the current RR phase on
  // every subscribe, so each re-subscribe re-arms the AwaitingApproval
  // fallback chain (AC-2/AC-3 operator-decision availability; the approval
  // card must appear whenever the backend holds a real RAR).

  it("IT-CONSOLE-STATUS-024: resync() re-subscribes the same rr_id and aborts the previous subscription", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      signals.push(opts.signal);
      await new Promise(() => {});
    });

    const { result } = renderHook(() => useRRStatus("rr-1"));
    await act(async () => {});
    expect(mockSubscribe).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.resync();
    });

    expect(mockSubscribe).toHaveBeenCalledTimes(2);
    expect(mockSubscribe).toHaveBeenNthCalledWith(2, "rr-1", expect.anything());
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
  });

  it("IT-CONSOLE-STATUS-025: resync() is a no-op once the RR reached a genuine terminal phase", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Completed", {});
      // onTerminal is implied by the terminal phase in the real client
      // (a2a-status-client calls onTerminal); the mock stream drives it
      // directly here.
      opts.onTerminal?.("Completed");
    });

    const { result } = renderHook(() => useRRStatus("rr-1"));
    await waitFor(() => expect(result.current.isTerminal).toBe(true));
    expect(mockSubscribe).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.resync();
    });

    expect(mockSubscribe).toHaveBeenCalledTimes(1);
  });

  it("IT-CONSOLE-STATUS-026: resync() is a no-op without an rr_id", () => {
    const { result } = renderHook(() => useRRStatus(undefined));
    act(() => {
      result.current.resync();
    });
    expect(mockSubscribe).not.toHaveBeenCalled();
  });

  it("IT-CONSOLE-STATUS-027: resync() clears a never-connected not_found latch and retries the subscription", async () => {
    let call = 0;
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      call += 1;
      if (call === 1) {
        // Pre-connect rr_not_found: indistinguishable from the subscribe
        // racing the RR's own creation (the #295 visibility race).
        opts.onNotFound?.();
      }
    });

    const { result } = renderHook(() => useRRStatus("rr-late"));
    await waitFor(() => {
      expect(result.current.isTerminal).toBe(true);
      expect(result.current.neverConnectedNotFound).toBe(true);
    });
    // Tier-1 semantics preserved: no phase was ever delivered, so the
    // connection stays idle rather than claiming not_found (STATUS-015).
    expect(result.current.statusConnection).toBe("idle");

    await act(async () => {
      result.current.resync();
    });

    await waitFor(() => {
      expect(result.current.isTerminal).toBe(false);
      expect(result.current.neverConnectedNotFound).toBe(false);
    });
    expect(mockSubscribe).toHaveBeenCalledTimes(2);
  });

  it("IT-CONSOLE-STATUS-028: a connected not_found keeps resync() a no-op (#286 terminal semantics)", async () => {
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      opts.onPhaseChange("Investigating", {});
      opts.onNotFound?.();
    });

    const { result } = renderHook(() => useRRStatus("rr-gone-2"));
    await waitFor(() => {
      expect(result.current.statusConnection).toBe("not_found");
      expect(result.current.isTerminal).toBe(true);
      expect(result.current.neverConnectedNotFound).toBe(false);
    });

    await act(async () => {
      result.current.resync();
    });

    expect(mockSubscribe).toHaveBeenCalledTimes(1);
  });

  it("IT-CONSOLE-STATUS-029: switching rrIds clears the never-connected not_found latch", async () => {
    let call = 0;
    mockSubscribe.mockImplementation(async (_rrId, opts) => {
      call += 1;
      if (call === 1) {
        opts.onNotFound?.();
      }
    });

    const { result, rerender } = renderHook(({ rrId }) => useRRStatus(rrId), {
      initialProps: { rrId: "rr-A" as string | undefined },
    });
    await waitFor(() => expect(result.current.neverConnectedNotFound).toBe(true));

    rerender({ rrId: "rr-B" });
    await waitFor(() => {
      expect(result.current.neverConnectedNotFound).toBe(false);
      expect(result.current.isTerminal).toBe(false);
    });
  });

  // #199: every stream callback re-checks the page lifecycle before mutating
  // status state. A backend stream that outlives its session must not leak
  // phases, terminal flags, errors, reconnect churn or not_found latches
  // into the successor session's UI (FedRAMP AC-12 — fenced session state).
  it("IT-CONSOLE-STATUS-030: stream callbacks arriving after the lifecycle went stale change nothing", async () => {
    let current = true;
    const lifecycle = { generation: 4, isCurrent: () => current, invalidate: vi.fn() };
    const provider = { getToken: vi.fn(async () => "token") };
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(AuthContext.Provider, {
        value: { provider, user: null, isLoading: false, error: null, lifecycle },
      }, children);

    // Deliver a phase while the session is current, keeping the stream open.
    let captured: RRStatusOpts | undefined;
    mockSubscribe.mockImplementationOnce(async (_rrId, opts) => {
      captured = opts;
      opts.onPhaseChange("Investigating", {});
      await new Promise(() => {});
    });
    const { result } = renderHook(() => useRRStatus("rr-live"), { wrapper });
    await waitFor(() => expect(result.current.statusConnection).toBe("connected"));

    // The host replaces the provider; the still-open stream keeps emitting.
    current = false;
    await act(async () => {
      captured?.onPhaseChange("Verifying", {});
      captured?.onTerminal?.("Completed");
      captured?.onError(new Error("late failure"));
      captured?.onReconnecting?.(2);
      captured?.onNotFound?.();
    });

    // Every late event was fenced: no successor-session state mutated.
    expect(result.current.statusPhase).toBe("Investigating");
    expect(result.current.isTerminal).toBe(false);
    expect(result.current.statusConnection).toBe("connected");
    expect(result.current.neverConnectedNotFound).toBe(false);
  });
});
