import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { AuthContext, type AuthContextValue, type AuthLifecycle, type KubernautAuthProvider } from "../providers/auth";
import { ConfigContext } from "../providers/config";
import { useChatWithSession } from "./useChat";
import { createPageChatSession } from "../lib/page-chat-session";
import { streamA2A } from "../lib/a2a-client";

// #199: the residual branch permutations of the live-stream event arms. Each
// test names a business behavior — honest degradation of missing evidence
// fields, fail-closed handling of malformed decision-critical payloads,
// session-fenced stream updates (FedRAMP AC-12), and phase-rank preservation
// across terminal combinations (SA-11 evidence, ASVS V1.7 UT tier). These
// complement useChat.test.ts; nothing here exists only to move a counter.

function useTestChat() {
  const [session] = useState(() => createPageChatSession());
  return useChatWithSession(session);
}

type Emit = (opts: {
  onEvent: (evt: unknown) => void;
  onComplete?: () => void;
  onAuthenticationRequired?: () => void;
  onBackendIncarnation?: (incarnation: string | null) => void;
}) => void | Promise<void>;

vi.mock("../lib/a2a-client", () => ({
  buildStreamRequest: vi.fn(() => ({ jsonrpc: "2.0", method: "message/stream", params: { message: { parts: [{ kind: "text", text: "test" }] } } })),
  streamA2A: vi.fn(async (_req: unknown, opts: { onComplete?: () => void }) => {
    opts.onComplete?.();
  }),
}));

vi.mock("../lib/a2a-mock", () => ({
  mockStreamA2A: vi.fn(async () => {}),
}));

function mockStream(emit: Emit) {
  vi.mocked(streamA2A).mockImplementationOnce(
    async (_req: unknown, opts: Record<string, unknown> & { onComplete?: () => void }) => {
      await emit({
        onEvent: (evt) => (opts.onEvent as (e: unknown) => void)(evt),
        onComplete: () => opts.onComplete?.(),
        onAuthenticationRequired: () => (opts.onAuthenticationRequired as (() => void) | undefined)?.(),
        onBackendIncarnation: (inc) => (opts.onBackendIncarnation as ((i: string | null) => void) | undefined)?.(inc),
      });
    },
  );
}

const statusEvent = (metadata: Record<string, unknown>, messageText?: string) => ({
  kind: "status-update",
  taskId: "t1",
  contextId: "ctx",
  status: { state: "working", ...(messageText !== undefined ? { message: { parts: [{ kind: "text", text: messageText }] } } : {}) },
  metadata,
});

const progressArtifact = (data: Record<string, unknown>, metadata: Record<string, unknown>, textPart?: string) => ({
  kind: "artifact-update",
  taskId: "t1",
  contextId: "ctx-1",
  artifact: {
    artifactId: "progress-x",
    parts: [
      { kind: "data", data, mediaType: "application/json" },
      ...(textPart !== undefined ? [{ kind: "text", text: textPart }] : []),
    ],
    metadata,
  },
  lastChunk: true,
  append: false,
});

const lastAgent = (result: { current: ReturnType<typeof useTestChat> }) =>
  result.current.messages.filter((m) => m.role === "agent").at(-1);

describe("useChat stream-event residual arms (#199)", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("UT-CONSOLE-199-001: a Failed execution artifact maps the message and hook to the failed phase and records rr/cluster", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(progressArtifact(
        { type: "execution_progress", schema_version: "1.0", rr_name: "rr-fail", cluster_id: "cluster-7", current_phase: "Failed" },
        { type: "execution_progress" },
        "",
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.currentPhase).toBe("failed");
    const agent = lastAgent(result);
    expect(agent?.phase).toBe("failed");
    expect(agent?.rrId).toBe("rr-fail");
    expect(agent?.clusterId).toBe("cluster-7");
  });

  it("UT-CONSOLE-199-002: a Completed execution artifact that is not Verifying maps to the complete phase", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(progressArtifact(
        { type: "execution_progress", schema_version: "1.0", current_phase: "Completed", started_at: "not-a-date" },
        { type: "execution_progress" },
        "",
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.currentPhase).toBe("complete");
    // started_at is only honored while Verifying; a terminal run never gets
    // a fabricated verification start.
    expect(lastAgent(result)?.verifyingStartedAt).toBeUndefined();
  });

  it("UT-CONSOLE-199-003: an Executing artifact maps to remediation and ignores a started_at timestamp", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(progressArtifact(
        { type: "execution_progress", schema_version: "1.0", current_phase: "Executing", started_at: "2026-10-31T14:00:00Z" },
        { type: "execution_progress" },
        "",
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.currentPhase).toBe("remediation");
    expect(lastAgent(result)?.phase).toBe("remediation");
    expect(lastAgent(result)?.verifyingStartedAt).toBeUndefined();
  });

  it.each([
    ["a valid started_at timestamp", "2026-10-31T14:00:00Z", new Date("2026-10-31T14:00:00Z").getTime()],
    ["an unparseable started_at value", "yesterday-ish", undefined],
  ] as const)(
    "UT-CONSOLE-199-004: a Verifying artifact records %s only when parseable",
    async (_label, startedAt, expected) => {
      mockStream(({ onEvent, onComplete }) => {
        onEvent(progressArtifact(
          { type: "execution_progress", schema_version: "1.0", current_phase: "Verifying", started_at: startedAt as string },
          { type: "execution_progress" },
          "",
        ));
        onComplete();
      });
      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      expect(result.current.currentPhase).toBe("verifying");
      expect(lastAgent(result)?.verifyingStartedAt).toBe(expected);
    },
  );

  it("UT-CONSOLE-199-005: a Verifying keepalive carries the stabilization window and verification start", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "keepalive", rr_id: "rr-verify", phase: "Verifying",
        stabilization_window: "90s", started_at: "2026-10-31T14:00:00Z",
      }));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.currentPhase).toBe("verifying");
    const agent = lastAgent(result);
    expect(agent?.stabilizationWindow).toBe(90);
    expect(agent?.verifyingStartedAt).toBe(new Date("2026-10-31T14:00:00Z").getTime());
    expect(agent?.rrId).toBe("rr-verify");
  });

  it("UT-CONSOLE-199-006: an Executing keepalive ignores an unparseable stabilization window", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "keepalive", rr_id: "rr-exec", phase: "Executing", stabilization_window: "soon-ish",
      }));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.currentPhase).toBe("remediation");
    expect(lastAgent(result)?.stabilizationWindow).toBeUndefined();
  });

  it("UT-CONSOLE-199-007: a decision payload with sparse RCA evidence degrades honestly instead of inventing fields", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "decision", cluster_id: "cluster-9" },
        JSON.stringify({ rca: { severity: "high", confidence: 0.72, target: "", causal_chain: [] } }),
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.currentPhase).toBe("decision");
    const agent = lastAgent(result);
    expect(agent?.clusterId).toBe("cluster-9");
    // Missing counters keep the metrics pending; no fabricated summary,
    // signal, namespace, resource or token values appear.
    expect(agent?.rca?.metricsPending).toBe(true);
    expect(agent?.rca?.tokenMetricsAvailable).toBe(false);
    expect(agent?.rca?.summary).toBe("");
    expect(agent?.rca?.signalName).toBeUndefined();
    expect(agent?.rca?.rrId).toBeUndefined();
    expect(agent?.namespace).toBeUndefined();
    expect(agent?.resource).toBeUndefined();
    expect(agent?.rrId).toBeUndefined();
  });

  it("UT-CONSOLE-199-008: decision workflow options accept the workflowId alias and default an absent recommendation to false", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "decision" },
        JSON.stringify({
          summary: "s",
          options: [{ workflowId: "wf-alias-01", name: "Alias workflow", description: "d", risk: "low", ruled_out_reason: "superseded" }],
        }),
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    const option = lastAgent(result)?.workflowOptions?.[0];
    expect(option).toMatchObject({
      workflowId: "wf-alias-01",
      name: "Alias workflow",
      recommended: false,
      ruledOutReason: "superseded",
    });
  });

  it("UT-CONSOLE-199-009: an output payload reads the stabilization window from the body when the envelope omits it", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "output" },
        JSON.stringify({ steps: [{ name: "scale" }], completed: true, stabilization_window: "5m" }),
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    const agent = lastAgent(result);
    expect(agent?.phase).toBe("complete");
    expect(agent?.stabilizationWindow).toBe(300);
  });

  it("UT-CONSOLE-199-010: an incomplete output payload with a zero window keeps the run remediation with no window", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "output" },
        JSON.stringify({ steps: [{ name: "scale" }], completed: false, stabilization_window: "0s" }),
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    const agent = lastAgent(result);
    expect(agent?.phase).toBe("remediation");
    expect(agent?.stabilizationWindow).toBeUndefined();
  });

  it.each([
    ["Progress: Completed", "complete"],
    ["Progress: Verifying", "verifying"],
    ["Progress: Failed", "failed"],
    ["Progress: Analyzing", "remediation"],
  ] as const)(
    "UT-CONSOLE-199-011: plain working text %s maps the message phase honestly",
    async (text, expected) => {
      mockStream(({ onEvent, onComplete }) => {
        onEvent(statusEvent({ type: "status" }, text));
        onComplete();
      });
      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      // The plain-text phase mapping drives the message bubble only; the
      // hook-level banner phase is owned by the structured event paths.
      expect(lastAgent(result)?.phase).toBe(expected);
    },
  );

  it("UT-CONSOLE-199-012: a working status with no message body updates nothing", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({ type: "status" }));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    const agent = lastAgent(result);
    expect(agent?.text).toBe("");
    expect(agent?.phase).toBeUndefined();
  });

  it("UT-CONSOLE-199-013: a valid approval resolution updates the agent message", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "approval_request_resolved" },
        JSON.stringify({ name: "rar-01", decision: "Approved", decidedBy: "operator-b" }),
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(lastAgent(result)?.approvalResolution).toMatchObject({
      name: "rar-01",
      decision: "Approved",
      decidedBy: "operator-b",
    });
  });

  it("UT-CONSOLE-199-014: a JSON-valid but non-record approval resolution is surfaced as an error, never rendered", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({ type: "approval_request_resolved" }, "42"));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.error).toBe("Received a malformed approval resolution from the server.");
    expect(lastAgent(result)?.approvalResolution).toBeUndefined();
    expect(consoleError).toHaveBeenCalled();
  });

  it("UT-CONSOLE-199-015: an investigation-summary artifact honors rr_id evidence and keeps counters pending for early RCA schemas", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(progressArtifact(
        {
          type: "investigation_summary",
          rca: { severity: "high", confidence: 0.9, target: "deployment/checkout", causal_chain: [] },
          options: [{ workflow_id: "wf-990", name: "Rollback", description: "d", risk: "low", ruled_out_reason: "kept as fallback" }],
        },
        { type: "investigation_summary", schema: "early_rca", rr_id: "rr-early" },
        "recorded summary text",
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    const agent = lastAgent(result);
    // The metadata rr_id binds the decision evidence to its RAR (useChat
    // maps event.artifact.metadata.rr_id onto the message, useChat.ts:523).
    expect(agent?.rrId).toBe("rr-early");
    // The artifact text is the summary fallback when the payload omits one.
    expect(agent?.rca?.summary).toBe("recorded summary text");
    // early_rca schema: counters are expected to still be in flight.
    expect(agent?.rca?.metricsPending).toBe(true);
    const option = agent?.workflowOptions?.[0];
    expect(option).toMatchObject({ workflowId: "wf-990", recommended: false, ruledOutReason: "kept as fallback" });
  });

  describe("session-fenced stream arms (AC-12)", () => {
    const lifecycleFor = (isCurrent: () => boolean) => {
      const invalidate = vi.fn();
      const observeBackendIncarnation = vi.fn();
      const lifecycle: AuthLifecycle = { generation: 2, isCurrent, invalidate, observeBackendIncarnation };
      return { lifecycle, invalidate, observeBackendIncarnation };
    };
    const provider: KubernautAuthProvider = {
      getToken: async () => "tok-123",
      getUser: async () => ({ name: "op", email: "op@example", initials: "OP", principalKey: "op" }),
    };

    const renderWithAuth = (authValue: AuthContextValue) => {
      const wrapper = ({ children }: { children: ReactNode }) => (
        <AuthContext.Provider value={authValue}>
          <ConfigContext.Provider value={{ backendUrl: "https://backend.example" }}>
            {children}
          </ConfigContext.Provider>
        </AuthContext.Provider>
      );
      return renderHook(() => useTestChat(), { wrapper });
    };

    it("UT-CONSOLE-199-016: a stale auth session fences sendMessage before any transport call", async () => {
      const { lifecycle } = lifecycleFor(() => false);
      const { result } = renderWithAuth({ provider, user: null, isLoading: false, error: null, lifecycle });

      await act(async () => { await result.current.sendMessage("test"); });

      expect(result.current.messages).toHaveLength(0);
      expect(streamA2A).not.toHaveBeenCalled();
    });

    it("UT-CONSOLE-199-017: stream events arriving after the session is fenced are dropped, not merged into the successor conversation", async () => {
      let stale = false;
      const lifecycle: AuthLifecycle = { generation: 2, isCurrent: () => !stale, invalidate: vi.fn(), observeBackendIncarnation: vi.fn() };
      const { result } = renderWithAuth({ provider, user: null, isLoading: false, error: null, lifecycle });

      mockStream(({ onEvent, onComplete }) => {
        // The host replaces the provider mid-stream: everything the backend
        // still emits belongs to the dead session.
        stale = true;
        onEvent(progressArtifact(
          { type: "execution_progress", schema_version: "1.0", current_phase: "Verifying" },
          { type: "execution_progress" },
          "",
        ));
        onEvent(progressArtifact({ type: "text" }, {}, "late text"));
        onComplete();
      });
      await act(async () => { await result.current.sendMessage("test"); });

      const agent = lastAgent(result);
      // The placeholder agent message stays untouched: phase unset and no
      // late artifact text leaks across the session fence.
      expect(agent?.phase).toBeUndefined();
      expect(agent?.text).toBe("");
      // The hook-level banner phase is fenced at handleEvent's top guard
      // (useChat.ts:478) — a stale session must not advance it either.
      expect(result.current.currentPhase).toBeUndefined();
    });

    it("UT-CONSOLE-406-056: a stale session's malformed approval resolution abstains — no banner, no transcript write", async () => {
      // AC-12: the malformed-payload banner is decision-critical feedback
      // for the LIVE conversation — a fenced stream's garbage must never
      // surface in the successor conversation.
      let stale = false;
      const lifecycle: AuthLifecycle = { generation: 2, isCurrent: () => !stale, invalidate: vi.fn(), observeBackendIncarnation: vi.fn() };
      const { result } = renderWithAuth({ provider, user: null, isLoading: false, error: null, lifecycle });

      mockStream(({ onEvent, onComplete }) => {
        stale = true;
        onEvent(statusEvent({ type: "approval_request_resolved" }, "42"));
        onComplete();
      });
      await act(async () => { await result.current.sendMessage("test"); });

      expect(result.current.error).toBeNull();
      expect(lastAgent(result)?.approvalResolution).toBeUndefined();
      expect(lastAgent(result)?.approvalRef).toBeUndefined();
    });

    it("UT-CONSOLE-406-057: a stale session's malformed approval request abstains — no banner, no marker write", async () => {
      // AC-12: the malformed-approval banner and the approval_ref marker
      // belong to the live conversation; a fenced stream writes neither.
      let stale = false;
      const lifecycle: AuthLifecycle = { generation: 2, isCurrent: () => !stale, invalidate: vi.fn(), observeBackendIncarnation: vi.fn() };
      const { result } = renderWithAuth({ provider, user: null, isLoading: false, error: null, lifecycle });

      mockStream(({ onEvent, onComplete }) => {
        stale = true;
        onEvent(statusEvent({ type: "approval_request" }, "42"));
        onComplete();
      });
      await act(async () => { await result.current.sendMessage("test"); });

      expect(result.current.error).toBeNull();
      expect(lastAgent(result)?.approvalRef).toBeUndefined();
    });

    it("UT-CONSOLE-199-018: the resolved auth token is passed to the stream and incarnation observations reach the lifecycle", async () => {
      const { lifecycle, observeBackendIncarnation } = lifecycleFor(() => true);
      const { result } = renderWithAuth({ provider, user: null, isLoading: false, error: null, lifecycle });

      let observedToken: string | undefined | "unset" = "unset";
      let observedOnBackendIncarnation: ((inc: string | null) => void) | undefined;
      vi.mocked(streamA2A).mockImplementationOnce(async (_req: unknown, opts: Record<string, unknown> & { onComplete?: () => void }) => {
        observedToken = opts.token as string | undefined;
        observedOnBackendIncarnation = opts.onBackendIncarnation as ((inc: string | null) => void) | undefined;
        (opts.onBackendIncarnation as ((i: string | null) => void) | undefined)?.("inc-88");
        opts.onComplete?.();
      });
      await act(async () => { await result.current.sendMessage("test"); });

      expect(observedToken).toBe("tok-123");
      expect(observedOnBackendIncarnation).toBeTypeOf("function");
      expect(observeBackendIncarnation).toHaveBeenCalledWith("inc-88");
    });

    it("UT-CONSOLE-199-019: an authentication-required stream fences the page lifecycle for re-login", async () => {
      const { lifecycle, invalidate } = lifecycleFor(() => true);
      const { result } = renderWithAuth({ provider, user: null, isLoading: false, error: null, lifecycle });

      mockStream(({ onAuthenticationRequired, onComplete }) => {
        onAuthenticationRequired();
        onComplete();
      });
      await act(async () => { await result.current.sendMessage("test"); });

      expect(invalidate).toHaveBeenCalledWith("authentication-required");
    });
  });

  it("UT-CONSOLE-199-020: an invalid chat-history integration seam throws instead of silently persisting nothing", () => {
    const session = createPageChatSession();
    expect(() => renderHook(() => useChatWithSession(session, {} as never))).toThrow(
      "Invalid chat history integration",
    );
  });

  it("UT-CONSOLE-199-021: a failed snapshot deletion does not report a successful conversation reset", () => {
    // A storage layer that denies the removal must not let "New conversation"
    // answer success — the persisted snapshot would resurrect on reload (#167).
    const store = {
      load: () => null,
      save: () => true,
      clearConversationSnapshot: vi.fn(() => "failed" as const),
      close: () => {},
      reopen: () => {},
      isClosed: () => false,
    };
    const history = { store, restored: null, getDraft: () => "" };

    const { result } = renderHook(() => {
      const [session] = useState(() => createPageChatSession());
      return useChatWithSession(session, history);
    });

    expect(result.current.clearHistory()).toBe(false);
    expect(store.clearConversationSnapshot).toHaveBeenCalled();
  });

  it("UT-CONSOLE-199-022: a peer-kept snapshot discard surfaces the peer-kept notice, not storage degradation", () => {
    // Control objective: SOC2 CC6.1 / #167 conversation-history contract —
    // the discard tri-state routes its notices correctly. Named defect: if
    // the skipped-peer branch is misrouted (to onDegraded or dropped), a
    // fresh peer claim (another tab keeps the drawer) is reported as a
    // storage failure (or not at all), and the local reset still proceeds
    // — only `failed` aborts (Round 15 A2, review 6374708954).
    const onPeerKept = vi.fn();
    const onDegraded = vi.fn();
    const store = {
      load: () => null,
      save: () => true,
      clearConversationSnapshot: vi.fn(() => "skipped-peer" as const),
      close: () => {},
      reopen: () => {},
      isClosed: () => false,
    };
    const history = { store, restored: null, getDraft: () => "", onPeerKept, onDegraded };

    const { result } = renderHook(() => {
      const [session] = useState(() => createPageChatSession());
      return useChatWithSession(session, history);
    });

    expect(result.current.clearHistory()).toBe(true);
    expect(store.clearConversationSnapshot).toHaveBeenCalled();
    expect(onPeerKept).toHaveBeenCalledTimes(1);
    expect(onDegraded).not.toHaveBeenCalled();
  });

  it("UT-CONSOLE-199-023: an unreadable-claims discard surfaces the storage-degradation notice, not the peer-kept notice", () => {
    // Control objective: SOC2 CC6.1 / #167 conversation-history contract —
    // the discard tri-state routes its notices correctly. Named defect: if
    // the skipped-unreadable branch is misrouted to onPeerKept, an
    // unreadable claims map (no peer known to exist) shows the peer-kept
    // banner — a wrong operator instruction for the wrong failure mode;
    // the reset must still proceed (Round 15 A2, review 6374708954).
    const onPeerKept = vi.fn();
    const onDegraded = vi.fn();
    const store = {
      load: () => null,
      save: () => true,
      clearConversationSnapshot: vi.fn(() => "skipped-unreadable" as const),
      close: () => {},
      reopen: () => {},
      isClosed: () => false,
    };
    const history = { store, restored: null, getDraft: () => "", onPeerKept, onDegraded };

    const { result } = renderHook(() => {
      const [session] = useState(() => createPageChatSession());
      return useChatWithSession(session, history);
    });

    expect(result.current.clearHistory()).toBe(true);
    expect(store.clearConversationSnapshot).toHaveBeenCalled();
    expect(onDegraded).toHaveBeenCalledTimes(1);
    expect(onPeerKept).not.toHaveBeenCalled();
  });
});

// Contract: malformed rr_update/decision metadata abstains — typed
// ChatMessage fields only ever carry validated strings (ASVS V5.1).
describe("useChat stream-event untrusted-metadata casts (#497)", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("UT-CONSOLE-497-003: rr_update metadata with truthy non-string fields abstains instead of stamping typed fields", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "rr_update", rr_id: "rr-497",
        phase: { bad: 1 }, alert_name: { bad: 1 }, namespace: { bad: 1 },
        cluster_id: { bad: 1 }, kind: { bad: 1 }, target: { bad: 1 },
      }));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    const agent = lastAgent(result);
    expect(agent?.rrId).toBe("rr-497");
    expect(agent?.alertName).toBeUndefined();
    expect(agent?.namespace).toBeUndefined();
    expect(agent?.clusterId).toBeUndefined();
    expect(agent?.resource).toBeUndefined();
    // A non-string phase is not a phase-map key: the standing default maps.
    expect(agent?.phase).toBe("investigation");
  });

  it("UT-CONSOLE-497-003b: a Verifying rr_update with a truthy non-string started_at (number) stamps no verification start", async () => {
    // Discriminating vs the pre-fix blind cast: `new Date(1750000000000)`
    // parsed the NUMBER into a valid epoch stamp; the abstain spelling
    // leaves verifyingStartedAt undefined for the same wire value.
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "rr_update", rr_id: "rr-497b", phase: "Verifying", started_at: 1750000000000,
      }));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    const agent = lastAgent(result);
    expect(agent?.phase).toBe("verifying");
    expect(agent?.verifyingStartedAt).toBeUndefined();
  });

  it("UT-CONSOLE-497-003c: valid rr_update metadata strings pass through verbatim", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "rr_update", rr_id: "rr-497c", phase: "Investigating",
        alert_name: "KubePodCrashLooping", namespace: "demo",
        cluster_id: "cluster-1", kind: "Deployment", target: "Deployment/api",
      }));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    const agent = lastAgent(result);
    expect(agent?.alertName).toBe("KubePodCrashLooping");
    expect(agent?.namespace).toBe("demo");
    expect(agent?.clusterId).toBe("cluster-1");
    expect(agent?.resource).toBe("Deployment/api");
    expect(agent?.phase).toBe("investigation");
  });

  it("UT-CONSOLE-497-003d: a near-miss phase string resolving to an inherited property maps to the investigation default, never a non-phase", async () => {
    // "toString" resolves to Object.prototype.toString on a plain-object
    // phase map — the own-property guard keeps the typed field clean.
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "rr_update", rr_id: "rr-497d", phase: "toString",
      }));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(lastAgent(result)?.phase).toBe("investigation");
  });

  it("UT-CONSOLE-497-003e: empty-string rr_update fields abstain like non-strings (the boundary)", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "rr_update", rr_id: "rr-497e", phase: "Investigating",
        alert_name: "", namespace: "", cluster_id: "", kind: "", target: "",
      }));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    const agent = lastAgent(result);
    expect(agent?.alertName).toBeUndefined();
    expect(agent?.namespace).toBeUndefined();
    expect(agent?.clusterId).toBeUndefined();
    expect(agent?.resource).toBeUndefined();
  });

  it("UT-CONSOLE-497-003f: a slash-free target with a truthy non-string kind renders the target unprefixed", async () => {
    // "Pod/my-pod" would short-circuit formatResourceDisplay before kind is
    // consulted — the slash-free target makes the kind-abstain DISCRIMINATE:
    // a blind-cast kind would prefix "[object Object]/my-pod".
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "rr_update", rr_id: "rr-497f", phase: "Investigating",
        kind: { bad: 1 }, target: "my-pod",
      }));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(lastAgent(result)?.resource).toBe("my-pod");
  });

  it("UT-CONSOLE-497-004: a decision event with a non-string cluster_id abstains the typed field", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "decision", cluster_id: { bad: 1 } },
        JSON.stringify({ rca: { severity: "high", confidence: 0.72, target: "", causal_chain: [] } }),
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.currentPhase).toBe("decision");
    expect(lastAgent(result)?.clusterId).toBeUndefined();
  });
});

// Contract: malformed wire payload fields abstain — typed
// ChatMessage/VerificationStep fields only ever carry validated
// values, and parseDuration never throws on a truthy
// non-duration (ASVS V5.1; the TypeError class kills the dispatch).
describe("useChat stream-event untrusted-payload sibling casts (#503)", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("UT-CONSOLE-503-001: a truthy non-string artifact metadata rr_id abstains the typed field; a valid string stamps", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(progressArtifact(
        { type: "investigation_summary", schema_version: "1.0", summary: "s" },
        { type: "investigation_summary", rr_id: { bad: 1 } },
        "",
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.error).toBeNull();
    // The summary update LANDED — only its rr_id abstained (a
    // whole-update drop would also leave rrId undefined).
    expect(lastAgent(result)?.phase).toBe("decision");
    expect(lastAgent(result)?.rrId).toBeUndefined();

    mockStream(({ onEvent, onComplete }) => {
      onEvent(progressArtifact(
        { type: "investigation_summary", schema_version: "1.0", summary: "s" },
        { type: "investigation_summary", rr_id: "rr-503a" },
        "",
      ));
      onComplete();
    });
    const { result: result2 } = renderHook(() => useTestChat());
    await act(async () => { await result2.current.sendMessage("test"); });

    expect(lastAgent(result2)?.rrId).toBe("rr-503a");
  });

  it("UT-CONSOLE-503-002: execution_progress with non-string rr_name/cluster_id/started_at abstains the typed fields; valid strings pass verbatim", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(progressArtifact(
        {
          type: "execution_progress", schema_version: "1.0", current_phase: "Verifying",
          rr_name: { bad: 1 }, cluster_id: { bad: 1 }, started_at: 1750000000000,
        },
        { type: "execution_progress" },
        "",
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    const agent = lastAgent(result);
    expect(result.current.error).toBeNull();
    // The dispatch survived the malformed fields — the Verifying
    // mapping landed (a whole-update drop would leave phase unset).
    expect(agent?.phase).toBe("verifying");
    // A numeric started_at is a valid Date input — the abstain spelling
    // leaves verifyingStartedAt undefined for the same wire value.
    expect(agent?.verifyingStartedAt).toBeUndefined();
    expect(agent?.rrId).toBeUndefined();
    expect(agent?.clusterId).toBeUndefined();

    mockStream(({ onEvent, onComplete }) => {
      onEvent(progressArtifact(
        {
          type: "execution_progress", schema_version: "1.0", current_phase: "Verifying",
          rr_name: "rr-ep", cluster_id: "cluster-9", started_at: "2026-12-29T00:00:00Z",
        },
        { type: "execution_progress" },
        "",
      ));
      onComplete();
    });
    const { result: result2 } = renderHook(() => useTestChat());
    await act(async () => { await result2.current.sendMessage("test"); });

    const agent2 = lastAgent(result2);
    expect(agent2?.rrId).toBe("rr-ep");
    expect(agent2?.clusterId).toBe("cluster-9");
    expect(agent2?.verifyingStartedAt).toBe(Date.parse("2026-12-29T00:00:00Z"));

    // A non-string current_phase keeps the non-terminal remediation
    // default — never a terminal or verifying mapping.
    mockStream(({ onEvent, onComplete }) => {
      onEvent(progressArtifact(
        { type: "execution_progress", schema_version: "1.0", current_phase: { bad: 1 } },
        { type: "execution_progress" },
        "",
      ));
      onComplete();
    });
    const { result: result3 } = renderHook(() => useTestChat());
    await act(async () => { await result3.current.sendMessage("test"); });

    expect(lastAgent(result3)?.phase).toBe("remediation");

    // A null element in the parts array abstains — the find/filter
    // dereferences must not throw.
    mockStream(({ onEvent, onComplete }) => {
      onEvent({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "progress-null2",
          parts: [
            null,
            { kind: "data", data: null, mediaType: "application/json" },
            null,
          ],
          metadata: { type: "execution_progress" },
        },
        lastChunk: true,
        append: false,
      });
      onComplete();
    });
    const { result: result5 } = renderHook(() => useTestChat());
    await act(async () => { await result5.current.sendMessage("test"); });

    expect(result5.current.error).toBeNull();
    expect(lastAgent(result5)?.phase).toBeUndefined();

    // A non-string counter displays as pending, never a genuine zero
    // (the unavailable-vs-zero display contract). All OTHER counters
    // are valid and options are present — pending is attributable to
    // the malformed counter alone (pre-fix this payload showed 0 as
    // genuine: every boolean arm was false).
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "decision" },
        JSON.stringify({
          options: [{ workflow_id: "w-tool" }],
          rca: {
            severity: "high", confidence: 0.7, target: "x", causal_chain: [],
            tool_calls_count: "5", llm_turns: 2,
            prompt_tokens: 1200, completion_tokens: 450, total_tokens: 1650,
          },
        }),
      ));
      onComplete();
    });
    const { result: result6 } = renderHook(() => useTestChat());
    await act(async () => { await result6.current.sendMessage("test"); });

    expect(lastAgent(result6)?.rca?.toolCallsCount).toBe(0);
    expect(lastAgent(result6)?.rca?.metricsPending).toBe(true);

    // A malformed TOKEN counter is pending too — every other metric
    // valid and options present, so only prompt_tokens drives it.
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "decision" },
        JSON.stringify({
          options: [{ workflow_id: "w-tok" }],
          rca: {
            severity: "high", confidence: 0.7, target: "x", causal_chain: [],
            tool_calls_count: 3, llm_turns: 2,
            prompt_tokens: "5", completion_tokens: 450, total_tokens: 1650,
          },
        }),
      ));
      onComplete();
    });
    const { result: result6b } = renderHook(() => useTestChat());
    await act(async () => { await result6b.current.sendMessage("test"); });

    const rca6b = lastAgent(result6b)?.rca;
    expect(rca6b?.metricsPending).toBe(true);
    expect(rca6b?.tokenMetricsAvailable).toBe(false);
    expect(rca6b?.promptTokens).toBe(0);

    // The artifact path inherits the same classification through the
    // shared helper.
    mockStream(({ onEvent, onComplete }) => {
      onEvent(progressArtifact(
        {
          type: "investigation_summary", schema_version: "1.0", summary: "s",
          options: [{ workflow_id: "w-art-tok" }],
          rca: {
            severity: "high", confidence: 0.7, target: "x", causal_chain: [],
            tool_calls_count: 3, llm_turns: 2,
            prompt_tokens: "5", completion_tokens: 450, total_tokens: 1650,
          },
        },
        { type: "investigation_summary" },
        "",
      ));
      onComplete();
    });
    const { result: result6c } = renderHook(() => useTestChat());
    await act(async () => { await result6c.current.sendMessage("test"); });

    const rca6c = lastAgent(result6c)?.rca;
    expect(rca6c?.metricsPending).toBe(true);
    expect(rca6c?.tokenMetricsAvailable).toBe(false);

    // Each token counter's malformed arm is pinned independently —
    // the shared helper's symmetry is probed, not assumed.
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "decision" },
        JSON.stringify({
          options: [{ workflow_id: "w-comp" }],
          rca: {
            severity: "high", confidence: 0.7, target: "x", causal_chain: [],
            tool_calls_count: 3, llm_turns: 2,
            prompt_tokens: 1200, completion_tokens: { bad: 1 }, total_tokens: 1650,
          },
        }),
      ));
      onComplete();
    });
    const { result: result6d } = renderHook(() => useTestChat());
    await act(async () => { await result6d.current.sendMessage("test"); });

    expect(lastAgent(result6d)?.rca?.metricsPending).toBe(true);

    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "decision" },
        JSON.stringify({
          options: [{ workflow_id: "w-total" }],
          rca: {
            severity: "high", confidence: 0.7, target: "x", causal_chain: [],
            tool_calls_count: 3, llm_turns: 2,
            prompt_tokens: 1200, completion_tokens: 450, total_tokens: "1650",
          },
        }),
      ));
      onComplete();
    });
    const { result: result6e } = renderHook(() => useTestChat());
    await act(async () => { await result6e.current.sendMessage("test"); });

    expect(lastAgent(result6e)?.rca?.metricsPending).toBe(true);
    expect(lastAgent(result6e)?.rca?.tokenMetricsAvailable).toBe(false);

    // An all-rejected options list is wire garbage — prior valid
    // options survive; only a genuinely empty list clears.
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "decision" },
        JSON.stringify({ options: [null, { workflow_id: { bad: 1 } }] }),
      ));
      onComplete();
    });
    const { result: result7 } = renderHook(() => useTestChat());
    await act(async () => { await result7.current.sendMessage("test"); });

    expect(lastAgent(result7)?.workflowOptions).toBeUndefined();

    // Non-string parameter VALUES are filtered at the mapping — an
    // object value must not reach the `${k}=${v}` interpolation.
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "decision" },
        JSON.stringify({ options: [{ workflow_id: "wf-mixed", parameters: { KEEP: "api", DROP: { toString: null } } }] }),
      ));
      onComplete();
    });
    const { result: result8 } = renderHook(() => useTestChat());
    await act(async () => { await result8.current.sendMessage("test"); });

    expect(lastAgent(result8)?.workflowOptions?.[0]?.parameters).toEqual({ KEEP: "api" });
  });

  it("UT-CONSOLE-503-003: a truthy object stabilization_window on the execution_progress artifact never throws — the dispatch survives and the window abstains", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(progressArtifact(
        { type: "execution_progress", schema_version: "1.0", current_phase: "Verifying" },
        { type: "execution_progress", stabilization_window: { bad: 1 } },
        "",
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.error).toBeNull();
    // The update landed despite the malformed window — the guarded
    // parse abstains and the phase stamp survives (a throw-regression
    // would drop the whole update).
    expect(lastAgent(result)?.phase).toBe("verifying");
    expect(lastAgent(result)?.stabilizationWindow).toBeUndefined();
  });

  it("UT-CONSOLE-503-003b: a truthy object stabilization_window on the rr_update arm never throws — the dispatch survives", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "rr_update", rr_id: "rr-503b", phase: "Verifying", stabilization_window: { bad: 1 },
      }));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.error).toBeNull();
    // The phase stamp survives the malformed window — "the dispatch
    // survives" is directly observable, not just error-free.
    expect(lastAgent(result)?.phase).toBe("verifying");
    expect(lastAgent(result)?.stabilizationWindow).toBeUndefined();
  });

  it("UT-CONSOLE-503-003c: a truthy object stabilization_window on the output branch never throws — the dispatch survives and the phase update lands", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "output" },
        JSON.stringify({ steps: [], stabilization_window: { bad: 1 } }),
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    // Pre-fix the TypeError fired BEFORE the update — the phase never
    // stamped; post-fix the guarded parse abstains and the update lands.
    expect(result.current.error).toBeNull();
    expect(lastAgent(result)?.phase).toBe("remediation");
    // The abstained window itself is pinned: a regression to a numeric
    // coercion (NaN/Infinity) or a stamp would fail this arm.
    expect(lastAgent(result)?.stabilizationWindow).toBeUndefined();
  });

  it("UT-CONSOLE-503-003d: a valid duration string parses through verbatim at the rr_update site (no-regression)", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "rr_update", rr_id: "rr-503d", phase: "Verifying", stabilization_window: "30s",
      }));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.error).toBeNull();
    expect(lastAgent(result)?.stabilizationWindow).toBe(30);
  });

  it("UT-CONSOLE-503-004: a non-member verification step or status abstains the whole update; a truthy non-string detail abstains the field", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "verification_step", step: "bogus_check", step_status: "completed",
      }));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    // The dispatch survived (a TypeError would have surfaced the
    // error banner) — the abstain alone dropped the update.
    expect(result.current.error).toBeNull();
    expect(lastAgent(result)?.verificationSteps).toBeUndefined();

    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "verification_step", step: "alert_check", step_status: "pending",
      }));
      onComplete();
    });
    const { result: result2 } = renderHook(() => useTestChat());
    await act(async () => { await result2.current.sendMessage("test"); });

    expect(result2.current.error).toBeNull();
    expect(lastAgent(result2)?.verificationSteps).toBeUndefined();

    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "verification_step", step: { bad: 1 }, step_status: "completed",
      }));
      onComplete();
    });
    const { result: result3 } = renderHook(() => useTestChat());
    await act(async () => { await result3.current.sendMessage("test"); });

    expect(result3.current.error).toBeNull();
    expect(lastAgent(result3)?.verificationSteps).toBeUndefined();

    // An inherited-key near-miss: "toString" resolves on the prototype
    // chain — the own-property gate must reject it like any non-member.
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "verification_step", step: "toString", step_status: "completed",
      }));
      onComplete();
    });
    const { result: result3b } = renderHook(() => useTestChat());
    await act(async () => { await result3b.current.sendMessage("test"); });

    expect(result3b.current.error).toBeNull();
    expect(lastAgent(result3b)?.verificationSteps).toBeUndefined();

    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "verification_step", step: "alert_check", step_status: "in_progress", detail: { bad: 1 },
      }));
      onComplete();
    });
    const { result: result4 } = renderHook(() => useTestChat());
    await act(async () => { await result4.current.sendMessage("test"); });

    expect(result4.current.error).toBeNull();
    const steps = lastAgent(result4)?.verificationSteps ?? [];
    expect(steps[0]?.step).toBe("alert_check");
    expect(steps[0]?.status).toBe("in_progress");
    expect(steps[0]?.detail).toBeUndefined();
  });

  it("UT-CONSOLE-503-004b: contract step names pass verbatim, including metrics_check and phase_transition (no-regression)", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "verification_step", step: "metrics_check", step_status: "completed",
        detail: "Metrics comparison completed", elapsed_s: 42,
      }));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    const steps = lastAgent(result)?.verificationSteps ?? [];
    expect(steps[0]).toMatchObject({ step: "metrics_check", status: "completed", detail: "Metrics comparison completed", elapsedSeconds: 42 });

    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "verification_step", step: "phase_transition", step_status: "failed",
        detail: "EA phase: Failed",
      }));
      onComplete();
    });
    const { result: result2 } = renderHook(() => useTestChat());
    await act(async () => { await result2.current.sendMessage("test"); });

    const steps2 = lastAgent(result2)?.verificationSteps ?? [];
    expect(steps2[0]).toMatchObject({ step: "phase_transition", status: "failed", detail: "EA phase: Failed" });
  });

  it("UT-CONSOLE-503-005: decision options with non-string name/description/ruled_out_reason and non-record parameters abstain; valid values pass verbatim", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "decision" },
        JSON.stringify({
          options: [{
            workflow_id: "w1", name: { bad: 1 }, description: { bad: 1 },
            ruled_out_reason: { bad: 1 }, parameters: 42, risk: "low",
          }],
        }),
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.error).toBeNull();
    // parameters: 42 is genuinely non-record — abstains; a record with
    // non-string VALUES passes the gate (value typing is unvalidated
    // by design — render-only consumers).
    const opt = lastAgent(result)?.workflowOptions?.[0];
    expect(opt?.name).toBeUndefined();
    expect(opt?.description).toBeUndefined();
    expect(opt?.ruledOutReason).toBeUndefined();
    expect(opt?.parameters).toBeUndefined();
    expect(opt?.workflowId).toBe("w1");

    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "decision" },
        JSON.stringify({
          options: [{
            workflow_id: "w2", name: "Restart pod", description: "Restarts the pod",
            ruled_out_reason: "wrong cluster", parameters: { TARGET_RESOURCE_NAME: "api" }, risk: "low",
          }],
        }),
      ));
      onComplete();
    });
    const { result: result2 } = renderHook(() => useTestChat());
    await act(async () => { await result2.current.sendMessage("test"); });

    const opt2 = lastAgent(result2)?.workflowOptions?.[0];
    expect(opt2).toMatchObject({
      workflowId: "w2", name: "Restart pod", description: "Restarts the pod",
      ruledOutReason: "wrong cluster", parameters: { TARGET_RESOURCE_NAME: "api" },
    });

    // An array passes isRecord — the exclusion keeps it out of the
    // Record<string, string> field (the a2a-status-client precedent).
    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent(
        { type: "decision" },
        JSON.stringify({ options: [{ workflow_id: "w3", parameters: ["a", "b"] }] }),
      ));
      onComplete();
    });
    const { result: result3 } = renderHook(() => useTestChat());
    await act(async () => { await result3.current.sendMessage("test"); });

    // The option SURVIVED — only its parameters abstained (a
    // whole-item drop would also leave parameters undefined).
    const optArr = lastAgent(result3)?.workflowOptions?.[0];
    expect(optArr?.workflowId).toBe("w3");
    expect(optArr?.parameters).toBeUndefined();

    // The artifact branch maps the same fields through the SAME shared
    // normalizer — pin the parity arm (a decision-only probe would miss
    // a reintroduced divergent copy). An id-less option abstains the
    // whole item; a null element abstains without throwing (the
    // item-shape gate).
    mockStream(({ onEvent, onComplete }) => {
      onEvent(progressArtifact(
        {
          type: "investigation_summary", schema_version: "1.0",
          options: [
            { workflow_id: { bad: 1 }, name: { bad: 1 }, ruled_out_reason: { bad: 1 }, parameters: 42 },
            null,
            { workflow_id: "w-art", name: { bad: 1 } },
          ],
        },
        { type: "investigation_summary" },
        "",
      ));
      onComplete();
    });
    const { result: result4 } = renderHook(() => useTestChat());
    await act(async () => { await result4.current.sendMessage("test"); });

    expect(result4.current.error).toBeNull();
    // Only the id-bearing item survives; its malformed name abstains.
    const opts4 = lastAgent(result4)?.workflowOptions ?? [];
    expect(opts4).toHaveLength(1);
    expect(opts4[0]?.workflowId).toBe("w-art");
    expect(opts4[0]?.name).toBeUndefined();
  });

  it("UT-CONSOLE-503-006: an empty-string boundary abstains like a non-string at the execution_progress and verification_step sites", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent(progressArtifact(
        {
          type: "execution_progress", schema_version: "1.0", current_phase: "Verifying",
          rr_name: "", cluster_id: "",
        },
        { type: "execution_progress" },
        "",
      ));
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    const agent = lastAgent(result);
    expect(result.current.error).toBeNull();
    // The update landed — the Verifying mapping stamped despite the
    // empty-string rr_name/cluster_id abstaining.
    expect(agent?.phase).toBe("verifying");
    expect(agent?.rrId).toBeUndefined();
    expect(agent?.clusterId).toBeUndefined();

    mockStream(({ onEvent, onComplete }) => {
      onEvent(statusEvent({
        type: "verification_step", step: "alert_check", step_status: "in_progress", detail: "",
      }));
      onComplete();
    });
    const { result: result2 } = renderHook(() => useTestChat());
    await act(async () => { await result2.current.sendMessage("test"); });

    // The step LANDED — only its detail abstained (a whole-update drop
    // would also leave detail undefined and pass vacuously).
    const steps6 = lastAgent(result2)?.verificationSteps ?? [];
    expect(steps6).toHaveLength(1);
    expect(steps6[0]?.step).toBe("alert_check");
    expect(steps6[0]?.status).toBe("in_progress");
    expect(steps6[0]?.detail).toBeUndefined();
  });

  it("UT-CONSOLE-503-007: a non-string text part abstains from the summary fallback — the wire parts are untrusted too", async () => {
    mockStream(({ onEvent, onComplete }) => {
      onEvent({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-1",
        artifact: {
          artifactId: "sum-x",
          parts: [
            { kind: "data", data: { type: "investigation_summary", schema_version: "1.0", rca: { severity: "high", confidence: 0.7, target: "x", causal_chain: [] } }, mediaType: "application/json" },
            { kind: "text", text: { bad: 1 } },
          ],
          metadata: { type: "investigation_summary" },
        },
        lastChunk: true,
        append: false,
      });
      onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    expect(result.current.error).toBeNull();
    // Pre-fix the malformed part stringified into "[object Object]";
    // the abstain leaves the empty fallback.
    expect(lastAgent(result)?.rca?.summary).toBe("");
  });
});
