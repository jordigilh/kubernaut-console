import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useState } from "react";
import { useChatWithSession } from "./useChat";
import { createPageChatSession } from "../lib/page-chat-session";

// #294 (ADR-011): the legacy no-argument useChat() was removed; integration
// tests run the hook on the production page-memory session seam. One session
// per mounted hook (useState), matching the production owner.
function useTestChat() {
  const [session] = useState(() => createPageChatSession());
  return useChatWithSession(session);
}

vi.mock("../lib/a2a-client", () => ({
  buildStreamRequest: vi.fn((_text: string, contextId?: string) => ({
    jsonrpc: "2.0",
    id: "test-req",
    method: "message/stream",
    params: { message: { role: "user", parts: [{ kind: "text", text: _text }], contextId } },
  })),
  streamA2A: vi.fn(),
}));

vi.mock("../lib/a2a-mock", () => ({
  mockStreamA2A: vi.fn(),
}));

describe("IT: Structured artifact flow (SSE -> DataPart -> ChatMessage state)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sessionStorage.clear();
    vi.useFakeTimers();
  });

  it("IT-CONSOLE-ARTIFACT-001: full flow from artifact-update with DataPart to populated ChatMessage", async () => {
    vi.useRealTimers();
    const { streamA2A: streamFn } = await import("../lib/a2a-client");
    const mockedStream = vi.mocked(streamFn);

    mockedStream.mockImplementation(async (_req, opts) => {
      opts.onEvent({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-it-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Checking pre-conditions..." }] } },
        metadata: { type: "preflight" },
      });

      opts.onEvent({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-it-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "kubectl_get_pods -n demo" }] } },
        metadata: { type: "tool_call" },
      });

      opts.onEvent({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-it-1",
        artifact: {
          artifactId: "investigation-it-001",
          parts: [
            {
              kind: "data",
              data: {
                type: "investigation_summary",
                schema_version: "1.0",
                session_id: "ka-it-session",
                rr_id: "rr-it-001",
                summary: "GitOps drift detected: ConfigMap modified outside Git source.",
                rca: {
                  severity: "critical",
                  confidence: 0.95,
                  target: "ConfigMap/app-config in demo-webui",
                  causal_chain: [
                    "Pod CrashLoopBackOff",
                    "Invalid config directive",
                    "ConfigMap changed via bad commit",
                    "ArgoCD selfHeal will revert manual patches",
                  ],
                  rca_summary: "Bad commit introduced invalid_directive in ConfigMap.",
                  tool_calls_count: 19,
                  llm_turns: 17,
                  prompt_tokens: 1200,
                  completion_tokens: 450,
                  total_tokens: 1650,
                },
                options: [
                  {
                    workflow_id: "git-revert-v2",
                    name: "git-revert-v2",
                    description: "Reverts the most recent commit to restore healthy state.",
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
                    description: "Direct in-cluster ConfigMap patch.",
                    risk: "high",
                    recommended: false,
                    ruled_out_reason: "selfHeal:true will revert in-cluster patches",
                  },
                ],
              },
              mediaType: "application/json",
              metadata: { schema: "investigation_summary", schema_version: "1.0" },
            },
            {
              kind: "text",
              text: "Investigation complete. Recommend git-revert-v2.",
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
    await act(async () => { await result.current.sendMessage("pods crashing in demo-webui"); });

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(false);
    });

    expect(result.current.messages).toHaveLength(2);
    const agentMsg = result.current.messages[1];

    expect(agentMsg.role).toBe("agent");
    expect(agentMsg.phase).toBe("decision");
    expect(agentMsg.text).toBe("");

    expect(agentMsg.rca).toBeDefined();
    expect(agentMsg.rca!.severity).toBe("critical");
    expect(agentMsg.rca!.confidence).toBe(0.95);
    expect(agentMsg.rca!.target).toBe("ConfigMap/app-config in demo-webui");
    expect(agentMsg.rca!.causalChain).toHaveLength(4);
    expect(agentMsg.rca!.toolCallsCount).toBe(19);
    expect(agentMsg.rca!.llmTurns).toBe(17);
    expect(agentMsg.rca!.promptTokens).toBe(1200);
    expect(agentMsg.rca!.completionTokens).toBe(450);
    expect(agentMsg.rca!.totalTokens).toBe(1650);
    expect(agentMsg.rca!.tokenMetricsAvailable).toBe(true);
    expect(agentMsg.rca!.summary).toBe("GitOps drift detected: ConfigMap modified outside Git source.");

    expect(agentMsg.workflowOptions).toHaveLength(2);
    expect(agentMsg.workflowOptions![0].workflowId).toBe("git-revert-v2");
    expect(agentMsg.workflowOptions![0].recommended).toBe(true);
    expect(agentMsg.workflowOptions![0].parameters).toEqual({
      TARGET_RESOURCE_NAMESPACE: "demo-webui",
      TARGET_RESOURCE_KIND: "v1/ConfigMap",
      TARGET_RESOURCE_NAME: "app-config",
    });
    expect(agentMsg.workflowOptions![1].ruledOutReason).toContain("selfHeal");

    expect(agentMsg.thinking).toHaveLength(2);
    expect(agentMsg.thinking![0].type).toBe("preflight");
    expect(agentMsg.thinking![1].type).toBe("tool_call");
  });

  it("IT-CONSOLE-ARTIFACT-002: text-only artifact preserves backward compatibility", async () => {
    vi.useRealTimers();
    const { streamA2A: streamFn } = await import("../lib/a2a-client");
    const mockedStream = vi.mocked(streamFn);

    mockedStream.mockImplementation(async (_req, opts) => {
      opts.onEvent({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-it-2",
        artifact: {
          artifactId: "legacy-1",
          parts: [{ kind: "text", text: "Here is the analysis." }],
        },
        lastChunk: true,
        append: false,
      });
      opts.onEvent({
        kind: "artifact-update",
        taskId: "t1",
        contextId: "ctx-it-2",
        artifact: {
          artifactId: "legacy-1",
          parts: [{ kind: "text", text: " Additional info appended." }],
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

    const agentMsg = result.current.messages[1];
    expect(agentMsg.text).toBe("Here is the analysis. Additional info appended.");
    expect(agentMsg.rca).toBeUndefined();
    expect(agentMsg.workflowOptions).toBeUndefined();
    expect(agentMsg.phase).toBeUndefined();
  });
});

describe("IT: Status event metadata extracts RR context for early banner population", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sessionStorage.clear();
    vi.useFakeTimers();
  });

  it("IT-CONSOLE-STATUS-META-001: extracts rr_id, alertName, namespace, resource, and phase from status event metadata", async () => {
    vi.useRealTimers();
    const { streamA2A: streamFn } = await import("../lib/a2a-client");
    const mockedStream = vi.mocked(streamFn);

    mockedStream.mockImplementation(async (_req, opts) => {
      opts.onEvent({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-meta-1",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Starting..." }] } },
        metadata: {
          type: "keepalive",
          rr_id: "rr-meta-001",
          alert_name: "HighLatency",
          namespace: "production",
          target: "Deployment/api-frontend",
          phase: "Investigating",
        },
      });
      opts.onComplete?.();
    });

    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("check alerts"); });

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(false);
    });

    const agentMsg = result.current.messages.find(m => m.role === "agent")!;
    expect(agentMsg.rrId).toBe("rr-meta-001");
    expect(agentMsg.alertName).toBe("HighLatency");
    expect(agentMsg.namespace).toBe("production");
    expect(agentMsg.resource).toBe("Deployment/api-frontend");
    expect(agentMsg.phase).toBe("investigation");
  });

  it("IT-CONSOLE-STATUS-META-002: keepalive with metadata populates banner without adding text content", async () => {
    vi.useRealTimers();
    const { streamA2A: streamFn } = await import("../lib/a2a-client");
    const mockedStream = vi.mocked(streamFn);

    mockedStream.mockImplementation(async (_req, opts) => {
      opts.onEvent({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-meta-2",
        status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "" }] } },
        metadata: {
          type: "keepalive",
          rr_id: "rr-meta-002",
          phase: "Processing",
        },
      });
      opts.onComplete?.();
    });

    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("ping"); });

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(false);
    });

    const agentMsg = result.current.messages.find(m => m.role === "agent")!;
    expect(agentMsg.rrId).toBe("rr-meta-002");
    expect(agentMsg.phase).toBe("investigation");
    expect(agentMsg.text).toBe("");
  });

  it("IT-CONSOLE-STATUS-META-003: phase mapping covers all CRD phases and falls back for unrecognized names", async () => {
    vi.useRealTimers();
    const { streamA2A: streamFn } = await import("../lib/a2a-client");
    const mockedStream = vi.mocked(streamFn);

    const phaseExpectations: [string, string][] = [
      ["Pending", "investigation"],
      ["Processing", "investigation"],
      ["Analyzing", "investigation"],
      ["AwaitingApproval", "decision"],
      ["Executing", "remediation"],
      ["Verifying", "verifying"],
      ["Blocked", "failed"],
      // Near-miss pair: Cancelling (in-flight) is remediation;
      // Cancelled (terminal) below is complete.
      ["Cancelling", "remediation"],
      ["Completed", "complete"],
      ["Failed", "failed"],
      ["TimedOut", "timed_out"],
      ["Skipped", "complete"],
      ["Cancelled", "complete"],
      // Not a CRD phase: the row pins the ?? "investigation" FALLBACK
      // mapping for the backend-never-emitted name (the key is
      // deliberately absent from the map), alongside the unrecognized-
      // name row below (UT-CONSOLE-STATUS-021 parity).
      ["Investigating", "investigation"],
      // Not a CRD phase: pins the ?? "investigation" fallback for
      // unrecognized-but-string phases (UT-CONSOLE-STATUS-021 parity).
      ["SomeFuturePhase", "investigation"],
    ];

    for (const [crdPhase, expectedPhase] of phaseExpectations) {
      vi.resetAllMocks();
      sessionStorage.clear();

      mockedStream.mockImplementation(async (_req, opts) => {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: `ctx-phase-${crdPhase}`,
          status: { state: "working", message: { role: "agent", parts: [] } },
          metadata: { type: "keepalive", rr_id: `rr-${crdPhase}`, phase: crdPhase },
        });
        opts.onComplete?.();
      });

      const { result } = renderHook(() => useTestChat());
      await act(async () => { await result.current.sendMessage("test"); });

      await waitFor(() => {
        expect(result.current.isStreaming).toBe(false);
      });

      const agentMsg = result.current.messages.find(m => m.role === "agent");
      expect(agentMsg?.phase).toBe(expectedPhase);
    }
  });

  it("IT-CONSOLE-STATUS-META-004: resource displays target-only when kind is absent", async () => {
    vi.useRealTimers();
    const { streamA2A: streamFn } = await import("../lib/a2a-client");
    const mockedStream = vi.mocked(streamFn);

    mockedStream.mockImplementation(async (_req, opts) => {
      opts.onEvent({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-meta-4",
        status: { state: "working", message: { role: "agent", parts: [] } },
        metadata: { type: "keepalive", rr_id: "rr-meta-004", target: "Pod/my-pod-xyz" },
      });
      opts.onComplete?.();
    });

    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(false);
    });

    const agentMsg = result.current.messages.find(m => m.role === "agent")!;
    expect(agentMsg.resource).toBe("Pod/my-pod-xyz");
  });

  it("IT-CONSOLE-STATUS-META-005 [SI-4, AU-3]: Kind/Name target without separate kind field produces correct resource display", async () => {
    vi.useRealTimers();
    const { streamA2A: streamFn } = await import("../lib/a2a-client");
    const mockedStream = vi.mocked(streamFn);

    mockedStream.mockImplementation(async (_req, opts) => {
      opts.onEvent({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-meta-5",
        status: { state: "working", message: { role: "agent", parts: [] } },
        metadata: { type: "keepalive", rr_id: "rr-meta-005", target: "Deployment/api" },
      });
      opts.onComplete?.();
    });

    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(false);
    });

    const agentMsg = result.current.messages.find(m => m.role === "agent")!;
    expect(agentMsg.resource).toBe("Deployment/api");
  });

  it("IT-CONSOLE-STATUS-META-006 [SI-4, AU-3]: both kind and Kind/Name target does not double-prefix resource", async () => {
    vi.useRealTimers();
    const { streamA2A: streamFn } = await import("../lib/a2a-client");
    const mockedStream = vi.mocked(streamFn);

    mockedStream.mockImplementation(async (_req, opts) => {
      opts.onEvent({
        kind: "status-update",
        taskId: "t1",
        contextId: "ctx-meta-6",
        status: { state: "working", message: { role: "agent", parts: [] } },
        metadata: { type: "keepalive", rr_id: "rr-meta-006", kind: "Deployment", target: "Deployment/api" },
      });
      opts.onComplete?.();
    });

    const { result } = renderHook(() => useTestChat());
    await act(async () => { await result.current.sendMessage("test"); });

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(false);
    });

    const agentMsg = result.current.messages.find(m => m.role === "agent")!;
    expect(agentMsg.resource).toBe("Deployment/api");
  });
});

describe("IT: Stream interrupt and cancel recovery", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sessionStorage.clear();
  });

  it("IT-CONSOLE-INTERRUPT-001: sendMessage while streaming aborts previous stream and processes new message", async () => {
    vi.useRealTimers();
    const { streamA2A: streamFn } = await import("../lib/a2a-client");
    const mockedStream = vi.mocked(streamFn);

    let callCount = 0;
    mockedStream.mockImplementation(async (_req, opts) => {
      callCount++;
      if (callCount === 1) {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-int-1",
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Thinking..." }] } },
          metadata: { type: "investigation" },
        });
        await new Promise((resolve) => {
          const checkAbort = () => {
            if (opts.signal?.aborted) { resolve(undefined); return; }
            setTimeout(checkAbort, 5);
          };
          checkAbort();
        });
        return;
      }
      opts.onEvent({
        kind: "artifact-update",
        taskId: "t2",
        contextId: "ctx-int-1",
        artifact: {
          artifactId: "a2",
          parts: [{ kind: "text", text: "Response to second message" }],
        },
        lastChunk: true,
        append: false,
      });
      opts.onComplete?.();
    });

    const { result } = renderHook(() => useTestChat());

    act(() => { result.current.sendMessage("first message"); });

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(true);
    });

    // Wait past the 500ms rate limiter before sending second message
    await new Promise((r) => setTimeout(r, 550));

    await act(async () => { await result.current.sendMessage("second message"); });

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(false);
    });

    expect(callCount).toBe(2);
    const userMessages = result.current.messages.filter(m => m.role === "user");
    expect(userMessages).toHaveLength(2);
    expect(userMessages[0].text).toBe("first message");
    expect(userMessages[1].text).toBe("second message");

    const agentMessages = result.current.messages.filter(m => m.role === "agent");
    expect(agentMessages.length).toBeGreaterThanOrEqual(1);
    const lastAgent = agentMessages[agentMessages.length - 1];
    expect(lastAgent.text).toBe("Response to second message");
  });

  it("IT-CONSOLE-INTERRUPT-002: cancelStream then sendMessage succeeds without stuck state", async () => {
    vi.useRealTimers();
    const { streamA2A: streamFn } = await import("../lib/a2a-client");
    const mockedStream = vi.mocked(streamFn);

    let callCount = 0;
    mockedStream.mockImplementation(async (_req, opts) => {
      callCount++;
      if (callCount === 1) {
        opts.onEvent({
          kind: "status-update",
          taskId: "t1",
          contextId: "ctx-int-2",
          status: { state: "working", message: { role: "agent", parts: [{ kind: "text", text: "Working..." }] } },
          metadata: { type: "investigation" },
        });
        await new Promise((resolve) => {
          const checkAbort = () => {
            if (opts.signal?.aborted) { resolve(undefined); return; }
            setTimeout(checkAbort, 5);
          };
          checkAbort();
        });
        return;
      }
      opts.onEvent({
        kind: "artifact-update",
        taskId: "t2",
        contextId: "ctx-int-2",
        artifact: {
          artifactId: "a3",
          parts: [{ kind: "text", text: "After cancel" }],
        },
        lastChunk: true,
        append: false,
      });
      opts.onComplete?.();
    });

    const { result } = renderHook(() => useTestChat());

    act(() => { result.current.sendMessage("start investigation"); });

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(true);
    });

    act(() => { result.current.cancelStream(); });

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(false);
    });

    // Wait past the 500ms rate limiter before sending follow-up
    await new Promise((r) => setTimeout(r, 550));

    await act(async () => { await result.current.sendMessage("follow up"); });

    await waitFor(() => {
      expect(result.current.isStreaming).toBe(false);
    });

    expect(callCount).toBe(2);
    expect(result.current.error).toBeNull();
    const lastAgent = result.current.messages.filter(m => m.role === "agent").pop()!;
    expect(lastAgent.text).toBe("After cancel");
  });
});
