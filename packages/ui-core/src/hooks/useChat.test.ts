import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useState, createElement, type ReactNode } from "react";
import { useChatWithSession, A2A_DISPATCH_FAILED_MESSAGE } from "./useChat";
import { AuthContext, type AuthLifecycle, type KubernautAuthProvider } from "../providers/auth";
import { ConfigContext } from "../providers/config";
import type { RCAData, WorkflowOption } from "./useChat";
import { createPageChatSession } from "../lib/page-chat-session";
import { streamA2A } from "../lib/a2a-client";

// #294 (ADR-011): the legacy no-argument useChat() (tab-global
// sessionStorage persistence) was removed. Unit tests mount the hook on the
// production page-memory session seam instead — same owner machinery, no
// browser storage. One session is kept per mounted hook (useState), matching
// the production owner's per-provider session identity.
function useTestChat() {
  const [session] = useState(() => createPageChatSession());
  return useChatWithSession(session);
}

vi.mock("../lib/a2a-client", () => ({
  buildStreamRequest: vi.fn(() => ({ jsonrpc: "2.0", method: "message/stream", params: { message: { parts: [{ kind: "text", text: "test" }] } } })),
  streamA2A: vi.fn(async (_req: unknown, opts: { onComplete?: () => void }) => {
    opts.onComplete?.();
  }),
}));

vi.mock("../lib/a2a-mock", () => ({
  mockStreamA2A: vi.fn(async (_text: string, onEvent: (evt: unknown) => void) => {
    onEvent({
      kind: "artifact-update",
      taskId: "t1",
      contextId: "ctx-mock",
      artifact: { artifactId: "a1", parts: [{ kind: "text", text: "mock response" }] },
      append: true,
    });
  }),
}));

describe("useChat", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("Console #168: verification updates the latest agent message, not earlier messages", async () => {
    vi.useRealTimers();
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working" },
        metadata: { type: "verification_step", step: "alert_check", step_status: "in_progress" },
      });
      options.onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    act(() => result.current.setMessages([{ id: "older", role: "agent", text: "older", timestamp: 1 }]));
    await act(async () => { await result.current.sendMessage("verify"); });
    const agents = result.current.messages.filter((message) => message.role === "agent");
    expect(agents[0].verificationSteps).toBeUndefined();
    expect(agents.at(-1)?.verificationSteps?.[0].step).toBe("alert_check");
  });

  it("Console #168: verification steps update in place with retry/elapsed/detail fields", async () => {
    vi.useRealTimers();
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working" },
        metadata: { type: "verification_step", step: "alert_check", step_status: "in_progress" },
      });
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working" },
        metadata: {
          // The emitter spells decay retries in_progress with
          // retry_count (the wire contract).
          type: "verification_step", step: "alert_check", step_status: "in_progress",
          detail: "alert manager slow to respond", elapsed_s: 12, retry_count: 2,
        },
      });
      // A step without a status is ignored, not recorded as a malformed entry.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working" },
        metadata: { type: "verification_step", step: "rollback" },
      });
      // A non-member step name abstains the whole update — the
      // membership gate (not just truthiness) drops it.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working" },
        metadata: { type: "verification_step", step: "bogus_check", step_status: "completed" },
      });
      // A newly-accepted contract name lands.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working" },
        metadata: { type: "verification_step", step: "metrics_check", step_status: "completed" },
      });
      // A non-member STATUS abstains the whole update — the status
      // membership gate (not just truthiness) drops it.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working" },
        metadata: { type: "verification_step", step: "alert_check", step_status: "retrying" },
      });
      // Non-finite counters abstain their fields — Infinity/NaN never
      // reach the rendered timer.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working" },
        metadata: { type: "verification_step", step: "health_check", step_status: "completed", elapsed_s: Infinity, retry_count: NaN },
      });
      options.onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("verify"); });
    const lastAgent = result.current.messages.filter((m) => m.role === "agent").at(-1);
    expect(lastAgent?.verificationSteps).toHaveLength(3);
    expect(lastAgent?.verificationSteps?.[0]).toMatchObject({
      step: "alert_check",
      status: "in_progress",
      detail: "alert manager slow to respond",
      elapsedSeconds: 12,
      retryCount: 2,
    });
    expect(lastAgent?.verificationSteps?.[1]).toMatchObject({
      step: "metrics_check",
      status: "completed",
    });
    // The non-finite counter fields abstained — the health_check step
    // landed while Infinity/NaN never reached elapsedSeconds/retryCount
    // (direct property assertions: toMatchObject ignores undefined
    // expectations, so the object form would pass vacuously).
    const health = lastAgent?.verificationSteps?.[2];
    expect(health?.step).toBe("health_check");
    expect(health?.status).toBe("completed");
    expect(health?.elapsedSeconds).toBeUndefined();
    expect(health?.retryCount).toBeUndefined();
  });

  it("Console #168: status phases map Skipped and Cancelled to the complete phase", async () => {
    vi.useRealTimers();
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      for (const phase of ["SomethingUnknown", "Skipped", "Cancelled"]) {
        options.onEvent({
          kind: "status-update", taskId: "t1", contextId: "ctx",
          status: { state: "working" },
          metadata: { type: "keepalive", rr_id: `rr-${phase}`, phase },
        });
      }
      options.onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("verify"); });
    // The last mapped phase wins; both terminal variants land on "complete".
    expect(result.current.currentPhase).toBe("complete");
  });

  // SC-5: Denial of Service Protection
  // Rate limiting prevents operator input from flooding the backend
  describe("SC-5: Rate limiting protects against input flooding", () => {
    it("UT-CONSOLE-CHAT-001: rejects rapid-fire messages within 500ms cooldown", async () => {
      vi.useRealTimers();
      const { result } = renderHook(() => useTestChat());

      await act(async () => {
        await result.current.sendMessage("first");
      });

      const countAfterFirst = result.current.messages.length;

      await act(async () => {
        await result.current.sendMessage("second");
      });

      expect(result.current.messages.length).toBe(countAfterFirst);
    });

    it("UT-CONSOLE-CHAT-002: allows messages after cooldown expires", async () => {
      vi.useRealTimers();
      const { result } = renderHook(() => useTestChat());

      await act(async () => {
        await result.current.sendMessage("first");
      });

      const countAfterFirst = result.current.messages.length;

      await new Promise((r) => setTimeout(r, 600));

      await act(async () => {
        await result.current.sendMessage("second");
      });

      expect(result.current.messages.length).toBeGreaterThan(countAfterFirst);
    });
  });

  // AU-10: Non-repudiation — conversation context preserved for audit trail
  describe("AU-10: Conversation state and session isolation", () => {
    it("UT-CONSOLE-CHAT-003: streamed messages stay in owner memory and never touch the retired tab-global keys", async () => {
      vi.useRealTimers();
      const { result } = renderHook(() => useTestChat());

      await act(async () => {
        await result.current.sendMessage("hello");
      });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });

      expect(result.current.messages.length).toBeGreaterThan(0);
      expect(result.current.messages[0].text).toBe("hello");
      expect(result.current.messages[0].role).toBe("user");
      // #294 (ADR-011): the retired tab-global sessionStorage keys have no
      // reader or writer — unbound conversation content must not leak into
      // browser storage (fail-closed session isolation).
      for (const key of ["kubernaut-console-messages", "kubernaut-console-context", "kubernaut-pending-context", "kubernaut-console-phase", "kubernaut-console-workflow-resolved"]) {
        expect(sessionStorage.getItem(key)).toBeNull();
      }
    });

    it("UT-CONSOLE-CHAT-004: content left by the retired legacy path is never bound to a fresh owner", async () => {
      vi.useRealTimers();
      // Residual data written by an old deployment of the legacy path must
      // not surface in (or bind to) a newly mounted owner.
      sessionStorage.setItem("kubernaut-console-messages", JSON.stringify([
        { id: "msg-1", role: "user", text: "restored message", timestamp: Date.now() },
      ]));

      const { result } = renderHook(() => useTestChat());

      expect(result.current.messages).toHaveLength(0);
      expect(result.current.error).toBeNull();
      expect(result.current.canSendMessage()).toBe(true);
    });

    it("UT-CONSOLE-CHAT-005: clearHistory removes conversation history and rebinds to a fresh A2A session", async () => {
      vi.useRealTimers();
      const { result } = renderHook(() => useTestChat());

      const previousContext = result.current.getConversationId();
      expect(previousContext).toBeTruthy();

      act(() => {
        result.current.clearHistory();
      });

      expect(result.current.messages).toHaveLength(0);
      // "New conversation" must guarantee a genuinely new backend session
      // (see clearHistory's doc comment) -- so the in-memory session
      // context is replaced with a fresh UUID, not merely dropped, closing
      // a gap where AF's SessionInterceptor could otherwise silently
      // reattach the "new" conversation to a still-active prior session
      // server-side.
      const newContext = result.current.getConversationId();
      expect(newContext).toBeTruthy();
      expect(newContext).not.toBe(previousContext);
      expect(newContext).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    });

    it("UT-CONSOLE-168-047: a failed context rotation reports the failure instead of a silent reset", () => {
      vi.useRealTimers();
      // A context generator that yields an invalid id (mirrors the
      // browser-level crypto.randomUUID failure exercised by
      // E2E-CONSOLE-170-003): the failed reset must not leave the owner
      // with a usable prior context.
      const session = createPageChatSession(() => "");
      const { result } = renderHook(() => useChatWithSession(session));

      let outcome: boolean | undefined;
      act(() => { outcome = result.current.clearHistory(); });

      expect(outcome).toBe(false);
      expect(result.current.getConversationId()).toBeUndefined();
      expect(result.current.canSendMessage()).toBe(false);
      expect(result.current.error).toBe("Unable to create a fresh conversation context. Try New conversation again.");
    });
  });

  describe("Extended decision payload with RCA", () => {
    // SI-7: Software, Firmware, and Information Integrity — decision payload integrity verification
    it("UT-CONSOLE-CHAT-006: parses RCA fields from extended decision payload", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "input-required",
            message: {
              role: "agent",
              parts: [{
                kind: "text",
                text: JSON.stringify({
                  session_id: "sess-1",
                  summary: "ConfigMap app-config contains an invalid directive.",
                  rca: {
                    severity: "critical",
                    confidence: 0.95,
                    causal_chain: [
                      "Signal: Pod web-frontend in CrashLoopBackOff",
                      "Why? invalid directive in config.yaml",
                      "Root cause: Bad commit synced via ArgoCD",
                    ],
                    target: "ConfigMap/app-config in demo-webui",
                    tool_calls_count: 19,
                    llm_turns: 17,
                    prompt_tokens: 1200,
                    completion_tokens: 450,
                    total_tokens: 1650,
                  },
                  options: [
                    { workflow_id: "git-revert-v2", name: "git-revert-v2", description: "Reverts commit", risk: "low", recommended: true, parameters: { TARGET_RESOURCE_NAME: "app-config" } },
                  ],
                }),
              }],
            },
          },
          metadata: { type: "decision" },
          final: true,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.rca).toBeDefined();
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      const rca: RCAData = agentMsg.rca!;
      expect(rca.severity).toBe("critical");
      expect(rca.confidence).toBe(0.95);
      expect(rca.causalChain).toHaveLength(3);
      expect(rca.target).toBe("ConfigMap/app-config in demo-webui");
      expect(rca.toolCallsCount).toBe(19);
      expect(rca.llmTurns).toBe(17);
      expect(rca.promptTokens).toBe(1200);
      expect(rca.completionTokens).toBe(450);
      expect(rca.totalTokens).toBe(1650);
      expect(rca.tokenMetricsAvailable).toBe(true);
      expect(rca.metricsPending).toBe(false);
      expect(rca.summary).toBe("ConfigMap app-config contains an invalid directive.");
    });

    it("UT-CONSOLE-CHAT-006a: does not treat zero RCA metrics as final after observing a tool call", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "kubectl get pods" }] } },
          metadata: { type: "tool_call" },
        });
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "input-required",
            message: {
              role: "agent",
              parts: [{ kind: "text", text: JSON.stringify({
                summary: "Investigation complete.",
                rca: { severity: "high", confidence: 0.98, target: "Deployment/worker", tool_calls_count: 0, llm_turns: 0 },
                options: [],
              }) }],
            },
          },
          metadata: { type: "decision" },
          final: true,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("investigate"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.rca?.metricsPending).toBe(true);
      });
    });

    // SI-7: Software, Firmware, and Information Integrity — workflow parameters parsed faithfully from backend
    it("UT-CONSOLE-CHAT-007: parses workflow parameters and ruledOutReason from decision payload", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "input-required",
            message: {
              role: "agent",
              parts: [{
                kind: "text",
                text: JSON.stringify({
                  session_id: "sess-1",
                  summary: "Test summary",
                  options: [
                    {
                      workflow_id: "git-revert-v2",
                      name: "git-revert-v2",
                      description: "Reverts commit",
                      risk: "low",
                      recommended: true,
                      parameters: {
                        TARGET_RESOURCE_NAMESPACE: "demo-webui",
                        TARGET_RESOURCE_KIND: "v1/ConfigMap",
                        TARGET_RESOURCE_NAME: "app-config",
                      },
                    },
                    {
                      workflow_id: "patch-configuration-v1",
                      name: "patch-configuration-v1",
                      description: "Patches ConfigMap",
                      risk: "high",
                      recommended: false,
                      ruled_out_reason: "selfHeal:true will revert in-cluster patches",
                    },
                  ],
                }),
              }],
            },
          },
          metadata: { type: "decision" },
          final: true,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.workflowOptions).toBeDefined();
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      const opts: WorkflowOption[] = agentMsg.workflowOptions!;

      expect(opts[0].parameters).toEqual({
        TARGET_RESOURCE_NAMESPACE: "demo-webui",
        TARGET_RESOURCE_KIND: "v1/ConfigMap",
        TARGET_RESOURCE_NAME: "app-config",
      });
      expect(opts[1].ruledOutReason).toBe("selfHeal:true will revert in-cluster patches");
    });

    it("UT-CONSOLE-CHAT-008: sets phase to 'decision' when decision payload is received", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "input-required",
            message: {
              role: "agent",
              parts: [{
                kind: "text",
                text: JSON.stringify({
                  session_id: "sess-1",
                  summary: "RCA summary",
                  options: [{ workflow_id: "wf-1", name: "Test", description: "desc", recommended: true }],
                }),
              }],
            },
          },
          metadata: { type: "decision" },
          final: true,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.phase).toBe("decision");
      });
    });

    it("UT-CONSOLE-CHAT-009: parses preflight thinking entries with type 'preflight'", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "Checking for existing active remediation..." }] },
          },
          metadata: { type: "preflight" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.thinking).toHaveLength(1);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      expect(agentMsg.thinking![0].type).toBe("preflight");
      expect(agentMsg.thinking![0].text).toBe("Checking for existing active remediation...");
    });

    it("UT-CONSOLE-CHAT-010: parses tool_call thinking entries", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "kubectl_get ConfigMap/app-config" }] },
          },
          metadata: { type: "tool_call" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.thinking).toHaveLength(1);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      expect(agentMsg.thinking![0].type).toBe("tool_call");
    });

    it("UT-CONSOLE-CHAT-011: exposes investigationStartTime when rr_id is received", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Starting" }] } },
          metadata: { type: "rr_update", rr_id: "rr-test-001", phase: "Investigating" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());

      await act(async () => { await result.current.sendMessage("investigate pod crash"); });

      await waitFor(() => {
        expect(result.current.investigationStartTime).toBeDefined();
      });
      expect(typeof result.current.investigationStartTime).toBe("number");
    });
  });

  // AU-3, SI-4: Fleet cluster_id propagation into the investigation context
  // banner (kubernaut-console#35, upstream kubernaut#1409/#1653). Verified
  // against 4 independent backend wire paths — see docs/tests/35/TEST_PLAN.md
  // (TP-CONSOLE-35) for the full provenance trace of each path.
  describe("AU-3, SI-4: cluster_id propagation into context banner (#35, upstream #1409/#1653)", () => {
    it("UT-CONSOLE-CHAT-048: parses cluster_id from status-update rr_id metadata", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Starting" }] } },
          metadata: { type: "rr_update", rr_id: "rr-cluster-048", cluster_id: "cluster-east-1" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.clusterId).toBe("cluster-east-1");
      });
    });

    it("UT-CONSOLE-CHAT-049: parses cluster_id from investigation_summary artifact into RCAData and ChatMessage", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "inv-cluster-049",
            parts: [{
              kind: "data",
              data: {
                session_id: "sess-049",
                rr_id: "rr-049",
                signal_name: "KubePodCrashLooping",
                cluster_id: "cluster-fleet-a",
                summary: "OOMKill detected",
                rca: {
                  severity: "critical",
                  confidence: 0.9,
                  target: "Deployment/web-frontend",
                  causal_chain: ["OOM"],
                  tool_calls_count: 5,
                  llm_turns: 3,
                },
                options: [],
              },
              mediaType: "application/json",
            }],
            metadata: { schema: "investigation_summary" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.clusterId).toBe("cluster-fleet-a");
        expect(agentMsg?.rca?.clusterId).toBe("cluster-fleet-a");
      });
    });

    it("UT-CONSOLE-CHAT-050: parses cluster_id from execution_progress artifact", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "progress-050",
            parts: [{
              kind: "data",
              data: {
                type: "execution_progress",
                schema_version: "1.0",
                rr_name: "rr-050",
                current_phase: "Executing",
                started_at: "2026-06-11T10:00:00Z",
                cluster_id: "cluster-fleet-a",
              },
              mediaType: "application/json",
            }],
            metadata: { type: "execution_progress" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.clusterId).toBe("cluster-fleet-a");
      });
    });

    // SI-10: proves the fix targets the status-update ENVELOPE metadata
    // (mergeRRContext), not the parsed JSON text body — cluster_id never
    // appears in the FunctionResponse-sourced JSON body for this event type,
    // only in the envelope (see TP-CONSOLE-35 section 2, path 4).
    it("UT-CONSOLE-CHAT-051 [SI-10]: parses cluster_id from decision status-update envelope metadata, not the JSON body", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "input-required",
            message: {
              role: "agent",
              parts: [{
                kind: "text",
                text: JSON.stringify({
                  session_id: "sess-051",
                  summary: "ConfigMap app-config contains an invalid directive.",
                  rca: {
                    severity: "critical",
                    confidence: 0.95,
                    causal_chain: ["Bad commit"],
                    target: "ConfigMap/app-config",
                    tool_calls_count: 10,
                    llm_turns: 5,
                  },
                  options: [],
                  // cluster_id intentionally absent from the JSON body — it
                  // only ever reaches this event via envelope metadata.
                }),
              }],
            },
          },
          metadata: { type: "decision", cluster_id: "cluster-b" },
          final: true,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.clusterId).toBe("cluster-b");
      });
    });

    // SI-10: local-hub RRs omit cluster_id entirely at the source (ADR-065) —
    // Console must not synthesize a false empty-string value.
    it("UT-CONSOLE-CHAT-052 [SI-10]: clusterId stays undefined when cluster_id is absent (local-hub RR, no false empty-string attribution)", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "inv-no-cluster-052",
            parts: [{
              kind: "data",
              data: {
                session_id: "sess-052",
                rr_id: "rr-052",
                summary: "OOM on frontend",
                rca: {
                  severity: "high",
                  confidence: 0.85,
                  target: "Deployment/web-frontend",
                  causal_chain: ["OOM"],
                  tool_calls_count: 3,
                  llm_turns: 2,
                },
                options: [],
              },
              mediaType: "application/json",
            }],
            metadata: { schema: "investigation_summary" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.rca).toBeDefined();
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      expect(agentMsg.clusterId).toBeUndefined();
      expect(agentMsg.rca?.clusterId).toBeUndefined();
    });
  });

  // AU-2/AU-3: Audit Events / Content of Audit Records — BR-AI-086's captured
  // LLM reasoning must be visible to the operator (not silently dropped) so
  // the live investigation view carries the same evidentiary content already
  // guaranteed in the audit trail. IR-4: Incident Handling — operators need
  // this content during, not only after, an active investigation.
  describe("AU-2/AU-3, IR-4: Captured LLM reasoning content visibility (BR-AI-086, #1634/#1635)", () => {
    it("UT-CONSOLE-CHAT-046: parses reasoning_content thinking entries with type 'reasoning_content'", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "Memory usage climbed steadily before the OOMKill, consistent with a slow leak." }] },
          },
          metadata: { type: "reasoning_content" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.thinking).toHaveLength(1);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      expect(agentMsg.thinking![0].type).toBe("reasoning_content");
      expect(agentMsg.thinking![0].text).toBe("Memory usage climbed steadily before the OOMKill, consistent with a slow leak.");
    });

    // SI-4: Information System Monitoring — #1637/kubernaut-console#33: AF now
    // relays live KA events for pooled kubernaut_message follow-up turns, not
    // just the initial investigation. Regression guard against any implicit
    // Console-side assumption that monitoring/visibility stops after turn 1.
    it("UT-CONSOLE-CHAT-047 [SI-4]: reasoning_content streams correctly on a follow-up turn, not just the first", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementationOnce(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "Initial investigation reasoning." }] },
          },
          metadata: { type: "reasoning_content" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("investigate"); });

      await waitFor(() => {
        const firstAgentMsg = result.current.messages.find(m => m.role === "agent");
        expect(firstAgentMsg?.thinking).toHaveLength(1);
      });

      await new Promise((r) => setTimeout(r, 600));

      mockedStream.mockImplementationOnce(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "Follow-up turn reasoning after operator asked a clarifying question." }] },
          },
          metadata: { type: "reasoning_content" },
        });
        opts.onComplete?.();
      });

      await act(async () => { await result.current.sendMessage("what about the other pod?"); });

      await waitFor(() => {
        const agentMessages = result.current.messages.filter(m => m.role === "agent");
        expect(agentMessages).toHaveLength(2);
        expect(agentMessages[1]?.thinking).toHaveLength(1);
      });

      const agentMessages = result.current.messages.filter(m => m.role === "agent");
      expect(agentMessages[1].thinking![0].type).toBe("reasoning_content");
      expect(agentMessages[1].thinking![0].text).toBe("Follow-up turn reasoning after operator asked a clarifying question.");
    });

    // AU-3, IR-4, SI-10: redaction-aware placeholder (kubernaut-console#32,
    // upstream kubernaut#1716). Contract signed off on #1716: a redacted turn
    // reuses this same reasoning_content channel with metadata.redacted=true
    // and always-empty text — a boolean-only "reasoning occurred, provider
    // withheld it" signal, never opaque/replay content on the wire.
    it("UT-CONSOLE-CHAT-053 [SI-10]: pushes a redacted ThinkingEntry despite empty text", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "" }] },
          },
          metadata: { type: "reasoning_content", redacted: true },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.thinking).toHaveLength(1);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      expect(agentMsg.thinking![0].type).toBe("reasoning_content");
      expect(agentMsg.thinking![0].redacted).toBe(true);
      expect(agentMsg.thinking![0].text).toBe("");
    });

    it("UT-CONSOLE-CHAT-054 [SI-10]: a redacted turn creates a separate entry, never merged into a preceding reasoning_content entry", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "Visible reasoning before the redacted turn." }] },
          },
          metadata: { type: "reasoning_content" },
        });
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "" }] },
          },
          metadata: { type: "reasoning_content", redacted: true },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.thinking).toHaveLength(2);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      expect(agentMsg.thinking![0].redacted).toBeUndefined();
      expect(agentMsg.thinking![0].text).toBe("Visible reasoning before the redacted turn.");
      expect(agentMsg.thinking![1].redacted).toBe(true);
      expect(agentMsg.thinking![1].text).toBe("");
    });
  });

  // SI-17: Fail-Safe Procedures — error handling
  describe("SI-17: Error handling and connection resilience", () => {
    it("UT-CONSOLE-CHAT-012: onError sets error state with message", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onError(new Error("Backend unavailable"));
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.error).toBe("Backend unavailable");
      });
      expect(result.current.isStreaming).toBe(false);
      expect(result.current.connectionStatus).toBe("idle");
    });

    it("UT-CONSOLE-CHAT-013: onReconnecting sets connectionStatus without showing error banner", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onReconnecting?.(2);
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.connectionStatus).toBe("reconnecting");
      });
      expect(result.current.error).toBeNull();
    });

    it("UT-CONSOLE-CHAT-014: onConnectionLost sets connectionStatus to 'lost'", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onConnectionLost?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.connectionStatus).toBe("lost");
      });
    });

    it("UT-CONSOLE-CHAT-014a: onConnectionLost after a terminal event stays connected", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: { state: "completed", message: { role: "agent", parts: [{ kind: "text", text: "done" }] } },
          final: true,
        });
        opts.onComplete?.();
        opts.onConnectionLost?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });
      // The turn already ended; a post-terminal transport drop must not
      // flip the UI back to a "lost" connection.
      expect(result.current.connectionStatus).not.toBe("lost");
    });

    it("UT-CONSOLE-CHAT-013a: onReconnecting after a terminal event stays connected", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: { state: "input-required", message: { role: "agent", parts: [{ kind: "text", text: "decision" }] } },
          final: true,
        });
        opts.onComplete?.();
        opts.onReconnecting?.(1);
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });
      expect(result.current.connectionStatus).not.toBe("reconnecting");
    });

    it("UT-CONSOLE-CHAT-014b: onStreamInterrupted surfaces the interruption message", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onStreamInterrupted?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.connectionStatus).toBe("interrupted");
      });
      expect(result.current.error).toBeTruthy();
      expect(result.current.isStreaming).toBe(false);
    });

    // friendlyError maps raw transport failures to operator-readable text;
    // every classification branch must produce its distinct message.
    it.each([
      ["fetch failed", "Unable to reach the server. Check your connection and try again."],
      ["HTTP 502 Bad Gateway", "The server encountered an error. Please try again in a moment."],
      ["HTTP 401 Unauthorized", "Your session has expired. Please sign in again."],
      ["HTTP 429 Too Many Requests", "Too many requests. Please wait a moment before trying again."],
      ["request timeout after 30s", "The request timed out. Please try again."],
      ["maximum retries exceeded", "Connection lost after multiple retries. Please check your network."],
      ["something novel", "something novel"],
    ])("UT-CONSOLE-CHAT-014c: classifies %j", async (raw, expected) => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      vi.mocked(streamFn).mockImplementation(async (_req, opts) => {
        opts.onError(new Error(raw));
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => expect(result.current.error).toBe(expected));
    });
  });

  // SC-5: Cancel stream control
  describe("SC-5: cancelStream aborts active connection", () => {
    it("UT-CONSOLE-CHAT-015: cancelStream aborts controller, resets streaming and connection", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      let signalRef: AbortSignal | undefined;
      mockedStream.mockImplementation(async (_req, opts) => {
        signalRef = opts.signal;
        return new Promise(() => {});
      });

      const { result } = renderHook(() => useTestChat());
      act(() => { result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(true);
      });

      act(() => { result.current.cancelStream(); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
        expect(result.current.connectionStatus).toBe("idle");
      });
      expect(signalRef?.aborted).toBe(true);
    });
  });

  // IR-4: Output event parsing (execution steps)
  describe("IR-4: Execution step output parsing", () => {
    it("UT-CONSOLE-CHAT-016: parses output event into phase 'remediation'", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: {
              role: "agent",
              parts: [{
                kind: "text",
                text: JSON.stringify({
                  steps: [
                    { id: "s1", label: "Cloning GitOps repository", state: "done" },
                    { id: "s2", label: "Reverting commit", state: "running" },
                  ],
                  completed: false,
                }),
              }],
            },
          },
          metadata: { type: "output" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.phase).toBe("remediation");
      });
    });

    it("UT-CONSOLE-CHAT-017: sets phase to 'complete' when output steps are done", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: {
              role: "agent",
              parts: [{
                kind: "text",
                text: JSON.stringify({
                  steps: [{ id: "s1", label: "Done step", state: "done" }],
                  completed: true,
                }),
              }],
            },
          },
          metadata: { type: "output" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.phase).toBe("complete");
      });
    });
  });

  // SI-7: Payload integrity - truncation and malformed handling
  describe("SI-7: Truncated and malformed payload handling", () => {
    it("UT-CONSOLE-CHAT-018: ignores truncated decision payload (>=512 chars ending with '...')", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      const longText = "x".repeat(512) + "...";

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "input-required",
            message: { role: "agent", parts: [{ kind: "text", text: longText }] },
          },
          metadata: { type: "decision" },
          final: true,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.phase).not.toBe("decision");
      expect(agentMsg?.rca).toBeUndefined();
      expect(agentMsg?.workflowOptions).toBeUndefined();
    });

    it("UT-CONSOLE-CHAT-019: ignores truncated output payload (>=512 chars ending with '...')", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      const longText = "y".repeat(512) + "...";

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: longText }] },
          },
          metadata: { type: "output" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.phase).toBeUndefined();
    });

    it("UT-CONSOLE-CHAT-020: gracefully handles malformed JSON in decision payload", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "input-required",
            message: { role: "agent", parts: [{ kind: "text", text: "{not valid json" }] },
          },
          metadata: { type: "decision" },
          final: true,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.rca).toBeUndefined();
      expect(agentMsg?.workflowOptions).toBeUndefined();
    });

    it("UT-CONSOLE-CHAT-021: gracefully handles malformed JSON in output payload", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "broken json {{" }] },
          },
          metadata: { type: "output" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.phase).toBeUndefined();
    });
  });

  describe("SI-7: Structured artifact handling (A2A DataPart)", () => {
    it("UT-CONSOLE-CHAT-022: parses investigation_summary DataPart into rca and workflowOptions", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "investigation-001",
            parts: [
              {
                kind: "data",
                data: {
                  type: "investigation_summary",
                  schema_version: "1.0",
                  session_id: "ka-session-1",
                  rr_id: "rr-abc123",
                  summary: "Root cause identified: OOM kill on worker deployment.",
                  rca: {
                    severity: "high",
                    confidence: 0.92,
                    target: "Deployment/worker",
                    causal_chain: ["OOM kill", "memory limit too low"],
                    rca_summary: "The worker is OOM-killing.",
                    tool_calls_count: 8,
                    llm_turns: 3,
                    prompt_tokens: 1200,
                    completion_tokens: 450,
                    total_tokens: 1650,
                  },
                  options: [
                    {
                      workflow_id: "rollback-v1",
                      name: "Rolling restart",
                      description: "Restart pods sequentially",
                      risk: "low",
                      recommended: true,
                      parameters: { TARGET_NAMESPACE: "demo-checkout" },
                    },
                  ],
                },
                mediaType: "application/json",
                metadata: { schema: "investigation_summary", schema_version: "1.0" },
              },
              {
                kind: "text",
                text: "Investigation complete. Severity: high.",
              },
            ],
            metadata: { type: "investigation_summary" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("investigate"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.phase).toBe("decision");
      expect(agentMsg?.rca).toBeDefined();
      expect(agentMsg?.rca?.severity).toBe("high");
      expect(agentMsg?.rca?.confidence).toBe(0.92);
      expect(agentMsg?.rca?.target).toBe("Deployment/worker");
      expect(agentMsg?.rca?.causalChain).toEqual(["OOM kill", "memory limit too low"]);
      expect(agentMsg?.rca?.toolCallsCount).toBe(8);
      expect(agentMsg?.rca?.llmTurns).toBe(3);
      expect(agentMsg?.rca?.promptTokens).toBe(1200);
      expect(agentMsg?.rca?.completionTokens).toBe(450);
      expect(agentMsg?.rca?.totalTokens).toBe(1650);
      expect(agentMsg?.rca?.tokenMetricsAvailable).toBe(true);
      expect(agentMsg?.rca?.metricsPending).toBe(false);
      expect(agentMsg?.rca?.summary).toBe("Root cause identified: OOM kill on worker deployment.");
      expect(agentMsg?.workflowOptions).toHaveLength(1);
      expect(agentMsg?.workflowOptions?.[0].workflowId).toBe("rollback-v1");
      expect(agentMsg?.workflowOptions?.[0].recommended).toBe(true);
    });

    it("UT-CONSOLE-CHAT-127-005: keeps cumulative token metrics pending until options arrive", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-127-005",
          status: {
            state: "input-required",
            message: {
              role: "agent",
              parts: [{ kind: "text", text: JSON.stringify({
                summary: "RCA complete; workflow discovery still pending.",
                rca: {
                  severity: "high",
                  confidence: 0.9,
                  target: "Deployment/worker",
                  causal_chain: ["Resource exhausted"],
                  tool_calls_count: 5,
                  llm_turns: 3,
                  prompt_tokens: 1200,
                  completion_tokens: 450,
                  total_tokens: 1650,
                },
              }) }],
            },
          },
          metadata: { type: "decision" },
          final: true,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("investigate"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.rca?.tokenMetricsAvailable).toBe(true);
      expect(agentMsg?.rca?.metricsPending).toBe(true);
      expect(agentMsg?.workflowOptions).toBeUndefined();
    });

    it("UT-CONSOLE-CHAT-127-003: does not invent omitted token values", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-127-003",
          status: {
            state: "input-required",
            message: {
              role: "agent",
              parts: [{ kind: "text", text: JSON.stringify({
                summary: "RCA complete.",
                rca: {
                  severity: "high",
                  confidence: 0.9,
                  target: "Deployment/worker",
                  causal_chain: ["Resource exhausted"],
                  tool_calls_count: 5,
                  llm_turns: 3,
                  total_tokens: 1650,
                },
                options: [],
              }) }],
            },
          },
          metadata: { type: "decision" },
          final: true,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("investigate"); });
      await waitFor(() => expect(result.current.isStreaming).toBe(false));

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.rca?.totalTokens).toBe(1650);
      expect(agentMsg?.rca?.tokenMetricsAvailable).toBe(false);
      expect(agentMsg?.rca?.metricsPending).toBe(false);
    });

    it("UT-CONSOLE-CHAT-023: falls back to text concatenation when no DataPart is present", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "a1",
            parts: [{ kind: "text", text: "Plain text response" }],
          },
          lastChunk: true,
          append: true,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("hello"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.text).toBe("Plain text response");
      expect(agentMsg?.rca).toBeUndefined();
    });

    it("UT-CONSOLE-CHAT-024: suppresses text when structured DataPart is present (no duplication)", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "investigation-001",
            parts: [
              {
                kind: "data",
                data: {
                  type: "investigation_summary",
                  schema_version: "1.0",
                  session_id: "s1",
                  rr_id: "rr-1",
                  summary: "",
                  rca: { severity: "low", confidence: 0.5, target: "pod/test" },
                },
                mediaType: "application/json",
                metadata: { schema: "investigation_summary" },
              },
              {
                kind: "text",
                text: "Fallback text for standard clients.",
              },
            ],
            metadata: { schema: "investigation_summary" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.text).toBe("");
      expect(agentMsg?.rca).toBeDefined();
    });

    it("UT-CONSOLE-CHAT-025: ignores DataPart with unknown schema type", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "a1",
            parts: [
              {
                kind: "data",
                data: { type: "unknown_schema", version: "1.0" },
                mediaType: "application/json",
              },
              {
                kind: "text",
                text: "Some text fallback",
              },
            ],
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.text).toBe("Some text fallback");
      expect(agentMsg?.rca).toBeUndefined();
    });
  });

  describe("Thinking suppression on structured artifact", () => {
    it("UT-CONSOLE-CHAT-027: preserves all thinking entries when artifact arrives (auto-collapse handles UX)", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "Checking for existing active remediation..." }] },
          },
          metadata: { type: "preflight" },
        });
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "kubectl_get Pod/web-frontend" }] },
          },
          metadata: { type: "tool_call" },
        });
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "The pod is in CrashLoopBackOff due to invalid config." }] },
          },
          metadata: { type: "reasoning" },
        });
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "Investigation in progress..." }] },
          },
          metadata: { type: "investigation" },
        });
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "a1",
            parts: [{
              kind: "data",
              data: {
                session_id: "s1",
                summary: "Root cause found",
                rca: { severity: "high", confidence: 0.9, target: "pod/test", causal_chain: ["a", "b"] },
                options: [{ workflow_id: "wf-1", name: "Fix", description: "Fix it", recommended: true }],
              },
              mediaType: "application/json",
            }],
            metadata: { schema: "investigation_summary" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.rca).toBeDefined();
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      expect(agentMsg.thinking).toBeDefined();
      expect(agentMsg.thinking!.length).toBe(4);
      expect(agentMsg.thinking!.some(e => e.type === "preflight")).toBe(true);
      expect(agentMsg.thinking!.some(e => e.type === "tool_call")).toBe(true);
      expect(agentMsg.thinking!.some(e => e.type === "reasoning")).toBe(true);
      expect(agentMsg.thinking!.some(e => e.type === "investigation")).toBe(true);
    });
  });

  // IR-4: Incident Handling — structured execution progress from artifact events
  describe("IR-4: execution_progress artifact handler", () => {
    it("UT-CONSOLE-CHAT-031: parses execution_progress artifact into phase and rrId", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "progress-001",
            parts: [
              {
                kind: "data",
                data: {
                  type: "execution_progress",
                  schema_version: "1.0",
                  rr_name: "rr-abc123",
                  current_phase: "Executing",
                  started_at: "2026-06-11T10:00:00Z",
                },
                mediaType: "application/json",
              },
              { kind: "text", text: "Phase 3/5: Executing workflow" },
            ],
            metadata: { type: "execution_progress" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.phase).toBe("remediation");
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      expect(agentMsg.phase).toBe("remediation");
      expect(agentMsg.rrId).toBe("rr-abc123");
    });

    it("UT-CONSOLE-CHAT-032: extracts stabilization_window from execution_progress artifact metadata", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "progress-002",
            parts: [{
              kind: "data",
              data: {
                type: "execution_progress",
                schema_version: "1.0",
                rr_name: "rr-abc123",
                current_phase: "Verifying",
                started_at: "2026-06-11T10:00:00Z",
              },
              mediaType: "application/json",
            }],
            metadata: { type: "execution_progress", stabilization_window: "60s" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.stabilizationWindow).toBe(60);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      expect(agentMsg.phase).toBe("verifying");
    });

    it.each([
      ["seconds", "45s", 45],
      ["minutes", "2m", 120],
      ["hours", "1h", 3600],
      ["a bare number", 90, 90],
      ["a unitless string", "30", 30],
    ])("UT-CONSOLE-CHAT-032a: parses stabilization_window given %s", async (_label, window, expected) => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      vi.mocked(streamFn).mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "progress-dur",
            parts: [{
              kind: "data",
              data: { type: "execution_progress", schema_version: "1.0", rr_name: "rr-dur", current_phase: "Verifying" },
              mediaType: "application/json",
            }],
            metadata: { type: "execution_progress", stabilization_window: window },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.stabilizationWindow).toBe(expected);
      });
    });

    it("UT-CONSOLE-CHAT-032b: an unparseable stabilization_window is ignored rather than zeroed in", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      vi.mocked(streamFn).mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "progress-bad",
            parts: [{
              kind: "data",
              data: { type: "execution_progress", schema_version: "1.0", rr_name: "rr-bad", current_phase: "Verifying" },
              mediaType: "application/json",
            }],
            metadata: { type: "execution_progress", stabilization_window: "not-a-duration" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.messages.some(m => m.role === "agent")).toBe(true);
      });
      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      expect(agentMsg.stabilizationWindow).toBeUndefined();
    });

    it("UT-CONSOLE-CHAT-033: marks terminal state and sets phase to complete on Completed", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "progress-003",
            parts: [{
              kind: "data",
              data: {
                type: "execution_progress",
                schema_version: "1.0",
                rr_name: "rr-abc123",
                current_phase: "Completed",
                started_at: "2026-06-11T10:00:00Z",
                completed_at: "2026-06-11T10:05:00Z",
              },
              mediaType: "application/json",
            }],
            metadata: { type: "execution_progress" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.phase).toBe("complete");
      });
    });
  });

  // AU-2: Audit Events — RR ID extraction for audit trail correlation
  describe("AU-2: rrId extraction from AF payloads", () => {
    it("UT-CONSOLE-CHAT-037: extracts rrId from investigation_summary artifact (rr_id field)", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "inv-summary-1",
            parts: [{
              kind: "data",
              data: {
                session_id: "sess-001",
                rr_id: "rr-9e1b7bf4140b-ed9f1796",
                summary: "ConfigMap contains invalid directive",
                rca: {
                  severity: "critical",
                  confidence: 0.95,
                  target: "ConfigMap/app-config",
                  causal_chain: ["Bad config"],
                  tool_calls_count: 5,
                  llm_turns: 3,
                },
                options: [],
              },
              mediaType: "application/json",
            }],
            metadata: { schema: "investigation_summary" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.rrId).toBe("rr-9e1b7bf4140b-ed9f1796");
        expect(agentMsg?.rca?.rrId).toBe("rr-9e1b7bf4140b-ed9f1796");
      });
    });

    it("UT-CONSOLE-CHAT-039 [SC-7]: derives namespace from explicit rca.namespace field, not from target string", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "inv-ns-parse",
            parts: [{
              kind: "data",
              data: {
                session_id: "sess-ns",
                rr_id: "rr-abc123",
                signal_name: "KubePodCrashLooping",
                namespace: "demo-webui",
                summary: "Pod crash",
                rca: {
                  severity: "critical",
                  confidence: 0.9,
                  target: "Deployment/web-frontend",
                  namespace: "demo-webui",
                  causal_chain: ["crash"],
                  tool_calls_count: 4,
                  llm_turns: 2,
                },
                options: [],
              },
              mediaType: "application/json",
            }],
            metadata: { schema: "investigation_summary" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.rca?.namespace).toBe("demo-webui");
        expect(agentMsg?.rca?.signalName).toBe("KubePodCrashLooping");
      });
    });

    it("UT-CONSOLE-CHAT-039b [SC-7]: Kind/Name target with no namespace yields undefined namespace (Kind is not namespace)", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "inv-no-ns",
            parts: [{
              kind: "data",
              data: {
                session_id: "sess-039b",
                rr_id: "rr-039b",
                summary: "OOM on frontend",
                rca: {
                  severity: "high",
                  confidence: 0.85,
                  target: "Deployment/web-frontend",
                  causal_chain: ["OOM"],
                  tool_calls_count: 3,
                  llm_turns: 2,
                },
                options: [],
              },
              mediaType: "application/json",
            }],
            metadata: { schema: "investigation_summary" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.rca).toBeDefined();
        expect(agentMsg?.rca?.target).toBe("Deployment/web-frontend");
        expect(agentMsg?.rca?.namespace).toBeUndefined();
      });
    });

    it("UT-CONSOLE-CHAT-039c [SC-7, AU-3]: explicit rca.namespace is trusted and propagated", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "inv-explicit-ns",
            parts: [{
              kind: "data",
              data: {
                session_id: "sess-039c",
                rr_id: "rr-039c",
                summary: "Crash in demo-webui",
                rca: {
                  severity: "critical",
                  confidence: 0.9,
                  target: "Deployment/web-frontend",
                  namespace: "demo-webui",
                  causal_chain: ["crash"],
                  tool_calls_count: 5,
                  llm_turns: 3,
                },
                options: [],
              },
              mediaType: "application/json",
            }],
            metadata: { schema: "investigation_summary" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.rca?.namespace).toBe("demo-webui");
      });
    });

    it("UT-CONSOLE-CHAT-039d [SC-7]: decision-type RCA with Kind/Name target and no namespace yields undefined namespace", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "input-required",
            message: {
              role: "agent",
              parts: [{
                kind: "text",
                text: JSON.stringify({
                  session_id: "sess-039d",
                  summary: "DB issue found",
                  rca: {
                    severity: "high",
                    confidence: 0.88,
                    causal_chain: ["connection pool exhaustion"],
                    target: "StatefulSet/db",
                    tool_calls_count: 6,
                    llm_turns: 4,
                  },
                  options: [{ workflow_id: "restart-v1", name: "Restart", description: "Restart pods", recommended: true }],
                }),
              }],
            },
          },
          metadata: { type: "decision" },
          final: true,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.rca).toBeDefined();
        expect(agentMsg?.rca?.target).toBe("StatefulSet/db");
        expect(agentMsg?.rca?.namespace).toBeUndefined();
      });
    });

    it("UT-CONSOLE-CHAT-039e [SC-7, AU-3]: decision-type RCA with explicit namespace is trusted", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "input-required",
            message: {
              role: "agent",
              parts: [{
                kind: "text",
                text: JSON.stringify({
                  session_id: "sess-039e",
                  namespace: "prod",
                  summary: "DB issue in prod",
                  rca: {
                    severity: "high",
                    confidence: 0.88,
                    causal_chain: ["connection pool exhaustion"],
                    target: "StatefulSet/db",
                    namespace: "prod",
                    tool_calls_count: 6,
                    llm_turns: 4,
                  },
                  options: [{ workflow_id: "restart-v1", name: "Restart", description: "Restart pods", recommended: true }],
                }),
              }],
            },
          },
          metadata: { type: "decision" },
          final: true,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.rca?.namespace).toBe("prod");
      });
    });

    it("UT-CONSOLE-CHAT-038: extracts rrId from execution_progress artifact (rr_name field)", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "progress-rrid",
            parts: [{
              kind: "data",
              data: {
                type: "execution_progress",
                schema_version: "1.0",
                rr_name: "rr-9e1b7bf4140b-ed9f1796",
                current_phase: "Executing",
                started_at: "2026-06-11T10:00:00Z",
              },
              mediaType: "application/json",
            }],
            metadata: { type: "execution_progress" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.rrId).toBe("rr-9e1b7bf4140b-ed9f1796");
      });
    });
  });

  // AC-6: Least Privilege / IR-4: Incident Handling — approval gate for remediation
  describe("AC-6/IR-4: approval_request event handling", () => {
    it("UT-CONSOLE-CHAT-034: approval_request status-update projects ONLY the durable reference marker (#406 — never the approval card)", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: {
              role: "agent",
              parts: [{
                kind: "text",
                text: JSON.stringify({
                  name: "rar-rr-gitops-drift-abc123",
                  namespace: "kubernaut-system",
                  remediationRequestName: "rr-gitops-drift-abc123",
                  confidence: 0.72,
                  confidenceLevel: "Medium",
                  reason: "Production namespace requires human approval",
                  whyApprovalRequired: "Rego policy matched",
                  investigationSummary: "ConfigMap modified outside GitOps",
                  evidenceCollected: ["ArgoCD out-of-sync", "ConfigMap differs from git"],
                  requiredBy: "2026-06-11T16:00:00Z",
                }),
              }],
            },
          },
          metadata: { type: "approval_request" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.approvalRef).toBeDefined();
      });

      // The transcript carries ONLY the candidate-key marker. The
      // full payload (confidence, evidence, review_token) is DISCARDED —
      // card content comes solely from the authoritative approvals read.
      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      expect(agentMsg.approvalRef!.ref).toBe("rar-rr-gitops-drift-abc123");
      expect(agentMsg.approvalRef!.source).toBe("live-rar");
    });

    it("UT-CONSOLE-CHAT-035: parses approval_request_resolved and sets approvalResolution", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: {
              role: "agent",
              parts: [{
                kind: "text",
                text: JSON.stringify({
                  name: "rar-rr-gitops-drift-abc123",
                  confidence: 0.72,
                  confidenceLevel: "Medium",
                  reason: "Test",
                  requiredBy: "2026-06-11T16:00:00Z",
                }),
              }],
            },
          },
          metadata: { type: "approval_request" },
        });
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: {
              role: "agent",
              parts: [{
                kind: "text",
                text: JSON.stringify({
                  name: "rar-rr-gitops-drift-abc123",
                  decision: "Approved",
                  decidedBy: "jane.doe@acme.com",
                  decidedAt: "2026-06-11T15:50:00Z",
                  decisionMessage: "Reviewed evidence, proceeding",
                }),
              }],
            },
          },
          metadata: { type: "approval_request_resolved" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.approvalResolution).toBeDefined();
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent")!;
      expect(agentMsg.approvalResolution!.decision).toBe("Approved");
      expect(agentMsg.approvalResolution!.decidedBy).toBe("jane.doe@acme.com");
    });

    it("UT-CONSOLE-406-040: a repeated approval_request for the SAME RAR converges — exactly one marker (review finding 2, console#115 either-order race)", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      const artifact = () => ({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: {
          state: "working",
          message: { role: "agent" as const, parts: [{ kind: "text" as const, text: JSON.stringify({
            name: "rar-dup",
            confidence: 0.9,
            confidenceLevel: "High",
            reason: "Same RAR delivered twice",
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
          }) }] },
        },
        metadata: { type: "approval_request" },
      });

      mockedStream.mockImplementation(async (_req, opts: {
        onEvent?: (event: unknown) => void;
        onComplete?: () => void;
      }) => {
        opts.onEvent?.(artifact());
        opts.onEvent?.(artifact());
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.messages.filter(m => m.approvalRef?.ref === "rar-dup")).toHaveLength(1);
      });
    });

    it("UT-CONSOLE-406-041: approval_request_resolved converges onto the MARKER message, not the active turn (review finding 3 — the fetch-appended marker corner)", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);
      let sendCount = 0;

      mockedStream.mockImplementation(async (_req, opts: {
        onEvent?: (event: unknown) => void;
        onComplete?: () => void;
      }) => {
        sendCount += 1;
        if (sendCount === 1) {
          // Turn 1: the approval marker lands on turn 1's agent message.
          opts.onEvent?.({
            kind: "status-update",
            taskId: "t1",
            contextId: "ctx-1",
            status: {
              state: "working",
              message: { role: "agent" as const, parts: [{ kind: "text" as const, text: JSON.stringify({
                name: "rar-converge",
                confidence: 0.9,
                confidenceLevel: "High",
                reason: "Marker on turn 1",
                requiredBy: new Date(Date.now() + 300_000).toISOString(),
              }) }] },
            },
            metadata: { type: "approval_request" },
          });
          opts.onComplete?.();
          return;
        }
        // Turn 2: the resolution arrives while turn 2 is the active agent
        // message — it must land on TURN 1's marker message, so the
        // transcript marker and the side card both show it.
        opts.onEvent?.({
          kind: "status-update",
          taskId: "t2",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent" as const, parts: [{ kind: "text" as const, text: JSON.stringify({
              name: "rar-converge",
              decision: "Rejected",
              decidedBy: "reviewer@acme.com",
            }) }] },
          },
          metadata: { type: "approval_request_resolved" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("first"); });
      await waitFor(() => {
        expect(result.current.messages.some(m => m.approvalRef?.ref === "rar-converge")).toBe(true);
      });
      // The send-lock settle window (same as UT-CONSOLE-CHAT-047's
      // follow-up-turn pattern).
      await new Promise((r) => setTimeout(r, 600));
      await act(async () => { await result.current.sendMessage("second"); });
      await waitFor(() => {
        const markerMsg = result.current.messages.find(m => m.approvalRef?.ref === "rar-converge")!;
        expect(markerMsg.approvalResolution?.decision).toBe("Rejected");
      });
      // The active turn-2 agent message stays resolution-free (the marker
      // message owns the resolution).
      const lastAgent = result.current.messages.filter(m => m.role === "agent").at(-1)!;
      expect(lastAgent.approvalRef).toBeUndefined();
      expect(lastAgent.approvalResolution).toBeUndefined();
    });

    it("UT-CONSOLE-406-042: resolution arriving BEFORE any marker (console#115 either-order race) stamps the marker together with it — the resolution is never orphaned", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts: {
        onEvent?: (event: unknown) => void;
        onComplete?: () => void;
      }) => {
        opts.onEvent?.({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent" as const, parts: [{ kind: "text" as const, text: JSON.stringify({
              name: "rar-early",
              decision: "Approved",
              decidedBy: "jane.doe@acme.com",
            }) }] },
          },
          metadata: { type: "approval_request_resolved" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const markerMsg = result.current.messages.find(m => m.approvalRef?.ref === "rar-early")!;
        expect(markerMsg.approvalResolution?.decision).toBe("Approved");
      });
    });

    it("UT-CONSOLE-406-043: a re-armed same-name RAR gets a FRESH marker on the current turn — the earlier turn's marker never suppresses it (#406 re-armed RAR)", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);
      let sendCount = 0;

      const approvalArtifact = () => ({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-1",
        status: {
          state: "working",
          message: { role: "agent" as const, parts: [{ kind: "text" as const, text: JSON.stringify({
            name: "rar-rearm",
            confidence: 0.9,
            confidenceLevel: "High",
            reason: "Re-armed same-name RAR",
            requiredBy: new Date(Date.now() + 300_000).toISOString(),
          }) }] },
        },
        metadata: { type: "approval_request" },
      });

      mockedStream.mockImplementation(async (_req, opts: {
        onEvent?: (event: unknown) => void;
        onComplete?: () => void;
      }) => {
        sendCount += 1;
        if (sendCount === 1) {
          // Turn 1: the RAR is requested and DECIDED on this turn.
          opts.onEvent?.(approvalArtifact());
          opts.onEvent?.({
            kind: "status-update",
            taskId: "t1",
            contextId: "ctx-1",
            status: {
              state: "working",
              message: { role: "agent" as const, parts: [{ kind: "text" as const, text: JSON.stringify({
                name: "rar-rearm",
                decision: "Approved",
                decidedBy: "reviewer@acme.com",
              }) }] },
            },
            metadata: { type: "approval_request_resolved" },
          });
          opts.onComplete?.();
          return;
        }
        // Turn 2: the SAME RAR re-arms — a fresh approval_request on a new turn.
        opts.onEvent?.(approvalArtifact());
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("first"); });
      await waitFor(() => {
        expect(result.current.messages.some(m => m.approvalRef?.ref === "rar-rearm" && m.approvalResolution?.decision === "Approved")).toBe(true);
      });
      // The send-lock settle window (same as UT-CONSOLE-406-041's pattern).
      await new Promise((r) => setTimeout(r, 600));
      await act(async () => { await result.current.sendMessage("second"); });

      const lastAgent = result.current.messages.filter(m => m.role === "agent").at(-1)!;
      // The current turn's agent message carries a FRESH pending marker for
      // the re-armed RAR (the earlier turn's marker must not suppress it).
      expect(lastAgent.approvalRef?.ref).toBe("rar-rearm");
      // Turn 1's decision never crosses the re-arm: the fresh marker is PENDING.
      expect(lastAgent.approvalResolution).toBeUndefined();
    });

    // Wire-identity approval rounds. Control objectives: AC-12
    // (the approval journey stays completable — a stale round never
    // resolves the fresh round's surface), SOC2 CC6.1 (decision-surface
    // integrity — the stamped decision belongs to the armed round).
    //
    // Captured-emitter harness: the discriminating state sits BETWEEN SSE
    // events (a marker must be observed unstamped before the next event
    // lands), so the mock hands the emitter to the test body instead of
    // delivering everything up front.
    async function wireCapturedApprovalStream(name: string) {
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      let emit: ((event: unknown) => void) | undefined;
      vi.mocked(streamFn).mockImplementation(async (_req, opts: {
        onEvent?: (event: unknown) => void;
        onComplete?: () => void;
      }) => {
        emit = opts.onEvent;
      });
      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });
      expect(emit).toBeDefined();
      return {
        emit: emit!,
        marker: () => result.current.messages.find((m) => m.approvalRef?.ref === name)!,
        markers: () => result.current.messages.filter((m) => m.approvalRef?.ref === name),
        setMessages: result.current.setMessages,
      };
    }

    const approvalTextEvent = (type: string, payload: Record<string, unknown>) => ({
      kind: "status-update",
      taskId: "t1",
      contextId: "ctx-1",
      status: { state: "working", message: { role: "agent" as const, parts: [{ kind: "text" as const, text: JSON.stringify(payload) }] } },
      metadata: { type },
    });

    const requestPayload = (name: string, rarUid?: string) => ({
      name, ...(rarUid ? { rarUid } : {}), confidence: 0.9, confidenceLevel: "High",
      reason: "Wire-identity approval round", requiredBy: new Date(Date.now() + 300_000).toISOString(),
    });

    const resolutionPayload = (name: string, rarUid: string | undefined, decision: string) => ({
      name, ...(rarUid ? { rarUid } : {}), decision, decidedBy: "reviewer@acme.com",
    });

    it("UT-CONSOLE-CHAT-065: a stale prior-round approval_request_resolved never stamps the fresh round's marker — rarUid keys the round", async () => {
      vi.useRealTimers();
      const { emit, marker } = await wireCapturedApprovalStream("rar-round");

      // The first arming lands, then a same-name re-arm in the same turn
      // (a delete/recreate: new rarUid) — the current-turn marker carries
      // the re-armed round's identity (the uid-aware dedup overwrites it).
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-round", "uid-1"))); });
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-round", "uid-2"))); });
      // Discriminating wait: the marker must carry the RE-ARMED round's uid —
      // a name-only dedup never applies the overwrite and leaves uid-1.
      await waitFor(() => {
        expect(marker()).toBeDefined();
        expect(marker().rarUid).toBe("uid-2");
      });

      // A late prior-arming resolution (the dispatch-latency window, now
      // wire-discriminated) must never stamp the re-armed marker.
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", resolutionPayload("rar-round", "uid-1", "Rejected"))); });
      expect(marker().approvalResolution).toBeUndefined();

      // The re-armed round's own resolution converges onto the same marker.
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", resolutionPayload("rar-round", "uid-2", "Approved"))); });
      expect(marker().approvalResolution?.decision).toBe("Approved");
      expect(marker().rarUid).toBe("uid-2");
    });

    // uid-match control — the abstention guard is not over-broad.
    // Control objectives: AC-12, SOC2 CC6.1.
    it("UT-CONSOLE-CHAT-066: a resolution whose rarUid MATCHES the marker's stamps — the round-unchanged path", async () => {
      vi.useRealTimers();
      const { emit, marker } = await wireCapturedApprovalStream("rar-match");

      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-match", "uid-1"))); });
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", resolutionPayload("rar-match", "uid-1", "Approved"))); });

      expect(marker().approvalResolution?.decision).toBe("Approved");
      expect(marker().rarUid).toBe("uid-1");
    });

    // The name-only fallback — a uid-carrying resolution stamps
    // an uid-LESS marker (status-minted/restored class). Control objectives:
    // AC-12, SOC2 CC6.1.
    it("UT-CONSOLE-CHAT-067: a uid-carrying resolution stamps a marker minted without a rarUid (pre-identity surface)", async () => {
      vi.useRealTimers();
      const { emit, marker } = await wireCapturedApprovalStream("rar-legacy");

      // The request artifact predates the wire identity: no rarUid fields.
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-legacy"))); });
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", resolutionPayload("rar-legacy", "uid-9", "Approved"))); });

      expect(marker().approvalResolution?.decision).toBe("Approved");
      // The stamp never back-fills the marker's uid: the uid-less marker's
      // identity stays unknown (a fabricated uid would make the NEXT
      // round's own resolution abstain against it).
      expect(marker().rarUid).toBeUndefined();
    });

    // uid-aware turn-scoped dedup — same name + same uid is
    // idempotent; same name + different uid is a fresh round (overwrite,
    // resolution cleared). Control objectives: AC-12, SOC2 CC6.1.
    it("UT-CONSOLE-CHAT-068: a same-uid repeated request is idempotent; a different-uid request re-stamps the marker and clears the resolution", async () => {
      vi.useRealTimers();
      const { emit, marker, markers } = await wireCapturedApprovalStream("rar-dedup");

      // The first arming arms and resolves.
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-dedup", "uid-1"))); });
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", resolutionPayload("rar-dedup", "uid-1", "Approved"))); });
      // A same-uid re-delivery of the request is idempotent: the marker
      // keeps its resolution (no clear, no second marker).
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-dedup", "uid-1"))); });
      expect(markers()).toHaveLength(1);
      expect(marker().approvalResolution?.decision).toBe("Approved");

      // A different-uid request (re-arm) re-stamps: fresh uid, PENDING.
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-dedup", "uid-2"))); });
      expect(marker().rarUid).toBe("uid-2");
      expect(marker().approvalResolution).toBeUndefined();
    });

    // resolution-before-marker with uid — the fallback stamp
    // carries the identity; a later same-uid request skips (idempotent), a
    // different-uid request overwrites. Control objectives: AC-12, CC6.1.
    it("UT-CONSOLE-CHAT-069: a uid-carrying resolution with no marker stamps marker+resolution+uid onto the turn message", async () => {
      vi.useRealTimers();
      const { emit, marker, markers } = await wireCapturedApprovalStream("rar-early-uid");

      // The resolution arrives before any request artifact — the fallback
      // stamp mints the marker WITH the identity.
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", resolutionPayload("rar-early-uid", "uid-1", "Approved"))); });
      expect(marker().approvalResolution?.decision).toBe("Approved");
      expect(marker().rarUid).toBe("uid-1");

      // A later same-uid request is suppressed by the uid-aware dedup —
      // the stamped resolution survives.
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-early-uid", "uid-1"))); });
      expect(markers()).toHaveLength(1);
      expect(marker().approvalResolution?.decision).toBe("Approved");

      // A different-uid request is a fresh round: re-stamp, PENDING.
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-early-uid", "uid-2"))); });
      expect(marker().rarUid).toBe("uid-2");
      expect(marker().approvalResolution).toBeUndefined();
    });

    // The fourth combination of the round-identity matrix: the marker
    // carries a uid, the resolution does not (a pre-identity resolution
    // shape) — the name-only path stamps byte-identically to the
    // pre-wire-identity behavior. Control objectives: AC-12, SOC2 CC6.1.
    it("UT-CONSOLE-CHAT-070: a uid-less resolution stamps a uid-carrying marker — the legacy resolution shape keeps the name-only path", async () => {
      vi.useRealTimers();
      const { emit, marker } = await wireCapturedApprovalStream("rar-legacy-res");

      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-legacy-res", "uid-1"))); });
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", resolutionPayload("rar-legacy-res", undefined, "Approved"))); });

      expect(marker().approvalResolution?.decision).toBe("Approved");

      // Present-but-EMPTY rarUid (a malformed/partial wire event) is falsy —
      // the name-only fallback applies, never abstention.
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-legacy-res", "uid-2"))); });
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", { name: "rar-legacy-res", rarUid: "", decision: "Rejected", decidedBy: "reviewer@acme.com" })); });
      expect(marker().approvalResolution?.decision).toBe("Rejected");

      // The SYMMETRIC boundary on the REQUEST side: an empty-string
      // rarUid normalizes away — the name-only dedup suppresses the
      // re-delivery, keeping the marker's uid and stamped resolution.
      await act(async () => { emit(approvalTextEvent("approval_request", { name: "rar-legacy-res", rarUid: "", confidence: 0.9, confidenceLevel: "High", reason: "Empty-uid re-delivery", requiredBy: new Date(Date.now() + 300_000).toISOString() })); });
      expect(marker().rarUid).toBe("uid-2");
      expect(marker().approvalResolution?.decision).toBe("Rejected");
    });

    // A TRUTHY NON-STRING rarUid (malformed wire shape) is normalized away
    // at both handlers (the wire-string convention) — it never reaches the
    // marker, so the fresh round's own uid-carrying resolution stamps via
    // the name-only fallback instead of abstaining against a garbage uid
    // forever. Control objectives: AC-12, SOC2 CC6.1.
    it("UT-CONSOLE-CHAT-071: a non-string rarUid is normalized away — the marker never carries a garbage uid", async () => {
      vi.useRealTimers();
      const { emit, marker } = await wireCapturedApprovalStream("rar-nonstring");

      // The request event's rarUid is a number: normalized to undefined at
      // the marker write — the declared string type holds at runtime.
      await act(async () => { emit(approvalTextEvent("approval_request", { name: "rar-nonstring", rarUid: 123, confidence: 0.9, confidenceLevel: "High", reason: "Malformed uid", requiredBy: new Date(Date.now() + 300_000).toISOString() })); });
      await waitFor(() => { expect(marker()).toBeDefined(); });
      expect(marker().rarUid).toBeUndefined();

      // The fresh round's own resolution then stamps via the name-only
      // fallback — a garbage uid never wedges the marker PENDING forever.
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", { name: "rar-nonstring", rarUid: "uid-3", decision: "Approved", decidedBy: "reviewer@acme.com" })); });
      expect(marker().approvalResolution?.decision).toBe("Approved");
      expect(marker().rarUid).toBeUndefined();

      // The SYMMETRIC boundary: a non-string rarUid on the RESOLUTION side
      // normalizes away too — the name-only fallback stamps.
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", { name: "rar-nonstring", rarUid: 456, decision: "Rejected", decidedBy: "reviewer@acme.com" })); });
      expect(marker().approvalResolution?.decision).toBe("Rejected");
    });

    // An uid-LESS marker ADOPTS a uid-carrying request's identity: a stale
    // prior-round resolution is cleared at the adoption, a same-round
    // resolution (its own rarUid matching) survives, and later stale
    // resolutions abstain against the adopted identity.
    // Control objectives: AC-12, SOC2 CC6.1.
    it("UT-CONSOLE-CHAT-073: a uid-less marker adopts the request's uid — the stale resolution dies, the same-round resolution survives", async () => {
      vi.useRealTimers();
      const { emit, marker } = await wireCapturedApprovalStream("rar-adopt");

      // A uid-less request mints the uid-less marker (the legacy shape).
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-adopt"))); });
      await waitFor(() => { expect(marker()).toBeDefined(); });
      expect(marker().rarUid).toBeUndefined();

      // A uid-carrying resolution stamps the uid-less marker via the
      // name-only fallback — marker stays uid-less, the resolution
      // records its own round (uid-c).
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", { name: "rar-adopt", rarUid: "uid-c", decision: "Approved", decidedBy: "reviewer@acme.com" })); });
      expect(marker().approvalResolution?.decision).toBe("Approved");
      expect(marker().rarUid).toBeUndefined();

      // A uid-c request for the round the RESOLUTION already records
      // ADOPTS the uid while KEEPING the same-round resolution (the
      // resolution's own rarUid proves the round).
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-adopt", "uid-c"))); });
      expect(marker().rarUid).toBe("uid-c");
      expect(marker().approvalResolution?.decision).toBe("Approved");

      // A DIFFERENT round's request clears the pair and adopts its uid.
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-adopt", "uid-2"))); });
      expect(marker().rarUid).toBe("uid-2");
      expect(marker().approvalResolution).toBeUndefined();

      // A stale prior-round resolution abstains against the adopted uid.
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", { name: "rar-adopt", rarUid: "uid-1", decision: "Rejected", decidedBy: "reviewer@acme.com" })); });
      expect(marker().approvalResolution).toBeUndefined();

      // The current round's resolution stamps.
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", { name: "rar-adopt", rarUid: "uid-2", decision: "Approved", decidedBy: "reviewer@acme.com" })); });
      expect(marker().approvalResolution?.decision).toBe("Approved");

      // The dedup arm: a re-delivered same-uid request onto a marker now
      // carrying that uid is suppressed (markerUid defined + match) — the
      // resolution and identity are unchanged.
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-adopt", "uid-2"))); });
      expect(marker().approvalResolution?.decision).toBe("Approved");
      expect(marker().rarUid).toBe("uid-2");

      // The adopted identity protects later rounds: a stale resolution
      // abstains against it.
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", { name: "rar-adopt", rarUid: "uid-1", decision: "Rejected", decidedBy: "reviewer@acme.com" })); });
      expect(marker().approvalResolution?.decision).toBe("Approved");
    });

    // Adoption onto a STILL-UID-LESS marker holding a DIFFERENT round's
    // resolution: the request's uid is adopted and the stale pair dies at
    // the adoption — the fresh round is PENDING. Control objectives:
    // AC-12, SOC2 CC6.1.
    it("UT-CONSOLE-CHAT-074: a uid-carrying request onto a uid-less marker with a different-uid resolution adopts and clears the stale pair", async () => {
      vi.useRealTimers();
      const { emit, marker } = await wireCapturedApprovalStream("rar-adopt-clear");

      // A uid-less request mints the uid-less marker (the legacy shape).
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-adopt-clear"))); });
      await waitFor(() => { expect(marker()).toBeDefined(); });
      expect(marker().rarUid).toBeUndefined();

      // A PRIOR round's resolution stamps via the name-only fallback — the
      // marker stays uid-less, the resolution records its own round.
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", { name: "rar-adopt-clear", rarUid: "uid-c", decision: "Approved", decidedBy: "reviewer@acme.com" })); });
      expect(marker().approvalResolution?.decision).toBe("Approved");
      expect(marker().rarUid).toBeUndefined();

      // The fresh round's request adopts its uid onto the uid-less marker
      // and CLEARS the different-round resolution.
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-adopt-clear", "uid-2"))); });
      expect(marker().rarUid).toBe("uid-2");
      expect(marker().approvalResolution).toBeUndefined();

      // The prior round's resolution abstains against the adopted identity;
      // the fresh round's own resolution stamps.
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", { name: "rar-adopt-clear", rarUid: "uid-c", decision: "Rejected", decidedBy: "reviewer@acme.com" })); });
      expect(marker().approvalResolution).toBeUndefined();
      await act(async () => { emit(approvalTextEvent("approval_request_resolved", { name: "rar-adopt-clear", rarUid: "uid-2", decision: "Approved", decidedBy: "reviewer@acme.com" })); });
      expect(marker().approvalResolution?.decision).toBe("Approved");
    });

    // A re-armed same-name artifact CONVERGES onto the in-turn marker's
    // own message — a turn never holds two markers for one RAR (the
    // in-turn marker may be the status path's appended message, not the
    // turn message). Control objectives: AC-12, SOC2 CC6.1.
    it("UT-CONSOLE-CHAT-072: a different-uid request converges onto the in-turn marker's message — never a second marker", async () => {
      vi.useRealTimers();
      const { emit, markers, setMessages } = await wireCapturedApprovalStream("rar-h");
      // The status path's appended marker message lands inside the turn,
      // carrying a PRIOR round's wire identity AND its resolution — the
      // convergence write clears both (the fresh round is PENDING).
      await act(async () => {
        setMessages((prev: Awaited<ReturnType<typeof useTestChat>>["messages"]) => [...prev, {
          id: "approval-rar-h", role: "agent" as const, text: "", timestamp: Date.now(),
          rrId: "rr-9", approvalRef: { ref: "rar-h", source: "live-rar" }, rarUid: "uid-1",
          approvalResolution: { name: "rar-h", decision: "Approved", decidedBy: "reviewer@acme.com" },
        }]);
      });

      // The re-armed round's artifact carries a new uid: it converges onto
      // the appended message — one marker, carrying the fresh identity.
      await act(async () => { emit(approvalTextEvent("approval_request", requestPayload("rar-h", "uid-2"))); });
      const inTurn = markers();
      expect(inTurn).toHaveLength(1);
      expect(inTurn[0].id).toBe("approval-rar-h");
      expect(inTurn[0].rarUid).toBe("uid-2");
      expect(inTurn[0].approvalResolution).toBeUndefined();
    });
  });

  // kubernaut-console#90 (F-12): shape-validation guards for
  // operator-decision-critical payloads that previously relied on a bare
  // type assertion after JSON.parse (JSON-syntax valid does not imply
  // shape-valid).
  describe("SI-10: isApprovalRequest/isApprovalResolution/isAlignmentVerdict guards", () => {
    it("UT-CONSOLE-CHAT-055: isApprovalRequest returns true for a valid ApprovalRequest shape", async () => {
      const { isApprovalRequest } = await import("./useChat");
      expect(isApprovalRequest({
        name: "rar-1",
        confidence: 0.8,
        confidenceLevel: "High",
        reason: "test",
        requiredBy: "2026-01-01T00:00:00Z",
      })).toBe(true);
    });

    it("UT-CONSOLE-CHAT-056: isApprovalRequest returns false when requiredBy/confidence are missing", async () => {
      const { isApprovalRequest } = await import("./useChat");
      expect(isApprovalRequest({ name: "rar-1", reason: "test" })).toBe(false);
      expect(isApprovalRequest(null)).toBe(false);
      expect(isApprovalRequest("not an object")).toBe(false);
    });

    it("UT-CONSOLE-CHAT-057: isApprovalResolution returns true for a valid ApprovalResolution shape", async () => {
      const { isApprovalResolution } = await import("./useChat");
      expect(isApprovalResolution({ name: "rar-1", decision: "Approved" })).toBe(true);
    });

    it("UT-CONSOLE-CHAT-058: isApprovalResolution returns false for an invalid decision enum value", async () => {
      const { isApprovalResolution } = await import("./useChat");
      expect(isApprovalResolution({ name: "rar-1", decision: "MaybeLater" })).toBe(false);
      expect(isApprovalResolution({ decision: "Approved" })).toBe(false);
    });

    it("UT-CONSOLE-CHAT-059: isAlignmentVerdict returns true for a valid AlignmentVerdict shape", async () => {
      const { isAlignmentVerdict } = await import("./useChat");
      expect(isAlignmentVerdict({
        result: "flagged",
        circuit_breaker_activated: false,
        summary: "test",
        flagged: 1,
        total: 3,
        findings: [],
      })).toBe(true);
    });

    it("UT-CONSOLE-CHAT-060: isAlignmentVerdict returns false when findings/result are missing", async () => {
      const { isAlignmentVerdict } = await import("./useChat");
      expect(isAlignmentVerdict({ summary: "test" })).toBe(false);
      expect(isAlignmentVerdict(null)).toBe(false);
    });
  });

  describe("SI-10, AU-3: malformed-but-JSON-valid payloads surface visibly, not silently", () => {
    it("UT-CONSOLE-CHAT-061: investigation_summary DataPart with wrong shape sets error and keeps text fallback", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "bad-summary",
            parts: [
              { kind: "data", data: { unexpected: "shape", no_session_id: true }, mediaType: "application/json" },
              { kind: "text", text: "Investigation complete (fallback text)." },
            ],
            metadata: { type: "investigation_summary" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.error).toBeTruthy();
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.rca).toBeUndefined();
      expect(agentMsg?.text).toBe("Investigation complete (fallback text).");
      expect(agentMsg?.phase).toBe("decision");
    });

    it("UT-CONSOLE-CHAT-062: approval_request with wrong shape (JSON-valid) sets error, not a marker", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: JSON.stringify({ notAnApprovalRequest: true }) }] },
          },
          metadata: { type: "approval_request" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.error).toBeTruthy();
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.approvalRef).toBeUndefined();
    });

    it("UT-CONSOLE-CHAT-063: approval_request_resolved with invalid decision value sets error, not approvalResolution", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: JSON.stringify({ name: "rar-1", decision: "MaybeLater" }) }] },
          },
          metadata: { type: "approval_request_resolved" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.error).toBeTruthy();
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.approvalResolution).toBeUndefined();
    });

    it("UT-CONSOLE-CHAT-064: alignment_check_failed with wrong shape degrades like a JSON-syntax error (no verdict, recoverySignal still set)", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: JSON.stringify({ unexpected: "shape" }) }] },
          },
          metadata: { type: "alignment_check_failed" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.recoverySignal).toBe("alignment_check_failed");
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.alignmentVerdict).toBeUndefined();
    });
  });

  describe("PhaseIndicator lifecycle phases", () => {
    it("UT-CONSOLE-CHAT-028: sets phase to 'verifying' when Verifying phase is detected", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "Remediation phase: Verifying" }] },
          },
          metadata: { type: "status" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.phase).toBe("verifying");
      });
    });

    it("UT-CONSOLE-CHAT-029: sets phase to 'failed' when Failed phase is detected", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "Remediation phase: Failed" }] },
          },
          metadata: { type: "status" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.phase).toBe("failed");
      });
    });

    it("UT-CONSOLE-CHAT-030: sets thinkingLabel to 'Discovering workflows' when discovery text detected", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "Discovering available workflows for this alert..." }] },
          },
          metadata: { type: "reasoning" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.thinkingLabel).toBe("Discovering workflows");
      });
    });
  });

  describe("Thinking entry merge separators", () => {
    it("UT-CONSOLE-CHAT-036: inserts paragraph break between consecutive same-type events", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "Container failing due to invalid config." }] },
          },
          metadata: { type: "reasoning" },
        });
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "**Summary:** The root cause is clear." }] },
          },
          metadata: { type: "reasoning" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.thinking).toHaveLength(1);
      });

      const merged = result.current.messages.find(m => m.role === "agent")!.thinking![0];
      expect(merged.text).toBe("Container failing due to invalid config.\n\n**Summary:** The root cause is clear.");
    });

    it("UT-CONSOLE-CHAT-040: concatenates mid-word tokens without inserting spaces", async () => {
      vi.useRealTimers();
      const { streamA2A: streamFn } = await import("../lib/a2a-client");
      const mockedStream = vi.mocked(streamFn);

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "I'll investigate the K" }] },
          },
          metadata: { type: "reasoning" },
        });
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "ubePodCrashLo" }] },
          },
          metadata: { type: "reasoning" },
        });
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { role: "agent", parts: [{ kind: "text", text: "oping incident." }] },
          },
          metadata: { type: "reasoning" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.thinking).toHaveLength(1);
      });

      const merged = result.current.messages.find(m => m.role === "agent")!.thinking![0];
      expect(merged.text).toBe("I'll investigate the KubePodCrashLooping incident.");
    });
  });

  describe("P0: Null guard for payload.rca in investigation_summary", () => {
    it("UT-CONSOLE-CHAT-041: gracefully handles investigation_summary without rca field", async () => {
      vi.useRealTimers();
      const { streamA2A } = await import("../lib/a2a-client");
      vi.mocked(streamA2A).mockImplementation(async (_req: unknown, opts: {
        onEvent?: (evt: unknown) => void;
        onComplete?: () => void;
      }) => {
        opts.onEvent?.({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx-1",
          artifact: {
            artifactId: "inv-summary-no-rca",
            parts: [{
              kind: "data",
              data: {
                session_id: "sess-1",
                rr_id: "rr-test-001",
                signal_name: "TestAlert",
                summary: "No RCA available yet",
              },
              mediaType: "application/json",
            }],
            metadata: { schema: "investigation_summary" },
          },
          lastChunk: true,
          append: false,
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("investigate"); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.rca).toBeUndefined();
        expect(agentMsg?.rrId).toBe("rr-test-001");
      });
    });
  });

  describe("P0: cancelStream clears active agent bubble isStreaming", () => {
    it("UT-CONSOLE-CHAT-042: cancelStream sets isStreaming=false on the active agent message", async () => {
      vi.useRealTimers();
      const { streamA2A } = await import("../lib/a2a-client");
      vi.mocked(streamA2A).mockImplementation(async (_req: unknown, opts: {
        onEvent?: (evt: unknown) => void;
        signal?: AbortSignal;
      }) => {
        opts.onEvent?.({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Working..." }] } },
          metadata: { type: "reasoning" },
        });
        await new Promise<void>((resolve) => {
          opts.signal?.addEventListener("abort", () => resolve());
        });
      });

      const { result } = renderHook(() => useTestChat());
      act(() => { result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.messages.find(m => m.role === "agent")).toBeDefined();
      });

      act(() => { result.current.cancelStream(); });

      await waitFor(() => {
        const agentMsg = result.current.messages.find(m => m.role === "agent");
        expect(agentMsg?.isStreaming).toBe(false);
      });
    });
  });

  describe("P0: Concurrent stream guard", () => {
    it("UT-CONSOLE-CHAT-043: second sendMessage aborts prior stream controller", async () => {
      vi.useRealTimers();
      const { streamA2A } = await import("../lib/a2a-client");
      const abortSignals: AbortSignal[] = [];

      vi.mocked(streamA2A).mockImplementation(async (_req: unknown, opts: {
        onComplete?: () => void;
        signal?: AbortSignal;
      }) => {
        if (opts.signal) abortSignals.push(opts.signal);
        await new Promise<void>((resolve) => {
          opts.signal?.addEventListener("abort", () => resolve());
          setTimeout(() => { opts.onComplete?.(); resolve(); }, 5000);
        });
      });

      const { result } = renderHook(() => useTestChat());
      act(() => { result.current.sendMessage("first"); });

      await new Promise(r => setTimeout(r, 600));

      act(() => { result.current.sendMessage("second"); });

      await waitFor(() => {
        expect(abortSignals[0]?.aborted).toBe(true);
      });
    });
  });

  describe("P2: Friendly error messages", () => {
    it("UT-CONSOLE-CHAT-044: maps network error to user-friendly message", async () => {
      vi.useRealTimers();
      const { streamA2A } = await import("../lib/a2a-client");
      vi.mocked(streamA2A).mockImplementation(async (_req: unknown, opts: {
        onError?: (err: Error) => void;
      }) => {
        opts.onError?.(new Error("Failed to fetch"));
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.error).toBe("Unable to reach the server. Check your connection and try again.");
      });
    });

    it("UT-CONSOLE-CHAT-045: maps HTTP 500 to user-friendly message", async () => {
      vi.useRealTimers();
      const { streamA2A } = await import("../lib/a2a-client");
      vi.mocked(streamA2A).mockImplementation(async (_req: unknown, opts: {
        onError?: (err: Error) => void;
      }) => {
        opts.onError?.(new Error("HTTP 502: Bad Gateway"));
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.error).toBe("The server encountered an error. Please try again in a moment.");
      });
    });
  });

  // IR-5: Recovery signal parsing
  describe("recovery signal (problem_resolved / alignment_check_failed)", () => {
    it("UT-CONSOLE-SIGNAL-001: sets recoverySignal on message when problem_resolved event arrives", async () => {
      const { streamA2A } = await import("../lib/a2a-client");
      vi.mocked(streamA2A).mockImplementation(async (_req: unknown, opts: {
        onEvent?: (event: unknown) => void;
        onComplete?: () => void;
      }) => {
        opts.onEvent?.({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { parts: [{ kind: "text", text: "" }] },
          },
          metadata: { type: "problem_resolved" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { result.current.sendMessage("test"); });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg).toBeDefined();
      expect(agentMsg!.recoverySignal).toBe("problem_resolved");
    });

    it("UT-CONSOLE-SIGNAL-002: sets recoverySignal on message when alignment_check_failed event arrives", async () => {
      const { streamA2A } = await import("../lib/a2a-client");
      vi.mocked(streamA2A).mockImplementation(async (_req: unknown, opts: {
        onEvent?: (event: unknown) => void;
        onComplete?: () => void;
      }) => {
        opts.onEvent?.({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { parts: [{ kind: "text", text: "" }] },
          },
          metadata: { type: "alignment_check_failed" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { result.current.sendMessage("test"); });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg).toBeDefined();
      expect(agentMsg!.recoverySignal).toBe("alignment_check_failed");
    });

    it("UT-CONSOLE-SIGNAL-003: parses alignmentVerdict from alignment_check_failed JSON payload", async () => {
      const { streamA2A } = await import("../lib/a2a-client");
      vi.mocked(streamA2A).mockImplementation(async (_req: unknown, opts: {
        onEvent?: (event: unknown) => void;
        onComplete?: () => void;
      }) => {
        opts.onEvent?.({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: {
              parts: [{
                kind: "text",
                text: JSON.stringify({
                  result: "suspicious",
                  circuit_breaker_activated: true,
                  summary: "Prompt injection detected in tool output",
                  flagged: 1,
                  total: 12,
                  findings: [{
                    step_index: 7,
                    step_kind: "tool_result",
                    tool: "kubectl_get",
                    explanation: "ConfigMap contains encoded shell commands disguised as configuration values",
                  }],
                }),
              }],
            },
          },
          metadata: { type: "alignment_check_failed" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { result.current.sendMessage("test"); });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg).toBeDefined();
      expect(agentMsg!.recoverySignal).toBe("alignment_check_failed");
      expect(agentMsg!.alignmentVerdict).toBeDefined();
      expect(agentMsg!.alignmentVerdict!.result).toBe("suspicious");
      expect(agentMsg!.alignmentVerdict!.circuit_breaker_activated).toBe(true);
      expect(agentMsg!.alignmentVerdict!.summary).toBe("Prompt injection detected in tool output");
      expect(agentMsg!.alignmentVerdict!.flagged).toBe(1);
      expect(agentMsg!.alignmentVerdict!.total).toBe(12);
      expect(agentMsg!.alignmentVerdict!.findings).toHaveLength(1);
      expect(agentMsg!.alignmentVerdict!.findings[0].tool).toBe("kubectl_get");
    });

    it("UT-CONSOLE-SIGNAL-004: falls back to bare recoverySignal when alignment_check_failed has invalid JSON", async () => {
      const { streamA2A } = await import("../lib/a2a-client");
      vi.mocked(streamA2A).mockImplementation(async (_req: unknown, opts: {
        onEvent?: (event: unknown) => void;
        onComplete?: () => void;
      }) => {
        opts.onEvent?.({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { parts: [{ kind: "text", text: "not valid json {{{" }] },
          },
          metadata: { type: "alignment_check_failed" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { result.current.sendMessage("test"); });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg).toBeDefined();
      expect(agentMsg!.recoverySignal).toBe("alignment_check_failed");
      expect(agentMsg!.alignmentVerdict).toBeUndefined();
    });

    it("UT-CONSOLE-SIGNAL-005: falls back to bare recoverySignal when alignment_check_failed has empty message", async () => {
      const { streamA2A } = await import("../lib/a2a-client");
      vi.mocked(streamA2A).mockImplementation(async (_req: unknown, opts: {
        onEvent?: (event: unknown) => void;
        onComplete?: () => void;
      }) => {
        opts.onEvent?.({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: { parts: [{ kind: "text", text: "" }] },
          },
          metadata: { type: "alignment_check_failed" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { result.current.sendMessage("test"); });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg).toBeDefined();
      expect(agentMsg!.recoverySignal).toBe("alignment_check_failed");
      expect(agentMsg!.alignmentVerdict).toBeUndefined();
    });

    it("UT-CONSOLE-SIGNAL-006: alignmentVerdict is preserved on the message and never serialized to the retired tab-global keys", async () => {
      vi.useRealTimers();
      const { streamA2A } = await import("../lib/a2a-client");
      vi.mocked(streamA2A).mockImplementation(async (_req: unknown, opts: {
        onEvent?: (event: unknown) => void;
        onComplete?: () => void;
      }) => {
        opts.onEvent?.({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-1",
          status: {
            state: "working",
            message: {
              parts: [{
                kind: "text",
                text: JSON.stringify({
                  result: "suspicious",
                  circuit_breaker_activated: true,
                  summary: "Injection detected",
                  flagged: 1,
                  total: 5,
                  findings: [{ step_index: 3, step_kind: "tool_result", tool: "kubectl_get", explanation: "suspicious" }],
                }),
              }],
            },
          },
          metadata: { type: "alignment_check_failed" },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });

      const stored = sessionStorage.getItem("kubernaut-console-messages");
      // #294 (ADR-011): the retired key has no writer; the verdict lives on
      // the in-owner message only.
      expect(stored).toBeNull();
      const agentMsg = result.current.messages.find((m) => m.role === "agent");
      expect(agentMsg!.alignmentVerdict).toBeDefined();
      expect(agentMsg!.alignmentVerdict!.result).toBe("suspicious");
      expect(agentMsg!.alignmentVerdict!.findings).toHaveLength(1);
    });
  });
  // single-source dispatch-failure surfacing. The hook owns its
  // stream-failure errors; a stream rejection can never overwrite a more
  // specific error its own callbacks already surfaced (the container's
  // generic dispatch fallback stays last-resort only).
  // Control objective: SOC2 CC6.1 — the failure path logs before surfacing
  // (diagnosability), and the surfaced message is the specific one.
  describe("#418: single-source dispatch-failure surfacing", () => {
    it("UT-CONSOLE-418-001: a stream rejection AFTER onError keeps the specific error — never the generic overwrite — and settles streaming", async () => {
      vi.useRealTimers();
      vi.mocked(streamA2A).mockImplementationOnce(async (_request: unknown, options: {
        onError?: (err: Error) => void;
      }) => {
        // The stream surfaces its own specific transport error (an
        // un-mapped message friendlyError passes through VERBATIM, so the
        // pin is the specific text, not a shared 5xx mapping), then the
        // call rejects anyway (the onError-then-throw class).
        options.onError?.(new Error("kubernaut backend exploded mid-stream"));
        throw new Error("boom after onError");
      });
      const { result } = renderHook(() => useTestChat());
      // Pre-fix (RED): the rejection escapes sendMessage; the container's
      // catch would overwrite the honest message with the generic one.
      let dispatched: boolean | undefined;
      await act(async () => { dispatched = await result.current.sendMessage("investigate"); });
      expect(dispatched).toBe(true);
      // The SPECIFIC error stands verbatim (ensemble run1 assertion-strength:
      // an un-mapped message, never friendlyError's generic 5xx text), and
      // the generic fallback never appears.
      expect(result.current.error).toBe("kubernaut backend exploded mid-stream");
      expect(result.current.error).not.toBe(A2A_DISPATCH_FAILED_MESSAGE);
      expect(result.current.isStreaming).toBe(false);
    });

    it("UT-CONSOLE-418-002: a stream rejection with NOTHING surfaced surfaces the friendly error in the hook — and never restores a draft over the published bubble", async () => {
      vi.useRealTimers();
      vi.mocked(streamA2A).mockImplementationOnce(async () => {
        throw new Error("HTTP 500: kaboom");
      });
      const { result } = renderHook(() => useTestChat());
      let dispatched: boolean | undefined;
      await act(async () => { dispatched = await result.current.sendMessage("investigate"); });
      expect(dispatched).toBe(true);
      expect(result.current.error).toBe("The server encountered an error. Please try again in a moment.");
      expect(result.current.isStreaming).toBe(false);
      // The user bubble IS the record of a dispatched send — the question is
      // published exactly once.
      expect(result.current.messages.filter((m) => m.role === "user" && m.text === "investigate")).toHaveLength(1);
      // The placeholder settles — never left as a stuck streaming bubble
      // (a contentless placeholder
      // carries the honest not-delivered note).
      const agent = result.current.messages.find((m) => m.role === "agent");
      expect(agent?.isStreaming).toBe(false);
      expect(agent?.text).toBe("The message was not delivered.");
    });

    it("UT-CONSOLE-418-006: a degraded connection indication survives the unexpected-rejection settle (A1.4)", async () => {
      vi.useRealTimers();
      vi.mocked(streamA2A).mockImplementationOnce(async (_request: unknown, options: {
        onConnectionLost?: () => void;
        onError?: (err: Error) => void;
      }) => {
        // The stream reports a degraded status, then surfaces its own
        // specific error (onError's settle must respect the degraded flag —
        // ensemble-8 MED 2/4), then rejects with the flag set.
        options.onConnectionLost?.();
        options.onError?.(new Error("kubernaut backend exploded mid-stream"));
        throw new Error("boom after lost");
      });
      const { result } = renderHook(() => useTestChat());
      let dispatched: boolean | undefined;
      await act(async () => { dispatched = await result.current.sendMessage("investigate"); });
      expect(dispatched).toBe(true);
      // The SPECIFIC error stands.
      expect(result.current.error).toBe("kubernaut backend exploded mid-stream");
      expect(result.current.isStreaming).toBe(false);
      // The "lost" indication the stream surfaced SURVIVES both the onError
      // settle and the catch's settle — never reset to "idle" (A1.4).
      expect(result.current.connectionStatus).toBe("lost");
    });

    it("UT-CONSOLE-418-007: an interrupted stream's rejection never writes the not-delivered note — the banner is that state's single surface", async () => {
      vi.useRealTimers();
      vi.mocked(streamA2A).mockImplementationOnce(async (_request: unknown, options: {
        onStreamInterrupted?: () => void;
      }) => {
        options.onStreamInterrupted?.();
        throw new Error("boom after interrupted");
      });
      const { result } = renderHook(() => useTestChat());
      let dispatched: boolean | undefined;
      await act(async () => { dispatched = await result.current.sendMessage("investigate"); });
      expect(dispatched).toBe(true);
      // The interrupted banner stands (never the generic overwrite).
      expect(result.current.error).toContain("Connection to the investigation was lost");
      expect(result.current.isStreaming).toBe(false);
      expect(result.current.connectionStatus).toBe("interrupted");
      // The placeholder settles CONTENTLESS — the not-delivered note is for
      // definite failures only; it would contradict the banner.
      const agent = result.current.messages.find((m) => m.role === "agent");
      expect(agent?.isStreaming).toBe(false);
      expect(agent?.text ?? "").toBe("");
    });

    it("UT-CONSOLE-418-008: a live-observed rr_update is delivered — a later stream failure never claims non-delivery (CodeRabbit PR #477 review comment)", async () => {
      vi.useRealTimers();
      vi.mocked(streamA2A).mockImplementationOnce(async (_request: unknown, options: {
        onEvent?: (event: unknown) => void;
        onError?: (err: Error) => void;
      }) => {
        // A valid rr_update ACCEPTS the request (rrId/phase set, no text)...
        options.onEvent?.({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx",
          status: { state: "working", message: { role: "agent", parts: [] } },
          metadata: { type: "rr_update", rr_id: "rr-test-001", phase: "Investigating", alert_name: "KubePodCrashLooping" },
        });
        // ...then the stream fails (malformed-envelope class).
        options.onError?.(new Error("kubernaut backend exploded mid-stream"));
      });
      const { result } = renderHook(() => useTestChat());
      let dispatched: boolean | undefined;
      await act(async () => { dispatched = await result.current.sendMessage("investigate"); });
      expect(dispatched).toBe(true);
      // The failure IS reported (specific error, settled streaming)...
      expect(result.current.error).toBe("kubernaut backend exploded mid-stream");
      expect(result.current.isStreaming).toBe(false);
      // ...but the DELIVERED request keeps its rrId/phase — the empty text
      // field is never read as non-delivery.
      const agent = result.current.messages.find((m) => m.role === "agent");
      expect(agent?.rrId).toBe("rr-test-001");
      expect(agent?.text ?? "").toBe("");
    });

    it("UT-CONSOLE-418-009: a delivered event WITHOUT rr_id also suppresses the note (the divergent pin — an rrId gate or a surfaced-flag gate would still write it)", async () => {
      vi.useRealTimers();
      vi.mocked(streamA2A).mockImplementationOnce(async (_request: unknown, options: {
        onEvent?: (event: unknown) => void;
      }) => {
        // A reasoning event carries no rr_id and writes no text — but it
        // PROVES the stream is delivering...
        options.onEvent?.({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx",
          status: { state: "working", message: { role: "agent", parts: [] } },
          metadata: { type: "reasoning" },
        });
        // ...then the stream rejects with nothing else surfaced.
        throw new Error("kubernaut backend exploded mid-stream");
      });
      const { result } = renderHook(() => useTestChat());
      let dispatched: boolean | undefined;
      await act(async () => { dispatched = await result.current.sendMessage("investigate"); });
      expect(dispatched).toBe(true);
      // The failure IS reported (the thrown message, verbatim)...
      expect(result.current.error).toBe("kubernaut backend exploded mid-stream");
      expect(result.current.isStreaming).toBe(false);
      // ...but the DELIVERED request is never labeled not-delivered: the
      // placeholder stays contentless (this fails under an !m.rrId gate and
      // under an !streamErrorSurfaced gate — only delivery evidence passes).
      const agent = result.current.messages.find((m) => m.role === "agent");
      expect(agent?.text ?? "").toBe("");
    });

    it("UT-CONSOLE-418-005 (OCR round-1 HIGH 2f834618290448e0): a malformed-payload error followed by a stream rejection settles streaming — never a stuck streaming bubble", async () => {
      vi.useRealTimers();
      vi.mocked(streamA2A).mockImplementationOnce(async (_request: unknown, options: {
        onEvent?: (event: unknown) => void;
      }) => {
        // A malformed approval_request surfaces its specific error mid-stream
        // (sets the surfaced flag WITHOUT settling streaming)...
        options.onEvent?.({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx",
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "{\"bogus\":1}" }] } },
          metadata: { type: "approval_request", rr_id: "rr-test-001" },
        });
        // ...then the stream rejects.
        throw new Error("boom after malformed");
      });
      const { result } = renderHook(() => useTestChat());
      let dispatched: boolean | undefined;
      await act(async () => { dispatched = await result.current.sendMessage("investigate"); });
      expect(dispatched).toBe(true);
      // The SPECIFIC malformed-approval error stands — no generic overwrite.
      expect(result.current.error).toBe("Received a malformed approval request from the server. Please check the RemediationRequest directly before approving.");
      // The settle: streaming state can never be left latched by the
      // surfaced-flag early return.
      expect(result.current.isStreaming).toBe(false);
      const agent = result.current.messages.find((m) => m.role === "agent");
      expect(agent?.isStreaming).toBe(false);
    });
  });

  // Dispatch-failure settle residuals. Control objectives: AC-12
  // (session-termination honesty — a retired send settles, never strands),
  // SOC2 CC6.1 (log-then-surface; the retirement settle logs before settling).
  describe("#478: dispatch-failure settle residuals", () => {
    /** The retirement harness: a lifecycle that retires mid-flight. */
    const renderRetirableChat = () => {
      let current = true;
      const lifecycle: AuthLifecycle = { generation: 1, isCurrent: () => current, invalidate: () => { current = false; return true; } };
      const provider: KubernautAuthProvider = {
        getToken: async () => "tok-123",
        getUser: async () => ({ name: "op", email: "op@example", initials: "OP", principalKey: "op" }),
      };
      const wrapper = ({ children }: { children: ReactNode }) => createElement(
        AuthContext.Provider,
        { value: { provider, user: null, isLoading: false, error: null, lifecycle } },
        createElement(ConfigContext.Provider, { value: { backendUrl: "https://backend.example" } }, children),
      );
      const rendered = renderHook(() => useTestChat(), { wrapper });
      return { ...rendered, retire: () => { current = false; } };
    };

    /** Shared held-stream harness: retire mid-flight, then reject/resolve. */
    const holdStream = (events?: (opts: { onEvent?: (e: unknown) => void; onStreamInterrupted?: () => void }) => void) => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      let rejectOrResolve!: (err?: Error) => void;
      const held = new Promise<void>((resolve, reject) => {
        rejectOrResolve = (err?: Error) => { if (err) reject(err); else resolve(); };
      });
      vi.mocked(streamA2A).mockImplementationOnce(async (_request: unknown, options: {
        onEvent?: (event: unknown) => void;
        onStreamInterrupted?: () => void;
      }) => {
        events?.(options);
        return held;
      });
      const rendered = renderRetirableChat();
      let dispatched!: Promise<boolean>;
      act(() => { dispatched = rendered.result.current.sendMessage("investigate"); });
      return { ...rendered, dispatched, settleStream: rejectOrResolve, consoleErrorSpy };
    };

    it("UT-CONSOLE-478-002: a lifecycle-retired send's stream rejection settles the placeholder and hook flags — never strands", async () => {
      vi.useRealTimers();
      const { result, retire, dispatched, settleStream, consoleErrorSpy } = holdStream();
      await act(async () => { await Promise.resolve(); });
      retire();
      await act(async () => {
        settleStream(new Error("kubernaut backend exploded mid-flight"));
        await dispatched;
      });
      // The settle: streaming never strands (RED pre-fix: isStreaming stays
      // true), and the placeholder settles with the not-delivered note
      // (nothing proved delivery — no events were processed).
      expect(result.current.isStreaming).toBe(false);
      const agent = result.current.messages.find((m) => m.role === "agent");
      expect(agent).toBeDefined();
      expect(agent!.isStreaming).toBe(false);
      expect(agent!.text).toBe("The message was not delivered.");
      // No banner on the retirement settle — the note + console.error carry
      // the failure (log-then-surface; the banner would imply a live
      // composer error in a fenced UI).
      expect(result.current.error).toBeNull();
      // CC6.1 pin: the settle LOGS before it surfaces — a mutant dropping
      // the catch's console.error fails this (the exact label + payload).
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "a2a stream dispatch failed",
        expect.objectContaining({ message: "kubernaut backend exploded mid-flight" }),
      );
    });

    it("UT-CONSOLE-478-005: the PRODUCTION retirement shape — the stream RESOLVES (never rejects) after retirement and the settle still runs", async () => {
      vi.useRealTimers();
      const { result, retire, dispatched, settleStream } = holdStream();
      await act(async () => { await Promise.resolve(); });
      // The production client resolves retired sends without throwing (all
      // wire errors are swallowed; isCurrent checkpoints return early) — the
      // resolve path is where the strand lived.
      retire();
      await act(async () => {
        settleStream();
        await dispatched;
      });
      expect(await dispatched).toBe(true);
      expect(result.current.isStreaming).toBe(false);
      const agent = result.current.messages.find((m) => m.role === "agent");
      // Non-vacuous: the placeholder EXISTS, then its observable state.
      expect(agent).toBeDefined();
      expect(agent!.isStreaming).toBe(false);
      // NO note on the resolve path — a normally-resolved stream failed at
      // nothing; the not-delivered claim would be false (AC-12: the session
      // fence's untouched-placeholder contract). The strand that dies here
      // is the streaming FLAG and the stuck status, nothing else.
      expect(agent?.text ?? "").toBe("");
      expect(result.current.connectionStatus).toBe("idle");
      expect(result.current.error).toBeNull();
    });

    it("UT-CONSOLE-478-006: delivered TEXT stands — retirement never overwrites a written answer with the note", async () => {
      vi.useRealTimers();
      const { result, retire, dispatched, settleStream } = holdStream((opts) => {
        // Delivery WITH text: a streamed artifact part lands in the bubble...
        opts.onEvent?.({
          kind: "artifact-update",
          taskId: "t1",
          contextId: "ctx",
          artifact: {
            artifactId: "partial",
            parts: [{ kind: "text", text: "Partial answer before the cutoff" }],
            append: false,
          },
          lastChunk: false,
        });
      });
      await act(async () => { await Promise.resolve(); });
      retire();
      await act(async () => {
        settleStream(new Error("kubernaut backend exploded mid-flight"));
        await dispatched;
      });
      expect(result.current.isStreaming).toBe(false);
      const agent = result.current.messages.find((m) => m.role === "agent");
      expect(agent?.isStreaming).toBe(false);
      // The written text STANDS — the note never lands on delivered content.
      // (The discriminating leg here is !streamDelivered: the artifact event
      // proves delivery and suppresses the note; !m.text is defense-in-depth
      // implied by the same flag — text only arrives via handleEvent.)
      expect(agent?.text).toBe("Partial answer before the cutoff");
    });

    it("UT-CONSOLE-478-003: retire AFTER delivery evidence — the note never lands on a delivered request", async () => {
      vi.useRealTimers();
      const { result, retire, dispatched, settleStream } = holdStream((opts) => {
        // Delivery evidence first (a reasoning event, no text, no rr_id)...
        opts.onEvent?.({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx",
          status: { state: "working", message: { role: "agent", parts: [] } },
          metadata: { type: "reasoning" },
        });
      });
      await act(async () => { await Promise.resolve(); });
      retire();
      await act(async () => {
        settleStream(new Error("kubernaut backend exploded mid-flight"));
        await dispatched;
      });
      expect(result.current.isStreaming).toBe(false);
      const agent = result.current.messages.find((m) => m.role === "agent");
      expect(agent?.isStreaming).toBe(false);
      // Delivered: the placeholder settles CONTENTLESS — never the note.
      expect(agent?.text ?? "").toBe("");
    });

    it("UT-CONSOLE-478-004: retire AFTER interruption — the interrupted banner stays that state's single surface", async () => {
      vi.useRealTimers();
      const { result, retire, dispatched, settleStream } = holdStream((opts) => {
        opts.onStreamInterrupted?.();
      });
      await act(async () => { await Promise.resolve(); });
      retire();
      await act(async () => {
        settleStream(new Error("kubernaut backend exploded mid-flight"));
        await dispatched;
      });
      expect(result.current.isStreaming).toBe(false);
      // The interrupted status SURVIVES the retirement settle (degraded
      // guard) — its banner stays the single surface, no note on the bubble.
      expect(result.current.connectionStatus).toBe("interrupted");
      expect(result.current.error).toContain("Connection to the investigation was lost");
      const agent = result.current.messages.find((m) => m.role === "agent");
      // Non-vacuous: the placeholder EXISTS, then its observable state.
      expect(agent).toBeDefined();
      expect(agent!.isStreaming).toBe(false);
      expect(agent!.text ?? "").toBe("");
    });
  });

});

describe("useChat #402 keyed merge (D4)", () => {
  beforeEach(() => {
    sessionStorage.clear();
    // Belt-and-braces real timers: vi's timer mode is file-global state, so
    // an explicit reset keeps this block self-contained against
    // execution-order changes (OCR round, #447 review: the earlier prose
    // claimed the sibling `useChat` describe runs under fake timers — it
    // does not; every timer call in this file is useRealTimers, so this
    // reset is file-global hygiene, not protection from a leaked regime).
    vi.useRealTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // UT-CONSOLE-402-008 was removed with the mergeServerKeyedMessage helper:
  // production only ever appends UNKNOWN keys (the resync commit filters
  // known keys; the stream-side replacement lives in updateAgent's
  // adoption), so the helper's replace branch was dead code and the append
  // inlined. The keyed-semantics pins live in UT-402-009/010 (stream stamp
  // + adoption) and IT-402-012 (known-key skip) / IT-013 (zero-delta
  // idempotency).

  it("UT-CONSOLE-402-026: a valid stamp AFTER rejected shapes still lands (the sequence robustness pin — the REJECTION discrimination lives in 027/030, gate round: 026's own assertions cannot fail on a broken guard since the valid stamp overwrites whatever the rejected shapes stamped)", async () => {
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:00Z" },
        // Wrong-typed: never stamps (027 proves the nothing).
        metadata: { type: "status", message_id: 42 },
      });
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:01Z" },
        // Empty: never stamps (027 proves the nothing).
        metadata: { type: "status", message_id: "" },
      });
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:02Z" },
        // A valid stamp AFTER the rejected shapes: the ONLY one applied.
        metadata: { type: "status", message_id: "mid-valid" },
      });
      options.onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("hello"); });
    const agent = result.current.messages.at(-1)!;
    expect(agent.serverMessageId).toBe("mid-valid");
    expect(agent.serverTime).toBe("2026-12-21T10:00:02Z");
  });

  it("UT-CONSOLE-402-027: a turn carrying ONLY rejected shapes stamps NOTHING (the discriminating twin of 026 — gate round: negative assertions after a toBe pin were tautological)", async () => {
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:03Z" },
        // Wrong-typed: never stamps.
        metadata: { type: "status", message_id: 42 },
      });
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:04Z" },
        // Empty: never stamps.
        metadata: { type: "status", message_id: "" },
      });
      options.onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("hello"); });
    const agent = result.current.messages.at(-1)!;
    // No rejected shape stamped: the entry carries NO bridge identity —
    // 026's positive pin plus this negative twin closes the guard's both
    // halves (a rejected shape can neither stamp itself nor displace a
    // valid one).
    expect(agent.serverMessageId).toBeUndefined();
    expect(agent.serverTime).toBeUndefined();
  });

  it("UT-CONSOLE-402-030: the stamp gate's near-miss shapes — a whitespace-only id never stamps; a non-RFC3339 serverTime stamps the id but NOT the time (gate round: the new gates had no probes)", async () => {
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      // (1) Whitespace-only id: rejected by the trim gate — nothing stamps.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:00Z" },
        metadata: { type: "status", message_id: "   " },
      });
      options.onComplete();
    });
    const first = renderHook(() => useTestChat());
    await act(async () => { await first.result.current.sendMessage("hello"); });
    const firstAgent = first.result.current.messages.at(-1)!;
    expect(firstAgent.serverMessageId).toBeUndefined();
    expect(firstAgent.serverTime).toBeUndefined();
    first.unmount();

    // (2) A VALID id with a NON-shape timestamp: the id stamps (it routes
    // the keyed merge), the serverTime does NOT (a half-pair the save-side
    // all-or-nothing predicate drops anyway — better never stamped).
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "not-a-timestamp" },
        metadata: { type: "status", message_id: "mid-shape" },
      });
      options.onComplete();
    });
    const second = renderHook(() => useTestChat());
    await act(async () => { await second.result.current.sendMessage("hello"); });
    const secondAgent = second.result.current.messages.at(-1)!;
    expect(secondAgent.serverMessageId).toBe("mid-shape");
    expect(secondAgent.serverTime).toBeUndefined();
    second.unmount();

    // (3) The COMBINED-rejection probe (OCR round: the earlier "isolating
    // the parse half" framing retired — the calendar check now rejects
    // Feb-30 structurally too, so no single value isolates one layer; a
    // shape-valid value with VALID calendar fields always parses in V8).
    // This value fails BOTH remaining layers (the overflowing clock fields
    // fail the parse; the Feb-30 date fails the calendar): the id still
    // stamps, the time does not.
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-02-30T25:61:61Z" },
        metadata: { type: "status", message_id: "mid-parse" },
      });
      options.onComplete();
    });
    const third = renderHook(() => useTestChat());
    await act(async () => { await third.result.current.sendMessage("hello"); });
    const thirdAgent = third.result.current.messages.at(-1)!;
    expect(thirdAgent.serverMessageId).toBe("mid-parse");
    expect(thirdAgent.serverTime).toBeUndefined();
    third.unmount();
  });

  it("UT-CONSOLE-402-009: stream metadata carrying message_id stamps the active agent message (serverMessageId + serverTime from the event timestamp)", async () => {
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:00Z" },
        metadata: { type: "status", message_id: "mid-live-1" },
      });
      options.onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("hello"); });
    const agent = result.current.messages.at(-1)!;
    expect(agent.serverMessageId).toBe("mid-live-1");
    expect(agent.serverTime).toBe("2026-12-21T10:00:00Z");
  });

  it("UT-CONSOLE-402-010: the adoption — a stream re-delivery of an already-merged key ADOPTS the keyed entry as the active message; unkeyed updates keep flowing and no orphan remains (lifecycle-review findings 1/2)", async () => {
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:01:00Z" },
        metadata: { type: "output", message_id: "mid-tail-1" },
      });
      // The artifact-text path carries NO key — it must still reach the
      // adopted message (the orphaned-placeholder defect this pins).
      options.onEvent({
        kind: "artifact-update", taskId: "t1", contextId: "ctx",
        artifact: { artifactId: "a1", parts: [{ kind: "text", text: " live artifact text" }], metadata: {} },
        lastChunk: true,
        append: true,
      });
      options.onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    // Seed the resync-merged tail event BEFORE the stream re-delivers it,
    // with stored text the stream's live text must supersede.
    act(() => result.current.setMessages([
      { id: "tail-msg", role: "agent", text: "recorded tail copy", timestamp: 1, serverMessageId: "mid-tail-1", serverTime: "2026-12-21T10:00:00Z" },
    ]));
    await act(async () => { await result.current.sendMessage("hello"); });
    const keyed = result.current.messages.filter((m) => m.serverMessageId === "mid-tail-1");
    // One entry per key; the adopted entry carries the live artifact text
    // (stream copy wins) — the stored copy is REPLACED, not duplicated: the
    // stored text is gone and the live text is present (both halves of the
    // precedence pinned — gate finding: `toContain` alone cannot tell
    // replacement from concatenation).
    expect(keyed).toHaveLength(1);
    expect(keyed[0]!.text).toContain("live artifact text");
    expect(keyed[0]!.text).not.toContain("recorded tail copy");
    expect(result.current.messages.filter((m) => m.text === "").length).toBe(0);
  });

  it("UT-CONSOLE-402-028: multi-key adoption within one turn — each NEW distinct key RE-MATERIALIZES the active's previous key (gate HIGH: restamping silently deleted it; gate round: the three-key sequence)", async () => {
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      // (1) Re-delivery of the restored key: the entry is ADOPTED as the
      // active message.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:00Z" },
        metadata: { type: "status", message_id: "mid-adopted" },
      });
      // (2) A NEW distinct key with no matching entry: the active takes it —
      // the adopted key must NOT vanish.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:01Z" },
        metadata: { type: "status", message_id: "mid-newkey" },
      });
      // (3) A THIRD distinct key (gate round: the second-key edge was
      // probed, the chain was not): the second key's content must
      // re-materialize exactly as the first's did — the adoption marker
      // (the adopted timestamp) persists through every restamp, so NO key
      // is ever the sole carrier on the active when a new key arrives.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:02Z" },
        metadata: { type: "status", message_id: "mid-thirdkey" },
      });
      options.onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    act(() => result.current.setMessages([
      { id: "restored-msg", role: "agent", text: "adopted recorded copy", timestamp: 1, serverMessageId: "mid-adopted", serverTime: "2026-12-21T09:59:00Z" },
    ]));
    await act(async () => { await result.current.sendMessage("hello"); });
    // Every key survives as its own entry; the active carries the LATEST
    // key (last-key-wins floor identity) — nothing silently deleted.
    const agents = result.current.messages.filter((m) => m.role === "agent");
    expect(agents).toHaveLength(3);
    const byKey = new Map(agents.map((m) => [m.serverMessageId, m]));
    expect(byKey.get("mid-adopted")!.text).toBe("adopted recorded copy");
    expect(byKey.get("mid-newkey")).toBeDefined();
    expect(byKey.get("mid-thirdkey")).toBeDefined();
    // The active (the LAST-restamped entry) carries the third key — pinned
    // WITHOUT a tautological key-lookup (gate round): the id-distinctness
    // pins below plus the marker pin identify it structurally.
    const active = agents.find((m) => m.serverMessageId === "mid-thirdkey")!;
    expect(active.id).not.toBe(byKey.get("mid-adopted")!.id);
    expect(active.id).not.toBe(byKey.get("mid-newkey")!.id);
    expect(active.serverTime).toBe("2026-12-21T10:00:02Z");
    // Distinct ids everywhere — no aliasing between active and copies.
    expect(new Set(agents.map((m) => m.id)).size).toBe(3);
    // The marker pinned DIRECTLY (gate round): the active's timestamp is
    // the RESTORED entry's timestamp — the adoption marker the fall-through
    // and the adoption branch both branch on — never the placeholder's.
    expect(active.timestamp).toBe(1);
  });

  it("UT-CONSOLE-402-032: restampActive's cross-contamination strip — a DIFFERENT key without its own serverTime drops the previous key's stamp (OCR round: the guard had no probe)", async () => {
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      // (1) Key A with a valid time: the active carries A's full pair.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:00Z" },
        metadata: { type: "status", message_id: "mid-a" },
      });
      // (2) Key B with a NON-shape time: the stamp gate stamps the id only
      // — restampActive must STRIP A's serverTime (a cross-contaminated
      // pair the save-side predicate would reject half of).
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "not-a-timestamp" },
        metadata: { type: "status", message_id: "mid-b" },
      });
      options.onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("hello"); });
    const active = result.current.messages.at(-1)!;
    expect(active.serverMessageId).toBe("mid-b");
    // A's time did NOT ride along on B's key.
    expect(active.serverTime).toBeUndefined();
  });

  it("UT-CONSOLE-402-029: adoption crossing a sole-carrier active — adopting key B while the active carries adopted key A re-materializes A too (gate HIGH: the adoption branch's own deletion hole)", async () => {
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      // (1) Re-delivery of restored key A: adopted into the active.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:00Z" },
        metadata: { type: "status", message_id: "mid-a" },
      });
      // (2) Re-delivery of restored key B: the ADOPTION branch consumes the
      // placeholder — A's sole-carrier content must re-materialize first.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:01Z" },
        metadata: { type: "status", message_id: "mid-b" },
      });
      options.onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    act(() => result.current.setMessages([
      { id: "restored-a", role: "agent", text: "recorded copy A", timestamp: 1, serverMessageId: "mid-a", serverTime: "2026-12-21T09:59:00Z" },
      { id: "restored-b", role: "agent", text: "recorded copy B", timestamp: 2, serverMessageId: "mid-b", serverTime: "2026-12-21T09:59:01Z" },
    ]));
    await act(async () => { await result.current.sendMessage("hello"); });
    // All three: A re-materialized, the active adopted onto B, and no
    // deletion of either recorded copy.
    const agents = result.current.messages.filter((m) => m.role === "agent");
    expect(agents).toHaveLength(2);
    const aEntries = agents.filter((m) => m.serverMessageId === "mid-a");
    const bEntries = agents.filter((m) => m.serverMessageId === "mid-b");
    expect(aEntries).toHaveLength(1);
    expect(bEntries).toHaveLength(1);
    expect(aEntries[0]!.text).toBe("recorded copy A");
    // The corruption pin (gate HIGH): B's entry must carry B's OWN recorded
    // copy — the placeholder's inherited text (A's content) must not spread
    // over it when the adoption consumes the placeholder.
    expect(bEntries[0]!.text).toBe("recorded copy B");
    // The B entry is the ACTIVE (adopted): it carries B's stream copy.
    expect(bEntries[0]!.serverTime).toBe("2026-12-21T10:00:01Z");
    expect(aEntries[0]!.id).not.toBe(bEntries[0]!.id);
    expect(new Set(agents.map((m) => m.id)).size).toBe(2);
  });

  it("UT-CONSOLE-402-025: the keyed-routing boundary branches — a NEW distinct key falls through to the active-message update; a keyed USER entry is never adopted (role guard)", async () => {
    // (1) A second, distinct key with no matching entry: the active
    // placeholder is updated in place (no adoption, no second entry).
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:00Z" },
        metadata: { type: "status", message_id: "mid-fresh-1" },
      });
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:01Z" },
        metadata: { type: "status", message_id: "mid-fresh-2" },
      });
      // (2) THE ROLE GUARD, actually exercised: the stream re-delivers the
      // KEYED USER entry's key — the guard must refuse the adoption (an
      // agent stream message never merges into a user bubble) and fall
      // through to the active-message update instead.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:02Z" },
        metadata: { type: "status", message_id: "mid-user-key" },
      });
      options.onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    act(() => result.current.setMessages([
      { id: "u1", role: "user", text: "a user message", timestamp: 1, serverMessageId: "mid-user-key", serverTime: "2026-12-21T09:00:00Z" },
    ]));
    await act(async () => { await result.current.sendMessage("hello"); });
    // One agent entry. The guard REFUSED the adoption (the user bubble is
    // untouched below); the fallback then updated the ACTIVE message in
    // place — the last keyed update stamps it with the user entry's key.
    // The pathological duplicate-key state is the honest consequence of a
    // pathological input (the upstream never re-delivers a user key on the
    // agent stream); the guard's contract — agent content never merges
    // INTO the user bubble — is what this cell pins.
    const agents = result.current.messages.filter((m) => m.role === "agent");
    expect(agents).toHaveLength(1);
    expect(agents[0]!.serverMessageId).toBe("mid-user-key");
    // The user entry survives UNTOUCHED — its identity and role intact.
    const userEntries = result.current.messages.filter((m) => m.serverMessageId === "mid-user-key" && m.role === "user");
    expect(userEntries).toHaveLength(1);
    expect(userEntries[0]!.text).toBe("a user message");
  });

  it("UT-CONSOLE-402-031: a verification_step lands on the ADOPTED ACTIVE message, not the last agent (CodeRabbit: adoption restores the active to its original slot)", async () => {
    vi.mocked(streamA2A).mockImplementationOnce(async (_request, options) => {
      // (1) Re-delivery of restored key A: ADOPTED as the active — A keeps
      // its ORIGINAL slot, BEFORE the restored B entry.
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:00Z" },
        metadata: { type: "status", message_id: "mid-a" },
      });
      // (2) An UNKEYED verification step: must reach the ACTIVE (A), not the
      // LAST agent (B).
      options.onEvent({
        kind: "status-update", taskId: "t1", contextId: "ctx",
        status: { state: "working", timestamp: "2026-12-21T10:00:01Z" },
        metadata: { type: "verification_step", step: "health_check", step_status: "in_progress" },
      });
      options.onComplete();
    });
    const { result } = renderHook(() => useTestChat());
    act(() => result.current.setMessages([
      { id: "restored-a", role: "agent", text: "restored copy A", timestamp: 1, serverMessageId: "mid-a", serverTime: "2026-12-21T09:59:00Z" },
      { id: "restored-b", role: "agent", text: "restored copy B", timestamp: 2, serverMessageId: "mid-b", serverTime: "2026-12-21T09:59:01Z" },
    ]));
    await act(async () => { await result.current.sendMessage("hello"); });
    // A (the active) carries the verification step; B (the last agent)
    // does not — the pre-fix last-agent scan would have hit B.
    const entryA = result.current.messages.find((m) => m.serverMessageId === "mid-a");
    const entryB = result.current.messages.find((m) => m.serverMessageId === "mid-b");
    expect(entryA!.verificationSteps).toHaveLength(1);
    expect(entryA!.verificationSteps![0]!.step).toBe("health_check");
    expect(entryB!.verificationSteps).toBeUndefined();
  });
});
